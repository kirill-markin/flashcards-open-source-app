import Foundation

private struct SyncStateRow {
    let lastAppliedHotChangeId: Int64
    let lastAppliedReviewSequenceId: Int64
    let hasHydratedHotState: Bool
    let needsCardStatusHydration: Bool
    let hasHydratedReviewHistory: Bool
    let pendingReviewHistoryImport: Bool
}

struct ReviewModeSyncState: Equatable, Sendable {
    let lastAppliedPracticeSequenceId: Int64
    let hasHydratedPracticeHistory: Bool
    // An empty snapshot can finish at change zero. Only nil still needs a snapshot.
    let reviewDeferralsSnapshotChangeId: Int64?
}

struct WorkspaceSyncStateStore {
    let core: DatabaseCore

    func loadReviewModeSyncState(scope: ReviewModeScope) throws -> ReviewModeSyncState {
        let rows = try self.core.query(
            sql: """
            SELECT last_applied_practice_sequence_id, has_hydrated_practice_history, review_deferrals_snapshot_change_id
            FROM review_mode_sync_state WHERE workspace_id = ? AND owner_id = ?
            """,
            values: scope.bindings
        ) { statement in
            ReviewModeSyncState(
                lastAppliedPracticeSequenceId: DatabaseCore.columnInt64(statement: statement, index: 0),
                hasHydratedPracticeHistory: DatabaseCore.columnInt64(statement: statement, index: 1) == 1,
                reviewDeferralsSnapshotChangeId: DatabaseCore.columnOptionalInt64(statement: statement, index: 2)
            )
        }
        return rows.first ?? ReviewModeSyncState(
            lastAppliedPracticeSequenceId: 0, hasHydratedPracticeHistory: false, reviewDeferralsSnapshotChangeId: nil
        )
    }

    func setPracticeHistoryCheckpoint(scope: ReviewModeScope, sequenceId: Int64, hasHydrated: Bool) throws {
        try self.core.requireReviewModeTransaction()
        let updatedRows = try self.core.execute(
            sql: """
            INSERT INTO review_mode_sync_state
                (workspace_id, owner_id, last_applied_practice_sequence_id, has_hydrated_practice_history)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(workspace_id, owner_id) DO UPDATE SET
                last_applied_practice_sequence_id = excluded.last_applied_practice_sequence_id,
                has_hydrated_practice_history = excluded.has_hydrated_practice_history
            WHERE excluded.last_applied_practice_sequence_id >= review_mode_sync_state.last_applied_practice_sequence_id
            """,
            values: scope.bindings + [.integer(sequenceId), .integer(hasHydrated ? 1 : 0)]
        )
        guard updatedRows == 1 else {
            throw LocalStoreError.validation("Practice history cannot move back to sequence \(sequenceId) in workspace \(scope.workspaceId)")
        }
    }

    func setReviewDeferralsSnapshotChangeId(scope: ReviewModeScope, changeId: Int64?) throws {
        try self.core.requireReviewModeTransaction()
        try self.core.execute(
            sql: """
            INSERT INTO review_mode_sync_state (workspace_id, owner_id, review_deferrals_snapshot_change_id)
            VALUES (?, ?, ?)
            ON CONFLICT(workspace_id, owner_id) DO UPDATE SET
                review_deferrals_snapshot_change_id = excluded.review_deferrals_snapshot_change_id
            """,
            values: scope.bindings + [changeId.map(SQLiteValue.integer) ?? .null]
        )
    }

    func ensureSyncStateExists(workspaceId: String) throws {
        let syncStateCount = try self.core.scalarInt(
            sql: "SELECT COUNT(*) FROM sync_state WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
        if syncStateCount > 0 {
            return
        }

        try self.insertSyncState(workspaceId: workspaceId)
    }

    func resetSyncState(workspaceId: String) throws {
        _ = try self.core.execute(
            sql: "DELETE FROM sync_state WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
        try self.ensureSyncStateExists(workspaceId: workspaceId)
    }

    func resetCheckpointsForDisconnect(workspaceId: String) throws {
        let updatedRows = try self.core.execute(
            sql: """
            UPDATE sync_state
            SET
                last_applied_hot_change_id = 0,
                last_applied_review_sequence_id = 0,
                has_hydrated_hot_state = 0,
                has_hydrated_review_history = 0,
                pending_review_history_import = 0,
                updated_at = ?
            WHERE workspace_id = ?
            """,
            values: [
                .text(nowIsoTimestamp()),
                .text(workspaceId)
            ]
        )

        if updatedRows == 0 {
            try self.insertSyncState(workspaceId: workspaceId)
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
            sql: "UPDATE sync_state SET needs_card_status_hydration = 1 WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
    }

    func finishCardStatusHydration(workspaceId: String) throws {
        try self.updateSyncState(
            sql: "UPDATE sync_state SET needs_card_status_hydration = 0, updated_at = ? WHERE workspace_id = ?",
            values: [.text(nowIsoTimestamp()), .text(workspaceId)]
        )
    }

    func recordReviewScheduleChange(workspaceId: String) throws {
        try self.updateSyncState(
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

    func loadSyncStateForDiagnostics(
        workspaceId: String
    ) throws -> (hotCursor: Int64, reviewCursor: Int64, hotStateHydrated: Bool)? {
        try self.loadPersistedSyncState(workspaceId: workspaceId).map { state in
            (state.lastAppliedHotChangeId, state.lastAppliedReviewSequenceId, state.hasHydratedHotState)
        }
    }

    private func loadSyncState(workspaceId: String) throws -> SyncStateRow {
        let workspaceCount = try self.core.scalarInt(
            sql: "SELECT COUNT(*) FROM workspaces WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
        if workspaceCount > 0 {
            try self.ensureSyncStateExists(workspaceId: workspaceId)
        }

        guard let syncState = try self.loadPersistedSyncState(workspaceId: workspaceId) else {
            throw LocalStoreError.database("Sync state row is missing")
        }

        return syncState
    }

    private func loadPersistedSyncState(workspaceId: String) throws -> SyncStateRow? {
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

        return values.first
    }

    private func insertSyncState(workspaceId: String) throws {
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

    private func updateSyncState(sql: String, values: [SQLiteValue]) throws {
        let updatedRows = try self.core.execute(
            sql: sql,
            values: values
        )

        if updatedRows == 0 {
            throw LocalStoreError.database("Sync state row is missing")
        }
    }
}
