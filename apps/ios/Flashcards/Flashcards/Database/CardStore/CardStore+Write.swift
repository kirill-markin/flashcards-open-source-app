import Foundation

extension CardStore {
    func validateCardInput(input: CardEditorInput) throws {
        let frontText = input.frontText.trimmingCharacters(in: .whitespacesAndNewlines)

        if frontText.isEmpty {
            throw LocalStoreError.validation("Card front text must not be empty")
        }
    }

    func saveCard(
        workspaceId: String,
        input: CardEditorInput,
        initialMetadata: CardMetadata?,
        previousCard: Card?,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        now: String
    ) throws -> Card {
        let tagsJson = try self.core.encodeJsonString(value: input.tags)

        if let currentCard = previousCard {
            let cardId = currentCard.cardId
            let metadataJson = try self.core.encodeJsonString(
                value: cardMetadataAfterAuthoredEdit(card: currentCard, input: input)
            )
            let updatedRows = try self.core.execute(
                sql: """
                UPDATE cards
                SET front_text = ?, back_text = ?, tags_json = ?, metadata_json = ?, status = COALESCE(?, status), client_updated_at = ?, last_modified_by_replica_id = ?, last_operation_id = ?, updated_at = ?
                WHERE workspace_id = ? AND card_id = ? AND deleted_at IS NULL
                """,
                values: [
                    .text(input.frontText),
                    .text(input.backText),
                    .text(tagsJson),
                    .text(metadataJson),
                    input.statusChange.map { .text($0.rawValue) } ?? .null,
                    .text(clientUpdatedAt),
                    .text(installationId),
                    .text(operationId),
                    .text(now),
                    .text(workspaceId),
                    .text(cardId)
                ]
            )

            if updatedRows == 0 {
                throw LocalStoreError.notFound("Card not found")
            }

            try self.replaceCardTagsReadModel(
                workspaceId: workspaceId,
                cardId: cardId,
                tags: input.tags
            )

            return try self.loadCard(workspaceId: workspaceId, cardId: cardId)
        }

        let newCardId = UUID().uuidString.lowercased()
        let metadata = initialMetadata ?? makeCardMetadata(createdAt: now, creationKind: .userAdded)
        let metadataJson = try self.core.encodeJsonString(value: metadata)
        try self.core.execute(
            sql: """
            INSERT INTO cards (
                card_id,
                workspace_id,
                front_text,
                back_text,
                card_type,
                metadata_json,
                tags_json,
                due_at,
                due_at_millis,
                created_at,
                reps,
                lapses,
                fsrs_card_state,
                fsrs_step_index,
                fsrs_stability,
                fsrs_difficulty,
                fsrs_last_reviewed_at,
                fsrs_last_reviewed_at_millis,
                fsrs_scheduled_days,
                client_updated_at,
                last_modified_by_replica_id,
                last_operation_id,
                updated_at,
                status,
                deleted_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 0, 0, 'new', NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, NULL)
            """,
            values: [
                .text(newCardId),
                .text(workspaceId),
                .text(input.frontText),
                .text(input.backText),
                .text(basicCardType),
                .text(metadataJson),
                .text(tagsJson),
                .text(now),
                .text(clientUpdatedAt),
                .text(installationId),
                .text(operationId),
                .text(now),
                .text((input.statusChange ?? .active).rawValue)
            ]
        )
        try self.replaceCardTagsReadModel(
            workspaceId: workspaceId,
            cardId: newCardId,
            tags: input.tags
        )

        return try self.loadCard(workspaceId: workspaceId, cardId: newCardId)
    }

    // The overlay must leave the content stamp available for comparing incoming snapshots.
    func updateCardStatus(card: Card, input: CardEditorInput, status: CardStatus) throws -> Card {
        let metadata = cardMetadataAfterAuthoredEdit(card: card, input: input)
        try self.core.execute(
            sql: """
            UPDATE cards
            SET status = ?, metadata_json = ?
            WHERE workspace_id = ? AND card_id = ? AND deleted_at IS NULL
            """,
            values: [
                .text(status.rawValue),
                .text(try self.core.encodeJsonString(value: metadata)),
                .text(card.workspaceId),
                .text(card.cardId)
            ]
        )
        return try self.loadCard(workspaceId: card.workspaceId, cardId: card.cardId)
    }

    func deleteCard(
        workspaceId: String,
        cardId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        now: String
    ) throws -> Card {
        let updatedRows = try self.core.execute(
            sql: """
            UPDATE cards
            SET deleted_at = ?, client_updated_at = ?, last_modified_by_replica_id = ?, last_operation_id = ?, updated_at = ?
            WHERE workspace_id = ? AND card_id = ? AND deleted_at IS NULL
            """,
            values: [
                .text(now),
                .text(clientUpdatedAt),
                .text(installationId),
                .text(operationId),
                .text(now),
                .text(workspaceId),
                .text(cardId)
            ]
        )

        if updatedRows == 0 {
            throw LocalStoreError.notFound("Card not found")
        }

        try self.replaceCardTagsReadModel(
            workspaceId: workspaceId,
            cardId: cardId,
            tags: []
        )

        return try self.loadCardIncludingDeleted(workspaceId: workspaceId, cardId: cardId)
    }

    func appendReviewEvent(
        workspaceId: String,
        cardId: String,
        rating: ReviewRating,
        reviewedAtClient: String,
        reviewedTimeZone: String?,
        installationId: String,
        reviewEventId: String,
        clientEventId: String,
        reviewedAtServer: String
    ) throws -> ReviewEvent {
        try self.core.execute(
            sql: """
            INSERT INTO review_events (
                review_event_id,
                workspace_id,
                card_id,
                replica_id,
                client_event_id,
                rating,
                reviewed_at_client,
                reviewed_time_zone,
                reviewed_at_server
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            values: [
                .text(reviewEventId),
                .text(workspaceId),
                .text(cardId),
                .text(installationId),
                .text(clientEventId),
                .integer(Int64(rating.rawValue)),
                .text(reviewedAtClient),
                reviewedTimeZone.map(SQLiteValue.text) ?? .null,
                .text(reviewedAtServer)
            ]
        )

        return ReviewEvent(
            reviewEventId: reviewEventId,
            workspaceId: workspaceId,
            cardId: cardId,
            replicaId: installationId,
            clientEventId: clientEventId,
            rating: rating,
            reviewedAtClient: reviewedAtClient,
            reviewedTimeZone: reviewedTimeZone,
            reviewedAtServer: reviewedAtServer
        )
    }

    func applyReviewSchedule(
        workspaceId: String,
        cardId: String,
        schedule: ReviewSchedule,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        reviewedAtServer: String
    ) throws -> Card {
        let dueAtText = formatIsoTimestamp(date: schedule.dueAt)
        let updatedRows = try self.core.execute(
            sql: """
            UPDATE cards
            SET due_at = ?, due_at_millis = ?, reps = ?, lapses = ?, fsrs_card_state = ?, fsrs_step_index = ?, fsrs_stability = ?, fsrs_difficulty = ?, fsrs_last_reviewed_at = ?, fsrs_last_reviewed_at_millis = ?, fsrs_scheduled_days = ?, client_updated_at = ?, last_modified_by_replica_id = ?, last_operation_id = ?, updated_at = ?
            WHERE workspace_id = ? AND card_id = ? AND deleted_at IS NULL
            """,
            values: [
                .text(dueAtText),
                .integer(epochMillis(date: schedule.dueAt)),
                .integer(Int64(schedule.reps)),
                .integer(Int64(schedule.lapses)),
                .text(schedule.fsrsCardState.rawValue),
                schedule.fsrsStepIndex.map { stepIndex in
                    SQLiteValue.integer(Int64(stepIndex))
                } ?? .null,
                .real(schedule.fsrsStability),
                .real(schedule.fsrsDifficulty),
                .text(formatIsoTimestamp(date: schedule.fsrsLastReviewedAt)),
                .integer(epochMillis(date: schedule.fsrsLastReviewedAt)),
                .integer(Int64(schedule.fsrsScheduledDays)),
                .text(clientUpdatedAt),
                .text(installationId),
                .text(operationId),
                .text(reviewedAtServer),
                .text(workspaceId),
                .text(cardId)
            ]
        )

        if updatedRows == 0 {
            throw LocalStoreError.notFound("Card not found")
        }

        return try self.loadCard(workspaceId: workspaceId, cardId: cardId)
    }

    func replaceCardTagsReadModel(
        workspaceId: String,
        cardId: String,
        tags: [String]
    ) throws {
        try self.core.execute(
            sql: """
            DELETE FROM card_tags
            WHERE workspace_id = ? AND card_id = ?
            """,
            values: [.text(workspaceId), .text(cardId)]
        )

        for tag in tags where tag.isEmpty == false {
            try self.core.execute(
                sql: """
                INSERT INTO card_tags (workspace_id, card_id, tag)
                VALUES (?, ?, ?)
                """,
                values: [.text(workspaceId), .text(cardId), .text(tag)]
            )
        }
    }
}
