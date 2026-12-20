import Foundation

private func makeDueAtMillisSQLiteValue(dueAt: String?) -> SQLiteValue {
    makeNullableIsoTimestampMillisSQLiteValue(value: dueAt)
}

private func makeFsrsLastReviewedAtMillisSQLiteValue(fsrsLastReviewedAt: String?) -> SQLiteValue {
    makeNullableIsoTimestampMillisSQLiteValue(value: fsrsLastReviewedAt)
}

private func makeNullableIsoTimestampMillisSQLiteValue(value: String?) -> SQLiteValue {
    guard let value else {
        return .null
    }
    guard let timestampMillis = parseStrictIsoTimestampEpochMillis(value: value) else {
        return .null
    }

    return .integer(timestampMillis)
}

struct SyncApplyResult: Hashable, Sendable {
    let didApply: Bool
    let reviewScheduleImpact: Bool

    static let skipped = SyncApplyResult(didApply: false, reviewScheduleImpact: false)
}

extension ReviewModeStore {
    // A losing tag removal advances only the hold. Card snapshots keep the
    // revision of the tags they carry.
    @discardableResult
    fileprivate func applyDeferralMaintenance(card: Card) throws -> Bool {
        guard let revision = card.metadata.maintenanceRevision else { return false }
        guard card.workspaceId == self.scope.workspaceId else {
            throw LocalStoreError.validation("Review maintenance workspace mismatch for card \(card.cardId)")
        }
        try self.core.requireReviewModeTransaction()
        if card.lastModifiedByReplicaId == self.scope.resetProgressReplicaId {
            // A replacement can inherit a newer revision. Check the original tap
            // against a reset while its payload is still pending.
            guard let operationId = try self.core.query(
                sql: """
                SELECT d.last_operation_id FROM review_deferrals AS d
                LEFT JOIN outbox AS o ON o.operation_id = d.last_operation_id AND o.workspace_id = d.workspace_id
                    AND o.entity_type = 'review_deferral' AND o.entity_id = d.card_id
                WHERE d.workspace_id = ? AND d.owner_id = ? AND d.card_id = ? AND d.deleted_at_millis IS NULL
                    AND COALESCE(json_extract(o.payload_json, '$.maintenanceRevision'), d.maintenance_revision) < ?
                """,
                values: self.scope.bindings + [.text(card.cardId), .integer(revision)],
                map: { DatabaseCore.columnText(statement: $0, index: 0) }
            ).first else { return false }
            guard let resetAt = parseStrictIsoTimestampEpochMillis(value: card.updatedAt) else {
                throw LocalStoreError.validation("Invalid reset time for card \(card.cardId): \(card.updatedAt)")
            }
            return try self.invalidateReviewDeferral(
                cardId: card.cardId, matchingOperationId: operationId, deletedAtMillis: resetAt
            )
        }
        guard card.fsrsLastReviewedAt == nil, card.lastModifiedByReplicaId == self.scope.removeTagReplicaId else {
            return false
        }
        return try self.core.execute(
            sql: """
            UPDATE review_deferrals SET maintenance_revision = ?
            WHERE workspace_id = ? AND owner_id = ? AND card_id = ? AND deleted_at_millis IS NULL
                AND fsrs_last_reviewed_at_millis IS NULL AND maintenance_revision = ?
            """,
            values: [.integer(revision)] + self.scope.bindings + [.text(card.cardId), .integer(revision - 1)]
        ) == 1
    }

    @discardableResult
    func removeProvisionalDeferral(cardId: String, matchingOperationId: String) throws -> Bool {
        try self.core.requireReviewModeTransaction()
        return try self.core.execute(
            sql: """
            DELETE FROM review_deferrals
            WHERE workspace_id = ? AND owner_id = ? AND card_id = ? AND last_operation_id = ?
            """,
            values: self.scope.bindings + [.text(cardId), .text(matchingOperationId)]
        ) == 1
    }
}

struct SyncApplier {
    let core: DatabaseCore

    /// Applies one hot-state bootstrap entry by merging canonical mutable state
    /// into the local mirror with the same LWW comparator as the backend.
    /// `didApply` means local state changed: our own write coming back is stored as the server
    /// row (the server stamps its derived replica id and `updatedAt`) but does not count as applied,
    /// so a sync after a rating rebuilds nothing (docs/fsrs-scheduling-logic.md#non-blocking-review).
    func applySyncBootstrapEntry(
        workspaceId: String, entry: SyncBootstrapEntry, reviewStore: ReviewModeStore?
    ) throws -> SyncApplyResult {
        let cardStore = CardStore(core: self.core)
        let deckStore = DeckStore(core: self.core)
        let mediaAssetStore = MediaAssetStore(core: self.core)
        let workspaceSettingsStore = WorkspaceSettingsStore(core: self.core)

        switch entry.payload {
        case .reviewDeferral(let payload):
            guard let reviewStore, reviewStore.scope.workspaceId == workspaceId, payload.workspaceId == workspaceId,
                  entry.action == .upsert, entry.entityId == payload.deferralId else {
                throw LocalStoreError.validation("Invalid review_deferral scope or key \(entry.entityId) in workspace \(workspaceId)")
            }
            return try self.applyReviewDeferral(payload: payload, store: reviewStore)
        case .card(let remote):
            let outboxStore = OutboxStore(core: self.core)
            let existingCard = try cardStore.loadOptionalCardIncludingDeleted(workspaceId: workspaceId, cardId: remote.cardId)
            let pendingContent = try core.scalarInt(
                sql: """
                SELECT EXISTS(SELECT 1 FROM outbox WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ?
                    AND json_extract(payload_json, '$.contentOnly') = 1)
                """, values: [.text(workspaceId), .text(remote.cardId)]
            ) == 1
            let pendingReview = try reviewStore?.hasPendingStudyGrade(cardId: remote.cardId) == true
            let canonical = try reviewStore?.needsCanonicalCard(remote.cardId) == true
            var card = remote
            if let existingCard {
                if pendingContent {
                    card = pendingReview ? existingCard : try StudySchedule(card: remote).applying(
                        to: existingCard, maintenanceRevision: remote.metadata.maintenanceRevision
                    )
                } else if pendingReview {
                    card = try StudySchedule(card: existingCard).applying(
                        to: remote, maintenanceRevision: remote.metadata.maintenanceRevision
                    )
                }
            }
            let existingRevision = existingCard?.metadata.maintenanceRevision ?? 0
            let incomingRevision = remote.metadata.maintenanceRevision ?? 0
            let ownEcho = existingCard.map { existing in
                isOwnWriteEcho(
                    existingOperationId: existing.lastOperationId,
                    existingClientUpdatedAt: existing.clientUpdatedAt,
                    incomingOperationId: card.lastOperationId,
                    incomingClientUpdatedAt: card.clientUpdatedAt
                )
            } ?? false
            // A corrected publication can arrive before an earlier echo of the same operation.
            if ownEcho, incomingRevision < existingRevision {
                return .skipped
            }
            let pendingStatus = try outboxStore.pendingCardStatus(workspaceId: workspaceId, cardId: card.cardId)
            let status = pendingStatus ?? remote.status
            try outboxStore.rebasePendingCardReviewEligibility(
                workspaceId: workspaceId,
                cardId: card.cardId,
                isReviewable: remote.isReviewable
            )
            if let existingCard, !canonical, !ownEcho, compareLwwCard(left: existingCard, right: card) > 0 {
                let statusResult = try self.updateReviewStatus(workspaceId: workspaceId, cardId: card.cardId, status: status)
                guard incomingRevision > existingRevision, !pendingReview,
                      try reviewStore?.applyDeferralMaintenance(card: remote) == true else { return statusResult }
                return SyncApplyResult(didApply: true, reviewScheduleImpact: statusResult.reviewScheduleImpact)
            }

            if !pendingReview, incomingRevision >= existingRevision {
                try reviewStore?.applyDeferralMaintenance(card: remote)
            }
            let reviewScheduleImpact = remoteCardReviewScheduleImpact(
                existingCard: existingCard, remoteCard: card, effectiveStatus: status
            )
            let didApply = existingCard.map { existing in
                (!canonical && existing.lastOperationId != card.lastOperationId)
                    || reviewScheduleImpact
                    || existing.frontText != card.frontText
                    || existing.backText != card.backText
                    || existing.tags != card.tags
                    || existing.cardType != card.cardType
                    || existing.metadata.source != card.metadata.source
                    || existing.metadata.creationKind != card.metadata.creationKind
                    || existing.metadata.onboardingDemo != card.metadata.onboardingDemo
                    || (!canonical && existing.metadata.maintenanceRevision != card.metadata.maintenanceRevision)
                    || existing.createdAt != card.createdAt
            } ?? true
            if let existingCard {
                // A new study tap observes the pulled schedule revision. Retained tags keep their
                // original basis across further edits, including the gap between ACK and pull.
                if pendingContent, existingRevision != incomingRevision, !pendingReview {
                    try core.execute(
                        sql: """
                        INSERT INTO pending_card_tag_revisions(workspace_id, card_id, revision) VALUES (?, ?, ?)
                        ON CONFLICT(workspace_id, card_id) DO NOTHING
                        """, values: [.text(workspaceId), .text(existingCard.cardId), .integer(existingRevision)]
                    )
                } else if !pendingContent {
                    try core.execute(
                        sql: "DELETE FROM pending_card_tag_revisions WHERE workspace_id = ? AND card_id = ?",
                        values: [.text(workspaceId), .text(existingCard.cardId)]
                    )
                }
            }
            try self.upsertRemoteCard(workspaceId: workspaceId, card: card, status: status, existingCard: existingCard)
            return SyncApplyResult(didApply: didApply, reviewScheduleImpact: reviewScheduleImpact)
        case .deck(let deck):
            let existingDeck = try deckStore.loadOptionalDeckIncludingDeleted(workspaceId: workspaceId, deckId: deck.deckId)
            if let existingDeck {
                if isOwnWriteEcho(
                    existingOperationId: existingDeck.lastOperationId,
                    existingClientUpdatedAt: existingDeck.clientUpdatedAt,
                    incomingOperationId: deck.lastOperationId,
                    incomingClientUpdatedAt: deck.clientUpdatedAt
                ) {
                    try self.upsertRemoteDeck(workspaceId: workspaceId, deck: deck, deckStore: deckStore)
                    return .skipped
                }
                if compareLwwDeck(left: existingDeck, right: deck) > 0 {
                    return .skipped
                }
            }

            try self.upsertRemoteDeck(workspaceId: workspaceId, deck: deck, deckStore: deckStore)
            return SyncApplyResult(didApply: true, reviewScheduleImpact: false)
        case .mediaAsset(let mediaAsset):
            let existingMediaAsset = try mediaAssetStore.loadOptionalMediaAssetIncludingDeleted(
                workspaceId: workspaceId,
                mediaAssetId: mediaAsset.mediaAssetId
            )
            if let existingMediaAsset {
                if isOwnWriteEcho(
                    existingOperationId: existingMediaAsset.lastOperationId,
                    existingClientUpdatedAt: existingMediaAsset.clientUpdatedAt,
                    incomingOperationId: mediaAsset.lastOperationId,
                    incomingClientUpdatedAt: mediaAsset.clientUpdatedAt
                ) {
                    try mediaAssetStore.upsertMediaAsset(workspaceId: workspaceId, mediaAsset: mediaAsset)
                    return .skipped
                }
                if compareLwwMediaAsset(left: existingMediaAsset, right: mediaAsset) > 0 {
                    return .skipped
                }
            }

            try mediaAssetStore.upsertMediaAsset(workspaceId: workspaceId, mediaAsset: mediaAsset)
            return SyncApplyResult(didApply: true, reviewScheduleImpact: false)
        case .workspaceSchedulerSettings(let settings):
            let existingSettings = try workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspaceId)
            if isOwnWriteEcho(
                existingOperationId: existingSettings.lastOperationId,
                existingClientUpdatedAt: existingSettings.clientUpdatedAt,
                incomingOperationId: settings.lastOperationId,
                incomingClientUpdatedAt: settings.clientUpdatedAt
            ) {
                try self.upsertRemoteWorkspaceSettings(
                    workspaceId: workspaceId,
                    settings: settings,
                    workspaceSettingsStore: workspaceSettingsStore
                )
                return .skipped
            }
            if compareLwwWorkspaceSettings(left: existingSettings, right: settings) <= 0 {
                try self.upsertRemoteWorkspaceSettings(
                    workspaceId: workspaceId,
                    settings: settings,
                    workspaceSettingsStore: workspaceSettingsStore
                )
                return SyncApplyResult(didApply: true, reviewScheduleImpact: false)
            }

            return .skipped
        }
    }

    private func applyReviewDeferral(
        payload: RemoteReviewDeferralChangePayload, store: ReviewModeStore
    ) throws -> SyncApplyResult {
        if let mapped = try store.loadDeferredCardId(deferralId: payload.deferralId), mapped != payload.cardId {
            throw LocalStoreError.validation("Review deferral \(payload.deferralId) changed card from \(mapped) to \(payload.cardId)")
        }
        if try store.hasPendingStudyReview(cardId: payload.cardId) { return .skipped }
        let previous = try store.loadReviewDeferral(cardId: payload.cardId)
        if let previous, try self.core.scalarInt(
            sql: """
            SELECT EXISTS (SELECT 1 FROM outbox WHERE operation_id = ? AND workspace_id = ?
                AND entity_type = 'review_deferral' AND entity_id = ?)
            """,
            values: [.text(previous.lastOperationId), .text(store.scope.workspaceId), .text(payload.cardId)]
        ) == 1 {
            return .skipped
        }
        if let previous, previous.lastModifiedByReplicaId == store.scope.installationId,
           try store.needsCanonicalCard(payload.cardId) {
            try store.removeProvisionalDeferral(cardId: payload.cardId, matchingOperationId: previous.lastOperationId)
        }
        let incoming = CloudSyncMapper.makeReviewDeferral(payload: payload)
        // Confirmation can make a pending new-card hold eligible after multiple
        // tag edits without changing the deadline or the observed revision.
        let confirming = previous?.lastModifiedByReplicaId == store.scope.installationId
            && incoming.fsrsLastReviewedAtMillis == nil && incoming.deletedAtMillis == nil
        let wasEligible = try confirming && store.hasMatchingDeferralBasis(cardId: payload.cardId)
        guard try store.upsertReviewDeferral(incoming) else { return .skipped }
        if incoming.deletedAtMillis == nil, incoming.fsrsLastReviewedAtMillis == nil,
           let card = try CardStore(core: self.core).loadOptionalCardIncludingDeleted(
               workspaceId: store.scope.workspaceId, cardId: incoming.cardId
           ) {
            try store.applyDeferralMaintenance(card: card)
        }
        let becameEligible = try confirming && !wasEligible && store.hasMatchingDeferralBasis(cardId: payload.cardId)
        let previousDeadline = previous?.deletedAtMillis == nil ? previous?.deferredUntilMillis : nil
        let changed = becameEligible || previousDeadline != incoming.deferredUntilMillis
            || (previousDeadline != nil && (
                previous?.fsrsLastReviewedAtMillis != incoming.fsrsLastReviewedAtMillis
                || previous?.maintenanceRevision != incoming.maintenanceRevision
            ))
        return SyncApplyResult(didApply: changed, reviewScheduleImpact: false)
    }

    func applySyncChange(workspaceId: String, change: SyncChange, reviewStore: ReviewModeStore?) throws -> SyncApplyResult {
        let entryPayload: SyncBootstrapEntryPayload
        switch change.payload {
        case .reviewDeferral(let payload):
            entryPayload = .reviewDeferral(payload)
        case .card(let card):
            entryPayload = .card(card)
        case .deck(let deck):
            entryPayload = .deck(deck)
        case .mediaAsset(let mediaAsset):
            entryPayload = .mediaAsset(mediaAsset)
        case .workspaceSchedulerSettings(let settings):
            entryPayload = .workspaceSchedulerSettings(settings)
        }

        return try self.applySyncBootstrapEntry(
            workspaceId: workspaceId,
            entry: SyncBootstrapEntry(
                entityType: change.entityType,
                entityId: change.entityId,
                action: change.action,
                payload: entryPayload
            ),
            reviewStore: reviewStore
        )
    }

    /// Applies one immutable review-history event and ignores duplicates created
    /// by retries, cross-device imports, or our own pushed reviews echoed back.
    /// Returns whether a row was inserted.
    func applyReviewHistoryEvent(workspaceId: String, reviewEvent: ReviewEvent) throws -> Bool {
        try self.insertRemoteReviewEvent(workspaceId: workspaceId, reviewEvent: reviewEvent)
    }

    func applyRemoteCardStatus(workspaceId: String, cardId: String, status: CardStatus, isReviewable: Bool) throws -> SyncApplyResult {
        let outboxStore = OutboxStore(core: self.core)
        try outboxStore.rebasePendingCardReviewEligibility(workspaceId: workspaceId, cardId: cardId, isReviewable: isReviewable)
        guard try outboxStore.pendingCardStatus(workspaceId: workspaceId, cardId: cardId) == nil else {
            return .skipped
        }
        return try self.updateReviewStatus(workspaceId: workspaceId, cardId: cardId, status: status)
    }

    private func updateReviewStatus(workspaceId: String, cardId: String, status: CardStatus) throws -> SyncApplyResult {
        let updatedRows = try self.core.execute(
            sql: """
            UPDATE cards
            SET status = ?
            WHERE workspace_id = ? AND card_id = ? AND deleted_at IS NULL AND status <> ?
            """,
            values: [.text(status.rawValue), .text(workspaceId), .text(cardId), .text(status.rawValue)]
        )
        return SyncApplyResult(didApply: updatedRows > 0, reviewScheduleImpact: updatedRows > 0)
    }

    private func upsertRemoteCard(
        workspaceId: String,
        card: Card,
        status: CardStatus,
        existingCard: Card?
    ) throws {
        let tagsJson = try self.core.encodeJsonString(value: card.tags)
        let metadataJson = try self.core.encodeJsonString(value: card.metadata)
        let cardStore = CardStore(core: self.core)

        if existingCard == nil {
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
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                values: [
                    .text(card.cardId),
                    .text(workspaceId),
                    .text(card.frontText),
                    .text(card.backText),
                    .text(card.cardType),
                    .text(metadataJson),
                    .text(tagsJson),
                    card.dueAt.map(SQLiteValue.text) ?? .null,
                    makeDueAtMillisSQLiteValue(dueAt: card.dueAt),
                    .text(card.createdAt),
                    .integer(Int64(card.reps)),
                    .integer(Int64(card.lapses)),
                    .text(card.fsrsCardState.rawValue),
                    card.fsrsStepIndex.map { SQLiteValue.integer(Int64($0)) } ?? .null,
                    card.fsrsStability.map(SQLiteValue.real) ?? .null,
                    card.fsrsDifficulty.map(SQLiteValue.real) ?? .null,
                    card.fsrsLastReviewedAt.map(SQLiteValue.text) ?? .null,
                    makeFsrsLastReviewedAtMillisSQLiteValue(fsrsLastReviewedAt: card.fsrsLastReviewedAt),
                    card.fsrsScheduledDays.map { SQLiteValue.integer(Int64($0)) } ?? .null,
                    .text(card.clientUpdatedAt),
                    .text(card.lastModifiedByReplicaId),
                    .text(card.lastOperationId),
                    .text(card.updatedAt),
                    .text(status.rawValue),
                    card.deletedAt.map(SQLiteValue.text) ?? .null
                ]
            )
            try cardStore.replaceCardTagsReadModel(
                workspaceId: workspaceId,
                cardId: card.cardId,
                tags: card.deletedAt == nil ? card.tags : []
            )
            return
        }

        _ = try self.core.execute(
            sql: """
            UPDATE cards
            SET front_text = ?, back_text = ?, card_type = ?, metadata_json = ?, tags_json = ?, due_at = ?, due_at_millis = ?, created_at = ?, reps = ?, lapses = ?, fsrs_card_state = ?, fsrs_step_index = ?, fsrs_stability = ?, fsrs_difficulty = ?, fsrs_last_reviewed_at = ?, fsrs_last_reviewed_at_millis = ?, fsrs_scheduled_days = ?, client_updated_at = ?, last_modified_by_replica_id = ?, last_operation_id = ?, updated_at = ?, status = ?, deleted_at = ?
            WHERE workspace_id = ? AND card_id = ?
            """,
            values: [
                .text(card.frontText),
                .text(card.backText),
                .text(card.cardType),
                .text(metadataJson),
                .text(tagsJson),
                card.dueAt.map(SQLiteValue.text) ?? .null,
                makeDueAtMillisSQLiteValue(dueAt: card.dueAt),
                .text(card.createdAt),
                .integer(Int64(card.reps)),
                .integer(Int64(card.lapses)),
                .text(card.fsrsCardState.rawValue),
                card.fsrsStepIndex.map { SQLiteValue.integer(Int64($0)) } ?? .null,
                card.fsrsStability.map(SQLiteValue.real) ?? .null,
                card.fsrsDifficulty.map(SQLiteValue.real) ?? .null,
                card.fsrsLastReviewedAt.map(SQLiteValue.text) ?? .null,
                makeFsrsLastReviewedAtMillisSQLiteValue(fsrsLastReviewedAt: card.fsrsLastReviewedAt),
                card.fsrsScheduledDays.map { SQLiteValue.integer(Int64($0)) } ?? .null,
                .text(card.clientUpdatedAt),
                .text(card.lastModifiedByReplicaId),
                .text(card.lastOperationId),
                .text(card.updatedAt),
                .text(status.rawValue),
                card.deletedAt.map(SQLiteValue.text) ?? .null,
                .text(workspaceId),
                .text(card.cardId)
            ]
        )
        try cardStore.replaceCardTagsReadModel(
            workspaceId: workspaceId,
            cardId: card.cardId,
            tags: card.deletedAt == nil ? card.tags : []
        )
    }

    private func upsertRemoteDeck(
        workspaceId: String,
        deck: Deck,
        deckStore: DeckStore
    ) throws {
        let filterJson = try self.core.encodeJsonString(value: deck.filterDefinition)
        let existingDeck = try deckStore.loadOptionalDeckIncludingDeleted(workspaceId: workspaceId, deckId: deck.deckId)

        if existingDeck == nil {
            try self.core.execute(
                sql: """
                INSERT INTO decks (
                    deck_id,
                    workspace_id,
                    name,
                    filter_definition_json,
                    created_at,
                    client_updated_at,
                    last_modified_by_replica_id,
                    last_operation_id,
                    updated_at,
                    deleted_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                values: [
                    .text(deck.deckId),
                    .text(workspaceId),
                    .text(deck.name),
                    .text(filterJson),
                    .text(deck.createdAt),
                    .text(deck.clientUpdatedAt),
                    .text(deck.lastModifiedByReplicaId),
                    .text(deck.lastOperationId),
                    .text(deck.updatedAt),
                    deck.deletedAt.map(SQLiteValue.text) ?? .null
                ]
            )
            return
        }

        _ = try self.core.execute(
            sql: """
            UPDATE decks
            SET name = ?, filter_definition_json = ?, created_at = ?, client_updated_at = ?, last_modified_by_replica_id = ?, last_operation_id = ?, updated_at = ?, deleted_at = ?
            WHERE workspace_id = ? AND deck_id = ?
            """,
            values: [
                .text(deck.name),
                .text(filterJson),
                .text(deck.createdAt),
                .text(deck.clientUpdatedAt),
                .text(deck.lastModifiedByReplicaId),
                .text(deck.lastOperationId),
                .text(deck.updatedAt),
                deck.deletedAt.map(SQLiteValue.text) ?? .null,
                .text(workspaceId),
                .text(deck.deckId)
            ]
        )
    }

    func upsertRemoteWorkspaceSettings(
        workspaceId: String,
        settings: WorkspaceSchedulerSettings,
        workspaceSettingsStore: WorkspaceSettingsStore
    ) throws {
        _ = try self.core.execute(
            sql: """
            UPDATE workspaces
            SET fsrs_algorithm = ?, fsrs_desired_retention = ?, fsrs_learning_steps_minutes_json = ?, fsrs_relearning_steps_minutes_json = ?, fsrs_maximum_interval_days = ?, fsrs_enable_fuzz = ?, fsrs_client_updated_at = ?, fsrs_last_modified_by_replica_id = ?, fsrs_last_operation_id = ?, fsrs_updated_at = ?
            WHERE workspace_id = ?
            """,
            values: [
                .text(settings.algorithm),
                .real(settings.desiredRetention),
                .text(try workspaceSettingsStore.encodeIntegerArray(values: settings.learningStepsMinutes)),
                .text(try workspaceSettingsStore.encodeIntegerArray(values: settings.relearningStepsMinutes)),
                .integer(Int64(settings.maximumIntervalDays)),
                .integer(settings.enableFuzz ? 1 : 0),
                .text(settings.clientUpdatedAt),
                .text(settings.lastModifiedByReplicaId),
                .text(settings.lastOperationId),
                .text(settings.updatedAt),
                .text(workspaceId)
            ]
        )
    }

    private func insertRemoteReviewEvent(workspaceId: String, reviewEvent: ReviewEvent) throws -> Bool {
        let insertedRowCount = try self.core.execute(
            sql: """
            INSERT OR IGNORE INTO review_events (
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
                .text(reviewEvent.reviewEventId),
                .text(workspaceId),
                .text(reviewEvent.cardId),
                .text(reviewEvent.replicaId),
                .text(reviewEvent.clientEventId),
                .integer(Int64(reviewEvent.rating.rawValue)),
                .text(reviewEvent.reviewedAtClient),
                reviewEvent.reviewedTimeZone.map(SQLiteValue.text) ?? .null,
                .text(reviewEvent.reviewedAtServer)
            ]
        )
        return insertedRowCount > 0
    }
}

private func compareUtf8Strings(left: String, right: String) -> ComparisonResult {
    left.utf8.elementsEqual(right.utf8) ? .orderedSame
        : (left.utf8.lexicographicallyPrecedes(right.utf8) ? .orderedAscending : .orderedDescending)
}

func compareLwwTuple(
    leftClientUpdatedAt: String,
    leftDeviceId: String,
    leftOperationId: String,
    rightClientUpdatedAt: String,
    rightDeviceId: String,
    rightOperationId: String
) -> Int {
    let timestampComparison = compareUtf8Strings(left: leftClientUpdatedAt, right: rightClientUpdatedAt)
    if timestampComparison != .orderedSame {
        return timestampComparison == .orderedAscending ? -1 : 1
    }

    let deviceComparison = compareUtf8Strings(left: leftDeviceId, right: rightDeviceId)
    if deviceComparison != .orderedSame {
        return deviceComparison == .orderedAscending ? -1 : 1
    }

    let operationComparison = compareUtf8Strings(left: leftOperationId, right: rightOperationId)
    if operationComparison == .orderedAscending {
        return -1
    }

    if operationComparison == .orderedDescending {
        return 1
    }

    return 0
}

/// The same operation with the same client timestamp is this device's write coming back. The replica id
/// cannot tell: the server stores one derived from workspace and installation, not the local installation id.
/// Card publications can also advance the timestamp without changing the stored study or content fields.
private func isOwnWriteEcho(
    existingOperationId: String,
    existingClientUpdatedAt: String,
    incomingOperationId: String,
    incomingClientUpdatedAt: String
) -> Bool {
    existingOperationId == incomingOperationId && existingClientUpdatedAt == incomingClientUpdatedAt
}

private func compareLwwCard(left: Card, right: Card) -> Int {
    compareLwwTuple(
        leftClientUpdatedAt: left.clientUpdatedAt,
        leftDeviceId: left.lastModifiedByReplicaId,
        leftOperationId: left.lastOperationId,
        rightClientUpdatedAt: right.clientUpdatedAt,
        rightDeviceId: right.lastModifiedByReplicaId,
        rightOperationId: right.lastOperationId
    )
}

private func compareLwwDeck(left: Deck, right: Deck) -> Int {
    compareLwwTuple(
        leftClientUpdatedAt: left.clientUpdatedAt,
        leftDeviceId: left.lastModifiedByReplicaId,
        leftOperationId: left.lastOperationId,
        rightClientUpdatedAt: right.clientUpdatedAt,
        rightDeviceId: right.lastModifiedByReplicaId,
        rightOperationId: right.lastOperationId
    )
}

private func compareLwwMediaAsset(left: MediaAsset, right: MediaAsset) -> Int {
    compareLwwTuple(
        leftClientUpdatedAt: left.clientUpdatedAt,
        leftDeviceId: left.lastModifiedByReplicaId,
        leftOperationId: left.lastOperationId,
        rightClientUpdatedAt: right.clientUpdatedAt,
        rightDeviceId: right.lastModifiedByReplicaId,
        rightOperationId: right.lastOperationId
    )
}

private func compareLwwWorkspaceSettings(left: WorkspaceSchedulerSettings, right: WorkspaceSchedulerSettings) -> Int {
    compareLwwTuple(
        leftClientUpdatedAt: left.clientUpdatedAt,
        leftDeviceId: left.lastModifiedByReplicaId,
        leftOperationId: left.lastOperationId,
        rightClientUpdatedAt: right.clientUpdatedAt,
        rightDeviceId: right.lastModifiedByReplicaId,
        rightOperationId: right.lastOperationId
    )
}

private func remoteCardReviewScheduleImpact(existingCard: Card?, remoteCard: Card, effectiveStatus: CardStatus) -> Bool {
    guard let existingCard else {
        return remoteCard.deletedAt == nil && effectiveStatus == .active
    }

    return existingCard.status != effectiveStatus
        || existingCard.dueAt != remoteCard.dueAt
        || existingCard.deletedAt != remoteCard.deletedAt
        || existingCard.reps != remoteCard.reps
        || existingCard.lapses != remoteCard.lapses
        || existingCard.fsrsCardState != remoteCard.fsrsCardState
        || existingCard.fsrsStepIndex != remoteCard.fsrsStepIndex
        || existingCard.fsrsStability != remoteCard.fsrsStability
        || existingCard.fsrsDifficulty != remoteCard.fsrsDifficulty
        || existingCard.fsrsLastReviewedAt != remoteCard.fsrsLastReviewedAt
        || existingCard.fsrsScheduledDays != remoteCard.fsrsScheduledDays
}
