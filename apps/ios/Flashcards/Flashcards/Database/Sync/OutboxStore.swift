import Foundation

private struct CardOutboxPayload: Codable {
    let cardId: String
    let frontText: String
    let backText: String
    let cardType: String
    let metadata: CardMetadata
    let tags: [String]
    let status: CardStatus?
    let statusOnly: Bool?
    let previouslyReviewable: Bool
    let dueAt: String?
    let createdAt: String
    let reps: Int
    let lapses: Int
    let fsrsCardState: String
    let fsrsStepIndex: Int?
    let fsrsStability: Double?
    let fsrsDifficulty: Double?
    let fsrsLastReviewedAt: String?
    let fsrsScheduledDays: Int?
    let deletedAt: String?
}

private struct CardOutboxIntent: Decodable {
    let statusOnly: Bool?
}

private struct LegacyCardOutboxPayload: Decodable {
    let frontText: String
    let backText: String
    let tags: [String]
    let effortLevel: String?
    let dueAt: String?
    let reps: Int
    let lapses: Int
    let fsrsCardState: String
    let fsrsStepIndex: Int?
    let fsrsStability: Double?
    let fsrsDifficulty: Double?
    let fsrsLastReviewedAt: String?
    let fsrsScheduledDays: Int?
    let deletedAt: String?
}

private struct PendingCardOutboxPayload: Decodable {
    let cardId: String
    let status: CardStatus?
    let previouslyReviewable: Bool?
    let deletedAt: String?
}

private struct DeckOutboxPayload: Codable {
    let deckId: String
    let name: String
    let filterDefinition: DeckFilterDefinition
    let createdAt: String
    let deletedAt: String?
}

private struct WorkspaceSchedulerSettingsOutboxPayload: Codable {
    let algorithm: String
    let desiredRetention: Double
    let learningStepsMinutes: [Int]
    let relearningStepsMinutes: [Int]
    let maximumIntervalDays: Int
    let enableFuzz: Bool
}

private struct ReviewEventOutboxPayload: Codable {
    let reviewEventId: String
    let cardId: String
    let installationId: String
    let clientEventId: String
    let rating: Int
    let reviewedAtClient: String
    let reviewedTimeZone: String?
}

private struct ReviewEventOutboxCandidate {
    let operationId: String
    let payloadJson: String
}

private struct PendingReviewScheduleCardTotalDeltaEntry {
    let operationId: String
    let entityId: String
    let isInitialCreate: Bool
    let payloadJson: String
    let locallySuspended: Bool
}

private struct PendingReviewScheduleCardTotalChange {
    let previouslyReviewable: Bool
    let finallyReviewable: Bool
}

struct DeletedOutboxEntriesSummary: Hashable {
    let operationCount: Int
}

private struct SyncStateRow {
    let lastAppliedHotChangeId: Int64
    let lastAppliedReviewSequenceId: Int64
    let hasHydratedHotState: Bool
    let needsCardStatusHydration: Bool
    let hasHydratedReviewHistory: Bool
    let pendingReviewHistoryImport: Bool
}

struct OutboxStore {
    let core: DatabaseCore

    func pendingOperationCount(workspaceId: String) throws -> Int {
        try self.core.scalarInt(
            sql: "SELECT COUNT(*) FROM outbox WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
    }

    func loadOutboxEntries(workspaceId: String, limit: Int) throws -> [PersistedOutboxEntry] {
        try self.core.query(
            sql: """
            SELECT operation_id, workspace_id, entity_type, entity_id, operation_type, payload_json, client_updated_at,
                created_at, attempt_count, last_error, review_schedule_impact, guest_demo_cleanup_dispatched
            FROM outbox
            WHERE workspace_id = ?
            ORDER BY created_at ASC, rowid ASC
            LIMIT ?
            """,
            values: [
                .text(workspaceId),
                .integer(Int64(limit))
            ]
        ) { statement in
            let entityTypeRaw = DatabaseCore.columnText(statement: statement, index: 2)
            guard let entityType = SyncEntityType(rawValue: entityTypeRaw) else {
                throw LocalStoreError.database("Stored outbox entity type is invalid: \(entityTypeRaw)")
            }

            let actionRaw = DatabaseCore.columnText(statement: statement, index: 4)
            guard let action = SyncAction(rawValue: actionRaw) else {
                throw LocalStoreError.database("Stored outbox action is invalid: \(actionRaw)")
            }

            let payloadJson = DatabaseCore.columnText(statement: statement, index: 5)
            let operationId = DatabaseCore.columnText(statement: statement, index: 0)
            let entityId = DatabaseCore.columnText(statement: statement, index: 3)
            let clientUpdatedAt = DatabaseCore.columnText(statement: statement, index: 6)

            return PersistedOutboxEntry(
                operationId: operationId,
                workspaceId: DatabaseCore.columnText(statement: statement, index: 1),
                createdAt: DatabaseCore.columnText(statement: statement, index: 7),
                attemptCount: Int(DatabaseCore.columnInt64(statement: statement, index: 8)),
                lastError: DatabaseCore.columnOptionalText(statement: statement, index: 9) ?? "",
                reviewScheduleImpact: DatabaseCore.columnInt64(statement: statement, index: 10) != 0,
                guestDemoCleanupDispatched: DatabaseCore.columnInt64(statement: statement, index: 11) != 0,
                operation: try self.decodeOutboxOperation(
                    workspaceId: workspaceId,
                    operationId: operationId,
                    entityType: entityType,
                    entityId: entityId,
                    action: action,
                    clientUpdatedAt: clientUpdatedAt,
                    payloadJson: payloadJson
                )
            )
        }
    }

    func claimNextPushBatch(workspaceId: String, limit: Int) throws -> [PersistedOutboxEntry] {
        while true {
            let (entries, claimed) = try self.core.inTransaction {
                let entries = try self.loadOutboxEntries(workspaceId: workspaceId, limit: limit)
                let claimed = try entries.filter { entry in
                    guard case .guestDemoCleanup(let payload) = entry.operation.payload,
                          !entry.guestDemoCleanupDispatched else {
                        return true
                    }
                    let card = try CardStore(core: self.core).loadOptionalCardIncludingDeleted(
                        workspaceId: workspaceId, cardId: entry.operation.entityId
                    )
                    guard let card, card.isReviewable, card.metadata.onboardingDemo?.wasEdited != true,
                          card.lastOperationId == payload.expectedLastOperationId,
                          card.clientUpdatedAt == payload.expectedClientUpdatedAt else {
                        try self.deleteOutboxEntries(operationIds: [entry.operationId])
                        return false
                    }
                    // The claim is durable before transport. A concurrent edit can only cancel unclaimed cleanup.
                    try self.core.execute(
                        sql: "UPDATE outbox SET guest_demo_cleanup_dispatched = 1 WHERE operation_id = ?",
                        values: [.text(entry.operationId)]
                    )
                    return true
                }
                return (entries, claimed)
            }
            if entries.isEmpty || !claimed.isEmpty {
                return claimed
            }
        }
    }

    func deleteOutboxEntries(operationIds: [String]) throws {
        for operationId in operationIds {
            _ = try self.core.execute(
                sql: "DELETE FROM outbox WHERE operation_id = ?",
                values: [.text(operationId)]
            )
        }
    }

    func deleteAllOutboxEntries(workspaceId: String) throws {
        _ = try self.core.execute(
            sql: "DELETE FROM outbox WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
    }

    func deleteStaleReviewEventOutboxEntries(
        workspaceId: String,
        currentInstallationId: String
    ) throws -> DeletedOutboxEntriesSummary {
        let candidates = try self.core.query(
            sql: """
            SELECT operation_id, payload_json
            FROM outbox
            WHERE workspace_id = ? AND entity_type = 'review_event'
            """,
            values: [.text(workspaceId)]
        ) { statement in
            ReviewEventOutboxCandidate(
                operationId: DatabaseCore.columnText(statement: statement, index: 0),
                payloadJson: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }

        let staleCandidates = try candidates.filter { candidate in
            let payload = try self.core.decoder.decode(
                ReviewEventOutboxPayload.self,
                from: Data(candidate.payloadJson.utf8)
            )
            return payload.installationId != currentInstallationId
        }

        let staleOperationIds = staleCandidates.map(\.operationId)
        try self.deleteOutboxEntries(operationIds: staleOperationIds)
        return DeletedOutboxEntriesSummary(operationCount: staleOperationIds.count)
    }

    func hasPendingCardOperation(
        workspaceId: String,
        installationId: String
    ) throws -> Bool {
        try self.hasPendingReviewScheduleImpactingCardOperation(
            workspaceId: workspaceId,
            installationId: installationId
        )
    }

    func hasPendingReviewScheduleImpactingCardOperation(
        workspaceId: String,
        installationId: String
    ) throws -> Bool {
        try self.core.scalarInt(
            sql: """
            SELECT EXISTS(
                SELECT 1
                FROM outbox
                WHERE workspace_id = ?
                    AND installation_id = ?
                    AND entity_type = 'card'
                    AND review_schedule_impact = 1
                LIMIT 1
            )
            """,
            values: [
                .text(workspaceId),
                .text(installationId),
            ]
        ) == 1
    }

    func pendingCardStatus(workspaceId: String, cardId: String) throws -> CardStatus? {
        let status = try self.core.query(
            sql: """
            SELECT json_extract(payload_json, '$.status')
            FROM outbox
            WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ? AND operation_type = 'upsert'
                AND json_extract(payload_json, '$.status') IS NOT NULL
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1
            """,
            values: [.text(workspaceId), .text(cardId)]
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        }.first
        guard let status else { return nil }
        guard let cardStatus = CardStatus(rawValue: status) else {
            throw LocalStoreError.database("Invalid pending study status for card (cardId)")
        }
        return cardStatus
    }

    func cancelGuestDemoCleanup(workspaceId: String, cardId: String) throws {
        try self.core.execute(
            sql: """
            DELETE FROM outbox
            WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ? AND operation_type = ?
                AND guest_demo_cleanup_dispatched = 0
            """,
            values: [.text(workspaceId), .text(cardId), .text(SyncAction.deleteGuestDemo.rawValue)]
        )
    }

    func releaseGuestDemoCleanupClaims(operationIds: Set<String>) throws {
        for operationId in operationIds {
            try self.core.execute(
                sql: "UPDATE outbox SET guest_demo_cleanup_dispatched = 0 WHERE operation_id = ? AND operation_type = ?",
                values: [.text(operationId), .text(SyncAction.deleteGuestDemo.rawValue)]
            )
        }
    }

    func rebasePendingCardReviewEligibility(workspaceId: String, cardId: String, isReviewable: Bool) throws {
        try self.core.execute(
            sql: """
            UPDATE outbox
            SET payload_json = json_set(payload_json, '$.previouslyReviewable', json(?))
            WHERE operation_id = (
                SELECT operation_id FROM outbox
                WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ? AND operation_type = 'upsert'
                    AND review_schedule_impact = 1
                ORDER BY created_at ASC, rowid ASC
                LIMIT 1
            )
            """,
            values: [.text(isReviewable ? "true" : "false"), .text(workspaceId), .text(cardId)]
        )
    }

    func pendingCardReviewEligibilityBaseline(workspaceId: String, cardId: String) throws -> Bool? {
        try self.core.query(
            sql: """
            SELECT COALESCE(json_extract(outbox.payload_json, '$.previouslyReviewable'),
                            NOT outbox.is_initial_create AND COALESCE(cards.status <> 'suspended', 1))
            FROM outbox
            LEFT JOIN cards ON cards.workspace_id = outbox.workspace_id AND cards.card_id = outbox.entity_id
            WHERE outbox.workspace_id = ? AND outbox.entity_type = 'card' AND outbox.entity_id = ?
                AND outbox.operation_type = 'upsert' AND outbox.review_schedule_impact = 1
            ORDER BY outbox.created_at ASC, outbox.rowid ASC
            LIMIT 1
            """,
            values: [.text(workspaceId), .text(cardId)]
        ) { statement in
            DatabaseCore.columnInt64(statement: statement, index: 0) != 0
        }.first
    }

    func loadPendingReviewScheduleCardTotalDelta(
        workspaceId: String,
        installationId: String
    ) throws -> Int {
        let entries = try self.core.query(
            sql: """
            SELECT outbox.operation_id, outbox.entity_id, outbox.is_initial_create, outbox.payload_json, cards.status
            FROM outbox
            LEFT JOIN cards ON cards.workspace_id = outbox.workspace_id AND cards.card_id = outbox.entity_id
            WHERE outbox.workspace_id = ?
                AND outbox.installation_id = ?
                AND outbox.entity_type = 'card'
                AND outbox.operation_type = 'upsert'
                AND outbox.review_schedule_impact = 1
            ORDER BY outbox.created_at ASC, outbox.rowid ASC
            """,
            values: [
                .text(workspaceId),
                .text(installationId),
            ]
        ) { statement in
            PendingReviewScheduleCardTotalDeltaEntry(
                operationId: DatabaseCore.columnText(statement: statement, index: 0),
                entityId: DatabaseCore.columnText(statement: statement, index: 1),
                isInitialCreate: DatabaseCore.columnInt64(statement: statement, index: 2) != 0,
                payloadJson: DatabaseCore.columnText(statement: statement, index: 3),
                locallySuspended: DatabaseCore.columnOptionalText(statement: statement, index: 4) == CardStatus.suspended.rawValue
            )
        }

        var changesByCardId: [String: PendingReviewScheduleCardTotalChange] = [:]
        for entry in entries {
            let existingChange = changesByCardId[entry.entityId]
            let parsedChange = try self.parsePendingReviewScheduleCardTotalChange(entry: entry, precedingChange: existingChange)
            changesByCardId[entry.entityId] = PendingReviewScheduleCardTotalChange(
                previouslyReviewable: parsedChange.previouslyReviewable,
                finallyReviewable: parsedChange.finallyReviewable
            )
        }

        return changesByCardId.values.reduce(0) { total, change in
            total + (change.finallyReviewable ? 1 : 0) - (change.previouslyReviewable ? 1 : 0)
        }
    }

    func markOutboxEntriesFailed(operationIds: [String], message: String) throws {
        for operationId in operationIds {
            _ = try self.core.execute(
                sql: """
                UPDATE outbox
                SET attempt_count = attempt_count + 1, last_error = ?
                WHERE operation_id = ?
                """,
                values: [
                    .text(message),
                    .text(operationId)
                ]
            )
        }
    }

    func loadLastAppliedHotChangeId(workspaceId: String) throws -> Int64 {
        try self.loadSyncState(workspaceId: workspaceId).lastAppliedHotChangeId
    }

    func loadLastAppliedReviewSequenceId(workspaceId: String) throws -> Int64 {
        try self.loadSyncState(workspaceId: workspaceId).lastAppliedReviewSequenceId
    }

    func hasHydratedHotState(workspaceId: String) throws -> Bool {
        try self.loadSyncState(workspaceId: workspaceId).hasHydratedHotState
    }

    func hasHydratedReviewHistory(workspaceId: String) throws -> Bool {
        try self.loadSyncState(workspaceId: workspaceId).hasHydratedReviewHistory
    }

    func hasPendingReviewHistoryImport(workspaceId: String) throws -> Bool {
        try self.loadSyncState(workspaceId: workspaceId).pendingReviewHistoryImport
    }

    func needsCardStatusHydration(workspaceId: String) throws -> Bool {
        try self.loadSyncState(workspaceId: workspaceId).needsCardStatusHydration
    }

    func requireCardStatusHydration(workspaceId: String) throws {
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: "UPDATE sync_state SET needs_card_status_hydration = 1 WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
    }

    func finishCardStatusHydration(workspaceId: String) throws {
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: "UPDATE sync_state SET needs_card_status_hydration = 0, updated_at = ? WHERE workspace_id = ?",
            values: [.text(nowIsoTimestamp()), .text(workspaceId)]
        )
    }

    func recordReviewScheduleChange(workspaceId: String) throws {
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: "UPDATE sync_state SET review_schedule_acknowledgement_token = ? WHERE workspace_id = ?",
            values: [.text(UUID().uuidString), .text(workspaceId)]
        )
    }

    func loadReviewScheduleChangeTokens(workspaceIds: [String]) throws -> [String: String] {
        let placeholders = workspaceIds.map { _ in "?" }.joined(separator: ", ")
        let rows = try self.core.query(
            sql: """
            SELECT workspace_id, review_schedule_acknowledgement_token
            FROM sync_state
            WHERE workspace_id IN (\(placeholders)) AND review_schedule_acknowledgement_token IS NOT NULL
            """,
            values: workspaceIds.map(SQLiteValue.text)
        ) { statement in
            (
                DatabaseCore.columnText(statement: statement, index: 0),
                DatabaseCore.columnText(statement: statement, index: 1)
            )
        }
        return Dictionary(uniqueKeysWithValues: rows)
    }

    func pendingRemoteCardRefreshToken(workspaceId: String) throws -> String? {
        try self.core.query(
            sql: "SELECT pending_remote_card_refresh_token FROM sync_state WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        ) { statement in
            DatabaseCore.columnOptionalText(statement: statement, index: 0)
        }.first ?? nil
    }

    func markRemoteCardRefreshPending(workspaceId: String, reviewScheduleImpact: Bool) throws {
        let token = UUID().uuidString
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: """
            UPDATE sync_state SET pending_remote_card_refresh_token = ?,
                review_schedule_acknowledgement_token =
                    CASE WHEN ? THEN ? ELSE review_schedule_acknowledgement_token END
            WHERE workspace_id = ?
            """,
            values: [.text(token), .integer(reviewScheduleImpact ? 1 : 0), .text(token), .text(workspaceId)]
        )
    }

    func finishRemoteCardRefresh(workspaceId: String, token: String) throws {
        try self.core.execute(
            sql: "UPDATE sync_state SET pending_remote_card_refresh_token = NULL WHERE workspace_id = ? AND pending_remote_card_refresh_token = ?",
            values: [.text(workspaceId), .text(token)]
        )
    }

    private func loadSyncState(workspaceId: String) throws -> SyncStateRow {
        try self.ensureSyncStateExists(workspaceId: workspaceId)

        let values = try self.core.query(
            sql: """
            SELECT
                last_applied_hot_change_id,
                last_applied_review_sequence_id,
                has_hydrated_hot_state,
                has_hydrated_review_history,
                pending_review_history_import,
                needs_card_status_hydration
            FROM sync_state
            WHERE workspace_id = ?
            LIMIT 1
            """,
            values: [.text(workspaceId)]
        ) { statement in
            SyncStateRow(
                lastAppliedHotChangeId: DatabaseCore.columnInt64(statement: statement, index: 0),
                lastAppliedReviewSequenceId: DatabaseCore.columnInt64(statement: statement, index: 1),
                hasHydratedHotState: DatabaseCore.columnInt64(statement: statement, index: 2) != 0,
                needsCardStatusHydration: DatabaseCore.columnInt64(statement: statement, index: 5) != 0,
                hasHydratedReviewHistory: DatabaseCore.columnInt64(statement: statement, index: 3) != 0,
                pendingReviewHistoryImport: DatabaseCore.columnInt64(statement: statement, index: 4) != 0
            )
        }

        guard let syncState = values.first else {
            throw LocalStoreError.database("Sync state row is missing")
        }

        return syncState
    }

    private func ensureSyncStateExists(workspaceId: String) throws {
        let workspaceCount = try self.core.scalarInt(
            sql: "SELECT COUNT(*) FROM workspaces WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
        guard workspaceCount > 0 else {
            return
        }

        let syncStateCount = try self.core.scalarInt(
            sql: "SELECT COUNT(*) FROM sync_state WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
        if syncStateCount > 0 {
            return
        }

        try self.core.execute(
            sql: """
            INSERT INTO sync_state (
                workspace_id,
                last_applied_hot_change_id,
                last_applied_review_sequence_id,
                has_hydrated_hot_state,
                has_hydrated_review_history,
                pending_review_history_import,
                updated_at
            )
            VALUES (?, 0, 0, 0, 0, 0, ?)
            """,
            values: [
                .text(workspaceId),
                .text(nowIsoTimestamp())
            ]
        )
    }

    func setLastAppliedHotChangeId(workspaceId: String, changeId: Int64) throws {
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: """
            UPDATE sync_state
            SET last_applied_hot_change_id = ?, updated_at = ?
            WHERE workspace_id = ?
            """,
            values: [
                .integer(changeId),
                .text(nowIsoTimestamp()),
                .text(workspaceId)
            ]
        )
    }

    func setLastAppliedReviewSequenceId(workspaceId: String, reviewSequenceId: Int64) throws {
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: """
            UPDATE sync_state
            SET last_applied_review_sequence_id = ?, updated_at = ?
            WHERE workspace_id = ?
            """,
            values: [
                .integer(reviewSequenceId),
                .text(nowIsoTimestamp()),
                .text(workspaceId)
            ]
        )
    }

    func setHasHydratedHotState(workspaceId: String, hasHydratedHotState: Bool) throws {
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: """
            UPDATE sync_state
            SET has_hydrated_hot_state = ?, updated_at = ?
            WHERE workspace_id = ?
            """,
            values: [
                .integer(hasHydratedHotState ? 1 : 0),
                .text(nowIsoTimestamp()),
                .text(workspaceId)
            ]
        )
    }

    func setHasHydratedReviewHistory(workspaceId: String, hasHydratedReviewHistory: Bool) throws {
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: """
            UPDATE sync_state
            SET has_hydrated_review_history = ?, updated_at = ?
            WHERE workspace_id = ?
            """,
            values: [
                .integer(hasHydratedReviewHistory ? 1 : 0),
                .text(nowIsoTimestamp()),
                .text(workspaceId)
            ]
        )
    }

    func setPendingReviewHistoryImport(workspaceId: String, pendingReviewHistoryImport: Bool) throws {
        try self.updateSyncState(
            workspaceId: workspaceId,
            sql: """
            UPDATE sync_state
            SET pending_review_history_import = ?, updated_at = ?
            WHERE workspace_id = ?
            """,
            values: [
                .integer(pendingReviewHistoryImport ? 1 : 0),
                .text(nowIsoTimestamp()),
                .text(workspaceId)
            ]
        )
    }

    private func updateSyncState(workspaceId: String, sql: String, values: [SQLiteValue]) throws {
        let updatedRows = try self.core.execute(
            sql: sql,
            values: values
        )

        if updatedRows == 0 {
            throw LocalStoreError.database("Sync state row is missing")
        }
    }

    #if !os(watchOS)
    func pendingCardMaintenanceRefresh(workspaceId: String) throws -> PendingCardMaintenanceRefresh? {
        try self.core.query(
            sql: """
            SELECT refresh_token, preview_fingerprint, is_acknowledged
            FROM pending_card_maintenance_refresh
            WHERE workspace_id = ?
            """,
            values: [.text(workspaceId)]
        ) { statement in
            PendingCardMaintenanceRefresh(
                token: DatabaseCore.columnText(statement: statement, index: 0),
                previewFingerprint: DatabaseCore.columnText(statement: statement, index: 1),
                status: DatabaseCore.columnInt64(statement: statement, index: 2) == 1 ? .acknowledged : .unresolved
            )
        }.first
    }

    func beginCardMaintenanceRefresh(workspaceId: String, token: String, previewFingerprint: String) throws {
        try self.core.inTransaction {
            let insertedRows = try self.core.execute(
                sql: """
                INSERT INTO pending_card_maintenance_refresh (workspace_id, refresh_token, preview_fingerprint, is_acknowledged)
                VALUES (?, ?, ?, 0)
                ON CONFLICT(workspace_id) DO NOTHING
                """,
                values: [.text(workspaceId), .text(token), .text(previewFingerprint)]
            )
            guard insertedRows == 1 else {
                throw CardMaintenanceError.refreshRequired
            }
        }
    }

    func acknowledgeCardMaintenanceRefresh(workspaceId: String, token: String) throws {
        try self.core.execute(
            sql: "UPDATE pending_card_maintenance_refresh SET is_acknowledged = 1 WHERE workspace_id = ? AND refresh_token = ?",
            values: [.text(workspaceId), .text(token)]
        )
    }

    func finishCardMaintenanceRefresh(workspaceId: String, token: String) throws {
        try self.core.execute(
            sql: "DELETE FROM pending_card_maintenance_refresh WHERE workspace_id = ? AND refresh_token = ?",
            values: [.text(workspaceId), .text(token)]
        )
    }

    func assertCardMaintenanceAllowsSnapshotWrites(workspaceId: String) throws {
        guard try self.pendingCardMaintenanceRefresh(workspaceId: workspaceId) == nil else {
            throw LocalStoreError.validation(CardMaintenanceError.refreshRequiredMessage)
        }
    }
    #endif

    // `isInitialCreate` is the explicit "this is the very first local upsert for
    // this card" bit consumed by loadPendingReviewScheduleCardTotalDelta. Callers
    // pass true exactly once per card (the create path) and false for every later
    // upsert (edits, tombstones, review-applied schedule writes). The bit is
    // persisted on the outbox row (see is_initial_create column, schema v15) so
    // pending card-total deltas read intent directly instead of inferring it from
    // a timestamp coincidence.
    func enqueueCardUpsertOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        card: Card,
        statusChange: CardStatus?,
        statusOnly: Bool,
        previouslyReviewable: Bool,
        isInitialCreate: Bool,
        reviewScheduleImpact: Bool
    ) throws {
        #if !os(watchOS)
        try self.assertCardMaintenanceAllowsSnapshotWrites(workspaceId: workspaceId)
        #endif
        try self.cancelGuestDemoCleanup(workspaceId: workspaceId, cardId: card.cardId)
        let payloadJson = try self.core.encodeJsonString(
            value: CardOutboxPayload(
                cardId: card.cardId,
                frontText: card.frontText,
                backText: card.backText,
                cardType: card.cardType,
                metadata: card.metadata,
                tags: card.tags,
                status: statusChange,
                statusOnly: statusOnly ? true : nil,
                previouslyReviewable: previouslyReviewable,
                dueAt: card.dueAt,
                createdAt: card.createdAt,
                reps: card.reps,
                lapses: card.lapses,
                fsrsCardState: card.fsrsCardState.rawValue,
                fsrsStepIndex: card.fsrsStepIndex,
                fsrsStability: card.fsrsStability,
                fsrsDifficulty: card.fsrsDifficulty,
                fsrsLastReviewedAt: card.fsrsLastReviewedAt,
                fsrsScheduledDays: card.fsrsScheduledDays,
                deletedAt: card.deletedAt
            )
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: operationId,
            entityType: "card",
            entityId: card.cardId,
            operationType: "upsert",
            payloadJson: payloadJson,
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: isInitialCreate,
            reviewScheduleImpact: reviewScheduleImpact
        )
    }

    #if !os(watchOS)
    func enqueueGuestDemoCleanup(
        workspaceId: String,
        installationId: String,
        card: Card,
        clientUpdatedAt: String
    ) throws -> Bool {
        let hasPendingOperation = try self.core.scalarInt(
            sql: """
            SELECT EXISTS(
                SELECT 1 FROM outbox WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ?
            )
            """,
            values: [.text(workspaceId), .text(card.cardId)]
        ) == 1
        guard !hasPendingOperation else {
            return false
        }

        try self.assertCardMaintenanceAllowsSnapshotWrites(workspaceId: workspaceId)
        let payload = GuestDemoCleanupSyncPayload(
            expectedLastOperationId: card.lastOperationId,
            expectedClientUpdatedAt: card.clientUpdatedAt
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: UUID().uuidString.lowercased(),
            entityType: SyncEntityType.card.rawValue,
            entityId: card.cardId,
            operationType: SyncAction.deleteGuestDemo.rawValue,
            payloadJson: self.core.encodeJsonString(value: payload),
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: false,
            reviewScheduleImpact: false
        )
        return true
    }
    #endif

    func enqueueDeckUpsertOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        deck: Deck
    ) throws {
        #if !os(watchOS)
        try self.assertCardMaintenanceAllowsSnapshotWrites(workspaceId: workspaceId)
        #endif
        let payloadJson = try self.core.encodeJsonString(
            value: DeckOutboxPayload(
                deckId: deck.deckId,
                name: deck.name,
                filterDefinition: deck.filterDefinition,
                createdAt: deck.createdAt,
                deletedAt: deck.deletedAt
            )
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: operationId,
            entityType: "deck",
            entityId: deck.deckId,
            operationType: "upsert",
            payloadJson: payloadJson,
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: false,
            reviewScheduleImpact: false
        )
    }

    func enqueueWorkspaceSchedulerSettingsUpsertOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        settings: WorkspaceSchedulerSettings
    ) throws {
        let payloadJson = try self.core.encodeJsonString(
            value: WorkspaceSchedulerSettingsOutboxPayload(
                algorithm: settings.algorithm,
                desiredRetention: settings.desiredRetention,
                learningStepsMinutes: settings.learningStepsMinutes,
                relearningStepsMinutes: settings.relearningStepsMinutes,
                maximumIntervalDays: settings.maximumIntervalDays,
                enableFuzz: settings.enableFuzz
            )
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: operationId,
            entityType: "workspace_scheduler_settings",
            entityId: workspaceId,
            operationType: "upsert",
            payloadJson: payloadJson,
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: false,
            reviewScheduleImpact: false
        )
    }

    // review_event outbox rows are structurally non-impacting: the row records
    // only the rating/timestamp pair for the review history stream. The card
    // schedule write that follows a review is enqueued separately on the matching
    // `card` upsert with reviewScheduleImpact: true (see LocalDatabase+Review.swift).
    // Pending-card-total deltas (loadPendingReviewScheduleCardTotalDelta) and the
    // post-acknowledge counters
    // (CloudSyncResult.acknowledgedReviewScheduleImpactingOperationCount,
    // cleanedUpReviewScheduleImpactingOperationCount) must never include
    // review_event rows. The v13→v14 backfill enforces this for legacy rows; new
    // rows enforce it via the literal `false` passed below.
    func enqueueReviewEventAppendOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        reviewEvent: ReviewEvent
    ) throws {
        let payloadJson = try self.core.encodeJsonString(
            value: ReviewEventOutboxPayload(
                reviewEventId: reviewEvent.reviewEventId,
                cardId: reviewEvent.cardId,
                installationId: installationId,
                clientEventId: reviewEvent.clientEventId,
                rating: reviewEvent.rating.rawValue,
                reviewedAtClient: reviewEvent.reviewedAtClient,
                reviewedTimeZone: reviewEvent.reviewedTimeZone
            )
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: operationId,
            entityType: "review_event",
            entityId: reviewEvent.reviewEventId,
            operationType: "append",
            payloadJson: payloadJson,
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: false,
            reviewScheduleImpact: false
        )
    }

    private func enqueueOutboxOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        entityType: String,
        entityId: String,
        operationType: String,
        payloadJson: String,
        clientUpdatedAt: String,
        isInitialCreate: Bool,
        reviewScheduleImpact: Bool
    ) throws {
        try self.core.execute(
            sql: """
            INSERT INTO outbox (
                operation_id,
                workspace_id,
                installation_id,
                entity_type,
                entity_id,
                operation_type,
                payload_json,
                client_updated_at,
                created_at,
                attempt_count,
                review_schedule_impact,
                is_initial_create,
                last_error
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)
            """,
            values: [
                .text(operationId),
                .text(workspaceId),
                .text(installationId),
                .text(entityType),
                .text(entityId),
                .text(operationType),
                .text(payloadJson),
                .text(clientUpdatedAt),
                .text(nowIsoTimestamp()),
                .integer(reviewScheduleImpact ? 1 : 0),
                .integer(isInitialCreate ? 1 : 0)
            ]
        )
    }

    private func decodeOutboxOperation(
        workspaceId: String,
        operationId: String,
        entityType: SyncEntityType,
        entityId: String,
        action: SyncAction,
        clientUpdatedAt: String,
        payloadJson: String
    ) throws -> SyncOperation {
        let payloadData = Data(payloadJson.utf8)

        switch entityType {
        case .card where action == .deleteGuestDemo:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .guestDemoCleanup(try self.core.decoder.decode(GuestDemoCleanupSyncPayload.self, from: payloadData))
            )
        case .card:
            let intent = try self.core.decoder.decode(CardOutboxIntent.self, from: payloadData)
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: intent.statusOnly == true,
                payload: .card(
                    try self.decodeCardPayload(
                        workspaceId: workspaceId,
                        cardId: entityId,
                        payloadData: payloadData
                    )
                )
            )
        case .deck:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .deck(try self.core.decoder.decode(DeckSyncPayload.self, from: payloadData))
            )
        case .mediaAsset:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .mediaAsset(try self.core.decoder.decode(MediaAssetSyncPayload.self, from: payloadData))
            )
        case .workspaceSchedulerSettings:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .workspaceSchedulerSettings(
                    try self.core.decoder.decode(WorkspaceSchedulerSettingsSyncPayload.self, from: payloadData)
                )
            )
        case .reviewEvent:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .reviewEvent(try self.core.decoder.decode(ReviewEventSyncPayload.self, from: payloadData))
            )
        }
    }

    private func decodeCardPayload(
        workspaceId: String,
        cardId: String,
        payloadData: Data
    ) throws -> CardSyncPayload {
        do {
            return try self.core.decoder.decode(CardSyncPayload.self, from: payloadData)
        } catch DecodingError.keyNotFound(let missingKey, _) where missingKey.stringValue == "createdAt" {
            let legacyPayload = try self.core.decoder.decode(LegacyCardOutboxPayload.self, from: payloadData)
            let createdAt = try self.loadCardCreatedAt(workspaceId: workspaceId, cardId: cardId)

            return CardSyncPayload(
                cardId: cardId,
                frontText: legacyPayload.frontText,
                backText: legacyPayload.backText,
                cardType: basicCardType,
                metadata: makeDefaultCardMetadata(createdAt: createdAt),
                tags: try tagsAppendingLegacyEffortTag(
                    tags: legacyPayload.tags,
                    effortLevel: legacyPayload.effortLevel
                ),
                status: nil,
                dueAt: legacyPayload.dueAt,
                createdAt: createdAt,
                reps: legacyPayload.reps,
                lapses: legacyPayload.lapses,
                fsrsCardState: legacyPayload.fsrsCardState,
                fsrsStepIndex: legacyPayload.fsrsStepIndex,
                fsrsStability: legacyPayload.fsrsStability,
                fsrsDifficulty: legacyPayload.fsrsDifficulty,
                fsrsLastReviewedAt: legacyPayload.fsrsLastReviewedAt,
                fsrsScheduledDays: legacyPayload.fsrsScheduledDays,
                deletedAt: legacyPayload.deletedAt
            )
        }
    }

    private func parsePendingReviewScheduleCardTotalChange(
        entry: PendingReviewScheduleCardTotalDeltaEntry,
        precedingChange: PendingReviewScheduleCardTotalChange?
    ) throws -> PendingReviewScheduleCardTotalChange {
        let payload = try self.core.decoder.decode(
            PendingCardOutboxPayload.self,
            from: Data(entry.payloadJson.utf8)
        )
        guard payload.cardId == entry.entityId else {
            throw LocalStoreError.database(
                "Pending card outbox entry \(entry.operationId) entityId \(entry.entityId) does not match payload cardId \(payload.cardId)"
            )
        }

        let previouslyReviewable = precedingChange?.previouslyReviewable
            ?? payload.previouslyReviewable
            ?? (!entry.isInitialCreate && !entry.locallySuspended)
        let statusReviewability = payload.status.map { $0 == .active }
            ?? precedingChange?.finallyReviewable
            ?? (entry.isInitialCreate || previouslyReviewable)
        return PendingReviewScheduleCardTotalChange(
            previouslyReviewable: previouslyReviewable,
            finallyReviewable: payload.deletedAt == nil && statusReviewability
        )
    }

    private func loadCardCreatedAt(workspaceId: String, cardId: String) throws -> String {
        do {
            return try self.core.scalarText(
                sql: """
                SELECT created_at
                FROM cards
                WHERE workspace_id = ? AND card_id = ?
                LIMIT 1
                """,
                values: [
                    .text(workspaceId),
                    .text(cardId)
                ]
            )
        } catch {
            throw LocalStoreError.database(
                "Stored card outbox payload is missing createdAt and card \(cardId) in workspace \(workspaceId) could not be loaded"
            )
        }
    }
}
