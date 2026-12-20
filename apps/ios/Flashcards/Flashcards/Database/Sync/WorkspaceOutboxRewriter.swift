import Foundation

private struct WorkspaceForkOutboxRow {
    let operationId: String
    let entityType: SyncEntityType
    let entityId: String
    let payloadJson: String
}

private enum WorkspaceForkJSONValue: Codable, Equatable {
    case object([String: WorkspaceForkJSONValue])
    case array([WorkspaceForkJSONValue])
    case string(String)
    case integer(Int)
    case double(Double)
    case bool(Bool)
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int.self) {
            self = .integer(value)
        } else if let value = try? container.decode(Double.self) {
            self = .double(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([WorkspaceForkJSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: WorkspaceForkJSONValue].self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .object(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .string(let value):
            try container.encode(value)
        case .integer(let value):
            try container.encode(value)
        case .double(let value):
            try container.encode(value)
        case .bool(let value):
            try container.encode(value)
        case .null:
            try container.encodeNil()
        }
    }
}

private extension Dictionary where Key == String, Value == WorkspaceForkJSONValue {
    mutating func replaceCardIdentity(cardId: String) {
        self["cardId"] = .string(cardId)
        if case .object(var metadata) = self["metadata"] {
            metadata.removeValue(forKey: CardMetadata.CodingKeys.maintenanceRevision.rawValue)
            self["metadata"] = .object(metadata)
        }
    }

    func requireString(fieldName: String, context: String) throws -> String {
        guard let value = self[fieldName] else {
            throw LocalStoreError.database("Workspace identity fork payload is missing \(fieldName) for \(context)")
        }

        guard case .string(let stringValue) = value else {
            throw LocalStoreError.database("Workspace identity fork payload field \(fieldName) is not a string for \(context)")
        }

        return stringValue
    }
}

struct WorkspaceOutboxRewriter {
    let core: DatabaseCore

    // Both the card and its hold lose their maintenance revision on a new identity.
    // Compare the original basis first, including resets of never-reviewed cards.
    func discardObsoleteDeferralBeforeRemap(store: ReviewModeStore, sourceCardId: String) throws {
        guard let hold = try store.loadReviewDeferral(cardId: sourceCardId) else { return }
        guard try !store.hasMatchingDeferralBasis(cardId: sourceCardId) else { return }
        try self.core.execute(
            sql: """
            DELETE FROM outbox WHERE workspace_id = ? AND entity_type = 'review_deferral'
                AND entity_id = ? AND operation_id = ?
            """,
            values: [.text(store.scope.workspaceId), .text(sourceCardId), .text(hold.lastOperationId)]
        )
        try self.core.execute(
            sql: "DELETE FROM review_deferrals WHERE workspace_id = ? AND owner_id = ? AND card_id = ?",
            values: store.scope.bindings + [.text(sourceCardId)]
        )
    }

    func rewriteOutboxForWorkspaceFork(
        sourceWorkspaceId: String,
        destinationWorkspaceId: String,
        forkMappings: WorkspaceForkIdMappings
    ) throws {
        let rows = try self.loadWorkspaceForkOutboxRows(workspaceId: sourceWorkspaceId)
        for row in rows {
            let rewrittenEntityId = try self.rewrittenWorkspaceForkOutboxEntityId(
                row: row,
                destinationWorkspaceId: destinationWorkspaceId,
                forkMappings: forkMappings
            )
            let rewrittenPayloadJson = try self.rewrittenWorkspaceForkOutboxPayloadJson(
                row: row,
                destinationWorkspaceId: destinationWorkspaceId,
                forkMappings: forkMappings
            )
            try self.core.execute(
                sql: """
                UPDATE outbox
                SET workspace_id = ?, entity_id = ?, payload_json = ?
                WHERE operation_id = ?
                """,
                values: [
                    .text(destinationWorkspaceId),
                    .text(rewrittenEntityId),
                    .text(rewrittenPayloadJson),
                    .text(row.operationId)
                ]
            )
        }
    }

    func rewriteOutboxForCardPublicSyncConflict(
        workspaceId: String,
        sourceCardId: String,
        replacementCardId: String
    ) throws {
        try OutboxStore(core: self.core).cancelGuestDemoCleanup(workspaceId: workspaceId, cardId: sourceCardId)
        let rows: [WorkspaceForkOutboxRow] = try self.loadWorkspaceForkOutboxRows(workspaceId: workspaceId)
        for row in rows {
            switch row.entityType {
            case .studyAction, .studyUndo:
                let write = try core.decoder.decode(PendingStudyWrite.self, from: Data(row.payloadJson.utf8))
                if write.entry.payload.cardId == sourceCardId {
                    throw LocalStoreError.validation("Cannot reassign card \(sourceCardId) with pending study operation \(row.operationId)")
                }
            case .card, .reviewDeferral:
                try self.rewriteCardOutboxRowForPublicSyncConflict(
                    row: row,
                    sourceCardId: sourceCardId,
                    replacementCardId: replacementCardId
                )
            case .reviewEvent, .practiceAnswer:
                try self.rewriteOutboxCardReferenceForPublicSyncConflict(
                    row: row,
                    sourceCardId: sourceCardId,
                    replacementCardId: replacementCardId
                )
            case .deck, .mediaAsset, .workspaceSchedulerSettings:
                break
            }
        }
    }

    func rewriteOutboxForDeckPublicSyncConflict(
        workspaceId: String,
        sourceDeckId: String,
        replacementDeckId: String
    ) throws {
        let rows: [WorkspaceForkOutboxRow] = try self.loadWorkspaceForkOutboxRows(workspaceId: workspaceId)
        for row in rows where row.entityType.isStudy {
            let write = try core.decoder.decode(PendingStudyWrite.self, from: Data(row.payloadJson.utf8))
            if write.entry.payload.filter == .deck(deckId: sourceDeckId) {
                throw LocalStoreError.validation("Cannot reassign deck \(sourceDeckId) with pending study operation \(row.operationId)")
            }
        }
        for row in rows {
            guard row.entityType == .deck else {
                continue
            }

            try self.rewriteDeckOutboxRowForPublicSyncConflict(
                row: row,
                sourceDeckId: sourceDeckId,
                replacementDeckId: replacementDeckId
            )
        }
    }

    func rewriteOutboxForReviewEventPublicSyncConflict(
        workspaceId: String,
        sourceReviewEventId: String,
        replacementReviewEventId: String
    ) throws {
        let rows: [WorkspaceForkOutboxRow] = try self.loadWorkspaceForkOutboxRows(workspaceId: workspaceId)
        for row in rows {
            guard row.entityType == .reviewEvent else {
                continue
            }

            try self.rewriteReviewEventOutboxRowForPublicSyncConflict(
                row: row,
                sourceReviewEventId: sourceReviewEventId,
                replacementReviewEventId: replacementReviewEventId
            )
        }
    }

    private func loadWorkspaceForkOutboxRows(workspaceId: String) throws -> [WorkspaceForkOutboxRow] {
        try self.core.query(
            sql: """
            SELECT operation_id, entity_type, entity_id, payload_json
            FROM outbox
            WHERE workspace_id = ? AND operation_type <> ?
            ORDER BY created_at ASC, operation_id ASC
            """,
            values: [.text(workspaceId), .text(SyncAction.deleteGuestDemo.rawValue)]
        ) { statement in
            let entityTypeRaw = DatabaseCore.columnText(statement: statement, index: 1)
            guard let entityType = SyncEntityType(rawValue: entityTypeRaw) else {
                throw LocalStoreError.database("Stored outbox entity type is invalid during workspace fork: \(entityTypeRaw)")
            }
            return WorkspaceForkOutboxRow(
                operationId: DatabaseCore.columnText(statement: statement, index: 0),
                entityType: entityType,
                entityId: DatabaseCore.columnText(statement: statement, index: 2),
                payloadJson: DatabaseCore.columnText(statement: statement, index: 3)
            )
        }
    }

    private func rewrittenWorkspaceForkOutboxEntityId(
        row: WorkspaceForkOutboxRow,
        destinationWorkspaceId: String,
        forkMappings: WorkspaceForkIdMappings
    ) throws -> String {
        switch row.entityType {
        case .card, .reviewDeferral:
            return try forkMappings.cardIdsBySourceId.requireMappedId(entityType: "card", sourceId: row.entityId)
        case .practiceAnswer, .studyAction, .studyUndo:
            return row.entityId
        case .deck:
            return try forkMappings.deckIdsBySourceId.requireMappedId(entityType: "deck", sourceId: row.entityId)
        case .mediaAsset:
            return try forkMappings.mediaAssetIdsBySourceId.requireMappedId(
                entityType: "media_asset",
                sourceId: row.entityId
            )
        case .workspaceSchedulerSettings:
            return destinationWorkspaceId
        case .reviewEvent:
            return try forkMappings.reviewEventIdsBySourceId.requireMappedId(
                entityType: "review_event",
                sourceId: row.entityId
            )
        }
    }

    private func rewrittenWorkspaceForkOutboxPayloadJson(
        row: WorkspaceForkOutboxRow,
        destinationWorkspaceId: String,
        forkMappings: WorkspaceForkIdMappings
    ) throws -> String {
        var payload = try self.core.decoder.decode(
            [String: WorkspaceForkJSONValue].self,
            from: Data(row.payloadJson.utf8)
        )

        switch row.entityType {
        case .studyAction, .studyUndo:
            var write = try core.decoder.decode(PendingStudyWrite.self, from: Data(row.payloadJson.utf8))
            write.entry.payload.cardId = try forkMappings.cardIdsBySourceId.requireMappedId(
                entityType: "card", sourceId: write.entry.payload.cardId
            )
            if write.entry.payload.kind.isReview { write.entry.payload.maintenanceRevision = 0 }
            if case .deck(let deckId) = write.entry.payload.filter {
                write.entry.payload.filter = .deck(deckId: try forkMappings.deckIdsBySourceId.requireMappedId(
                    entityType: "deck", sourceId: deckId
                ))
            }
            try write.entry.validate()
            return try core.encodeJsonString(value: write)
        case .reviewDeferral, .practiceAnswer:
            let sourceCardId = try payload.requireString(fieldName: "cardId", context: row.operationId)
            payload["cardId"] = .string(
                try forkMappings.cardIdsBySourceId.requireMappedId(entityType: "card", sourceId: sourceCardId)
            )
            if row.entityType == .reviewDeferral {
                payload["maintenanceRevision"] = .integer(0)
            }
        case .card:
            let sourceCardId = try payload.requireString(fieldName: "cardId", context: "fork.outbox.card.cardId")
            payload.replaceCardIdentity(
                cardId: try forkMappings.cardIdsBySourceId.requireMappedId(entityType: "card", sourceId: sourceCardId)
            )
            // The pending card body still carries the source asset ids, so it
            // has to follow the same rewrite the forked card row received.
            if forkMappings.mediaAssetIdsBySourceId.isEmpty == false {
                payload["frontText"] = .string(
                    markdownByRewritingManagedMediaAssetIds(
                        text: try payload.requireString(fieldName: "frontText", context: "fork.outbox.card.frontText"),
                        mediaAssetIdsBySourceId: forkMappings.mediaAssetIdsBySourceId
                    )
                )
                payload["backText"] = .string(
                    markdownByRewritingManagedMediaAssetIds(
                        text: try payload.requireString(fieldName: "backText", context: "fork.outbox.card.backText"),
                        mediaAssetIdsBySourceId: forkMappings.mediaAssetIdsBySourceId
                    )
                )
            }
        case .deck:
            let sourceDeckId = try payload.requireString(fieldName: "deckId", context: "fork.outbox.deck.deckId")
            payload["deckId"] = .string(
                try forkMappings.deckIdsBySourceId.requireMappedId(entityType: "deck", sourceId: sourceDeckId)
            )
        case .mediaAsset:
            let sourceMediaAssetId = try payload.requireString(
                fieldName: "mediaAssetId",
                context: "fork.outbox.mediaAsset.mediaAssetId"
            )
            payload["mediaAssetId"] = .string(
                try forkMappings.mediaAssetIdsBySourceId.requireMappedId(
                    entityType: "media_asset",
                    sourceId: sourceMediaAssetId
                )
            )
            payload["workspaceId"] = .string(destinationWorkspaceId)
        case .workspaceSchedulerSettings:
            break
        case .reviewEvent:
            let sourceReviewEventId = try payload.requireString(
                fieldName: "reviewEventId",
                context: "fork.outbox.reviewEvent.reviewEventId"
            )
            let sourceCardId = try payload.requireString(
                fieldName: "cardId",
                context: "fork.outbox.reviewEvent.cardId"
            )
            payload["reviewEventId"] = .string(
                try forkMappings.reviewEventIdsBySourceId.requireMappedId(
                    entityType: "review_event",
                    sourceId: sourceReviewEventId
                )
            )
            payload["cardId"] = .string(
                try forkMappings.cardIdsBySourceId.requireMappedId(entityType: "card", sourceId: sourceCardId)
            )
        }

        return try self.core.encodeJsonString(value: payload)
    }

    private func rewriteCardOutboxRowForPublicSyncConflict(
        row: WorkspaceForkOutboxRow,
        sourceCardId: String,
        replacementCardId: String
    ) throws {
        var payload: [String: WorkspaceForkJSONValue] = try self.decodeWorkspaceForkOutboxPayload(row: row)
        let payloadCardId: String = try payload.requireString(
            fieldName: "cardId",
            context: "publicSyncConflict.outbox.card.cardId"
        )
        let rowReferencesSource: Bool = row.entityId == sourceCardId
        let payloadReferencesSource: Bool = payloadCardId == sourceCardId
        guard rowReferencesSource == payloadReferencesSource else {
            throw LocalStoreError.database(
                "Public sync conflict recovery found mismatched card outbox ids for operation \(row.operationId): entityId=\(row.entityId) payload.cardId=\(payloadCardId)"
            )
        }
        guard rowReferencesSource else {
            return
        }

        payload.replaceCardIdentity(cardId: replacementCardId)
        if row.entityType == .reviewDeferral {
            payload["maintenanceRevision"] = .integer(0)
        }
        try self.updatePublicSyncConflictOutboxRow(
            operationId: row.operationId,
            entityId: replacementCardId,
            payload: payload
        )
    }

    private func rewriteDeckOutboxRowForPublicSyncConflict(
        row: WorkspaceForkOutboxRow,
        sourceDeckId: String,
        replacementDeckId: String
    ) throws {
        var payload: [String: WorkspaceForkJSONValue] = try self.decodeWorkspaceForkOutboxPayload(row: row)
        let payloadDeckId: String = try payload.requireString(
            fieldName: "deckId",
            context: "publicSyncConflict.outbox.deck.deckId"
        )
        let rowReferencesSource: Bool = row.entityId == sourceDeckId
        let payloadReferencesSource: Bool = payloadDeckId == sourceDeckId
        guard rowReferencesSource == payloadReferencesSource else {
            throw LocalStoreError.database(
                "Public sync conflict recovery found mismatched deck outbox ids for operation \(row.operationId): entityId=\(row.entityId) payload.deckId=\(payloadDeckId)"
            )
        }
        guard rowReferencesSource else {
            return
        }

        payload["deckId"] = .string(replacementDeckId)
        try self.updatePublicSyncConflictOutboxRow(
            operationId: row.operationId,
            entityId: replacementDeckId,
            payload: payload
        )
    }

    private func rewriteOutboxCardReferenceForPublicSyncConflict(
        row: WorkspaceForkOutboxRow,
        sourceCardId: String,
        replacementCardId: String
    ) throws {
        var payload: [String: WorkspaceForkJSONValue] = try self.decodeWorkspaceForkOutboxPayload(row: row)
        let payloadCardId: String = try payload.requireString(
            fieldName: "cardId",
            context: "publicSyncConflict.outbox.\(row.entityType.rawValue).cardId"
        )
        guard payloadCardId == sourceCardId else {
            return
        }

        payload["cardId"] = .string(replacementCardId)
        try self.updatePublicSyncConflictOutboxRow(
            operationId: row.operationId,
            entityId: row.entityId,
            payload: payload
        )
    }

    private func rewriteReviewEventOutboxRowForPublicSyncConflict(
        row: WorkspaceForkOutboxRow,
        sourceReviewEventId: String,
        replacementReviewEventId: String
    ) throws {
        var payload: [String: WorkspaceForkJSONValue] = try self.decodeWorkspaceForkOutboxPayload(row: row)
        let payloadReviewEventId: String = try payload.requireString(
            fieldName: "reviewEventId",
            context: "publicSyncConflict.outbox.reviewEvent.reviewEventId"
        )
        let rowReferencesSource: Bool = row.entityId == sourceReviewEventId
        let payloadReferencesSource: Bool = payloadReviewEventId == sourceReviewEventId
        guard rowReferencesSource == payloadReferencesSource else {
            throw LocalStoreError.database(
                "Public sync conflict recovery found mismatched review_event outbox ids for operation \(row.operationId): entityId=\(row.entityId) payload.reviewEventId=\(payloadReviewEventId)"
            )
        }
        guard rowReferencesSource else {
            return
        }

        payload["reviewEventId"] = .string(replacementReviewEventId)
        try self.updatePublicSyncConflictOutboxRow(
            operationId: row.operationId,
            entityId: replacementReviewEventId,
            payload: payload
        )
    }

    private func decodeWorkspaceForkOutboxPayload(
        row: WorkspaceForkOutboxRow
    ) throws -> [String: WorkspaceForkJSONValue] {
        try self.core.decoder.decode(
            [String: WorkspaceForkJSONValue].self,
            from: Data(row.payloadJson.utf8)
        )
    }

    private func updatePublicSyncConflictOutboxRow(
        operationId: String,
        entityId: String,
        payload: [String: WorkspaceForkJSONValue]
    ) throws {
        try self.core.execute(
            sql: """
            UPDATE outbox
            SET entity_id = ?, payload_json = ?,
                last_error = CASE WHEN \(OutboxStore.rejectedPracticePredicate) THEN last_error END
            WHERE operation_id = ?
            """,
            values: [
                .text(entityId),
                .text(try self.core.encodeJsonString(value: payload)),
                .text(operationId)
            ]
        )
    }
}
