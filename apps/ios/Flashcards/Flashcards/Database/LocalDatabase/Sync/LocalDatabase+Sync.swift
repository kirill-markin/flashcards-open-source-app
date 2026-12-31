import CryptoKit
import Foundation
import os

struct CloudServerDisconnectSnapshot: Equatable, Sendable {
    struct Checkpoint: Equatable, Sendable {
        let hotChangeId: Int64
        let reviewSequenceId: Int64
    }

    let settings: CloudSettings
    let checkpoints: [String: Checkpoint]
    let connectionChanges: Int
    let dataVersion: Int
}

private let switchingCloudServers = OSAllocatedUnfairLock(initialState: Set<URL>())

extension DatabaseCore {
    func requireStableCloudServer() throws {
        let url = databaseURL.standardizedFileURL
        if switchingCloudServers.withLock({ $0.contains(url) }) {
            throw LocalStoreError.validation("Cloud server change in progress. Retry after switching servers.")
        }
    }
}

private let latestDeferralOwnerRequests = OSAllocatedUnfairLock(initialState: [String: ContinuousClock.Instant]())
private let referencedMediaAssetCacheValidationChunkSizeBytes: Int = 1_048_576

private struct ReferencedMediaAssetCacheFileValidation: Hashable {
    let sizeBytes: Int64
    let sha256: String
}

struct HotBootstrapPushSnapshot {
    let entries: [SyncBootstrapEntryEnvelope]
    let coveredOutboxEntries: [PersistedOutboxEntry]
    let schedulerReplay: [PersistedOutboxEntry]
}

let reviewDeferralRefreshTokenPrefix = "review_deferral:"

extension ReviewModeScope {
    // Mirrors sync/identity/replica.ts, including the installation-derived LWW tie-break.
    static func replicaId(workspaceId: String, actor: String) -> String {
        let seed = "\(workspaceId):\(actor)"
        var bytes = Array(SHA256.hash(data: Data(seed.utf8)).prefix(16))
        bytes[6] = (bytes[6] & 0x0f) | 0x50
        bytes[8] = (bytes[8] & 0x3f) | 0x80
        return UUID(uuid: (
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
        )).uuidString.lowercased()
    }

    var resetProgressReplicaId: String { Self.replicaId(workspaceId: workspaceId, actor: "workspace_reset:reset-progress") }
    var removeTagReplicaId: String { Self.replicaId(workspaceId: workspaceId, actor: "workspace_reset:remove-tag") }

    var clientReplicaId: String { Self.replicaId(workspaceId: workspaceId, actor: installationId) }

    var deferralBasisBindings: [SQLiteValue] {
        [
            .text(self.resetProgressReplicaId), .text(self.installationId),
            .text(self.installationId), .text(self.removeTagReplicaId)
        ]
    }
}

extension WorkspaceSchedulerSettings {
    func isUntouchedSeed(workspaceId: String) -> Bool {
        let defaults = defaultSchedulerSettingsConfig
        return lastOperationId == "bootstrap-workspace-\(workspaceId)"
            && lastModifiedByReplicaId == ReviewModeScope.replicaId(workspaceId: workspaceId, actor: "workspace_seed:workspace-seed")
            && algorithm == defaults.algorithm && desiredRetention == defaults.desiredRetention
            && learningStepsMinutes == defaults.learningStepsMinutes && relearningStepsMinutes == defaults.relearningStepsMinutes
            && maximumIntervalDays == defaults.maximumIntervalDays && enableFuzz == defaults.enableFuzz
    }
}

struct BootstrapSchedulerReplay {
    private let replicaId: String
    private(set) var seedClock: Int64?
    private var winner: WorkspaceSchedulerSettingsSyncPayload
    private var stamp: String
    private var replica: String
    private var operationId: String

    init(scope: ReviewModeScope, canonical: WorkspaceSchedulerSettings) throws {
        let millis = try studyTimestamp(canonical.clientUpdatedAt)
        seedClock = canonical.isUntouchedSeed(workspaceId: scope.workspaceId) ? millis : nil
        replicaId = scope.clientReplicaId
        winner = WorkspaceSchedulerSettingsSyncPayload(settings: canonical)
        stamp = canonical.clientUpdatedAt
        replica = canonical.lastModifiedByReplicaId
        operationId = canonical.lastOperationId
    }

    mutating func validate(_ entries: [PersistedOutboxEntry]) throws {
        for entry in entries {
            let op = entry.operation
            switch op.payload {
            case .workspaceSchedulerSettings(let settings):
                let millis = try studyTimestamp(op.clientUpdatedAt)
                if compareLwwTuple(
                    leftClientUpdatedAt: op.clientUpdatedAt, leftDeviceId: replicaId, leftOperationId: op.operationId,
                    rightClientUpdatedAt: stamp, rightDeviceId: replica, rightOperationId: operationId
                ) > 0 {
                    if seedClock != nil { seedClock = millis }
                    winner = settings
                    stamp = op.clientUpdatedAt
                    replica = replicaId
                    operationId = op.operationId
                }
            case .study(let write) where op.entityType == .studyAction && write.entry.payload.kind == .reviewRating:
                // A later settings change can already be canonical when the response was lost.
                // Only the server can distinguish exact replay from a new conflicting grade.
                guard write.dispatched != true else { continue }
                guard let settings = write.schedulerSettings else {
                    throw LocalStoreError.validation("Missing scheduler basis for grade \(op.operationId)")
                }
                guard WorkspaceSchedulerSettingsSyncPayload(settings: settings) == winner else {
                    throw LocalStoreError.validation(
                        "Offline grade \(op.operationId) in \(entry.workspaceId) conflicts with scheduler settings \(operationId) at \(stamp). Local changes remain queued."
                    )
                }
            default: break
            }
        }
    }
}

extension LocalDatabase {
    // A newly created local shell has a device timestamp, but no settings edit.
    func applyBootstrapSchedulerIfClean(workspaceId: String, canonical: WorkspaceSchedulerSettings) throws -> Bool {
        try core.requireReviewModeTransaction()
        guard try !hasPendingSchedulerSettings(workspaceId: workspaceId) else { return false }
        let local = try workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspaceId)
        try syncApplier.upsertRemoteWorkspaceSettings(
            workspaceId: workspaceId, settings: canonical, workspaceSettingsStore: workspaceSettingsStore
        )
        return WorkspaceSchedulerSettingsSyncPayload(settings: local) != WorkspaceSchedulerSettingsSyncPayload(settings: canonical)
    }

    func hasPendingSchedulerSettings(workspaceId: String) throws -> Bool {
        try core.scalarInt(
            sql: "SELECT EXISTS(SELECT 1 FROM outbox WHERE workspace_id = ? AND entity_type = 'workspace_scheduler_settings')",
            values: [.text(workspaceId)]
        ) == 1
    }

    func hasPendingStudyRating(workspaceId: String) throws -> Bool {
        try core.scalarInt(
            sql: """
            SELECT EXISTS (SELECT 1 FROM outbox WHERE workspace_id = ? AND entity_type = 'study_action'
                AND json_extract(payload_json, '$.entry.payload.kind') = 'review_rating')
            """, values: [.text(workspaceId)]
        ) == 1
    }

    func prepareSeededScheduler(scope: ReviewModeScope, remote: WorkspaceSchedulerSettings) throws -> WorkspaceSchedulerSettings? {
        try prepareSeededScheduler(localWorkspaceId: scope.workspaceId, scope: scope, remote: remote)
    }

    // Only the system-created default has no user intent. Give older offline edits the
    // smallest winning versions, once, in outbox order. Never move a tap or a possibly delivered edit.
    func prepareSeededScheduler(
        localWorkspaceId: String, scope: ReviewModeScope, remote: WorkspaceSchedulerSettings
    ) throws -> WorkspaceSchedulerSettings? {
        guard remote.isUntouchedSeed(workspaceId: scope.workspaceId) else { return nil }
        try core.requireReviewModeTransaction()
        var clock = try studyTimestamp(remote.clientUpdatedAt)
        // A transferred workspace can have an acknowledged configuration before
        // its first queued grade. Only that baseline belongs in the snapshot.
        let first = try core.query(
            sql: """
            SELECT entity_type, payload_json FROM outbox WHERE workspace_id = ?
            AND (entity_type = 'workspace_scheduler_settings' OR
                 (entity_type = 'study_action' AND json_extract(payload_json, '$.entry.payload.kind') = 'review_rating'))
            ORDER BY rowid LIMIT 1
            """, values: [.text(localWorkspaceId)]
        ) { (DatabaseCore.columnText(statement: $0, index: 0), DatabaseCore.columnText(statement: $0, index: 1)) }.first
        let baseline: WorkspaceSchedulerSettings?
        if let first {
            if first.0 == SyncEntityType.studyAction.rawValue {
                let write = try core.decoder.decode(PendingStudyWrite.self, from: Data(first.1.utf8))
                baseline = write.dispatched == true ? nil : write.schedulerSettings
            } else {
                baseline = nil
            }
        } else {
            baseline = try workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: localWorkspaceId)
        }
        var snapshot: WorkspaceSchedulerSettings?
        if let baseline, WorkspaceSchedulerSettingsSyncPayload(settings: baseline) != WorkspaceSchedulerSettingsSyncPayload(settings: remote) {
            clock += 1
            snapshot = WorkspaceSchedulerSettings(
                algorithm: baseline.algorithm, desiredRetention: baseline.desiredRetention,
                learningStepsMinutes: baseline.learningStepsMinutes, relearningStepsMinutes: baseline.relearningStepsMinutes,
                maximumIntervalDays: baseline.maximumIntervalDays, enableFuzz: baseline.enableFuzz,
                clientUpdatedAt: formatIsoTimestamp(date: Date(timeIntervalSince1970: Double(clock) / 1_000)),
                lastModifiedByReplicaId: scope.clientReplicaId, lastOperationId: baseline.lastOperationId, updatedAt: baseline.updatedAt
            )
        }
        let edits = try core.query(
            sql: """
            SELECT operation_id, client_updated_at
            FROM outbox WHERE workspace_id = ? AND entity_type = 'workspace_scheduler_settings' ORDER BY rowid
            """, values: [.text(localWorkspaceId)]
        ) { statement in
            (id: DatabaseCore.columnText(statement: statement, index: 0),
             stamp: DatabaseCore.columnText(statement: statement, index: 1))
        }
        _ = try outboxStore.orderSeededSchedulerEdits(workspaceId: localWorkspaceId, edits: edits, after: clock)
        return snapshot
    }
}

extension OutboxStore {
    func orderSeededSchedulerEdits(workspaceId: String, edits: [(id: String, stamp: String)], after floor: Int64) throws -> Bool {
        try core.requireReviewModeTransaction()
        var clock = floor
        var changed = false
        for edit in edits {
            let millis = try studyTimestamp(edit.stamp)
            if millis > clock {
                clock = millis
                continue
            }
            let stamp = formatIsoTimestamp(date: Date(timeIntervalSince1970: Double(clock + 1) / 1_000))
            guard try core.execute(
                sql: """
                UPDATE outbox SET client_updated_at = ? WHERE operation_id = ? AND workspace_id = ?
                  AND entity_type = 'workspace_scheduler_settings' AND \(Self.unprocessedDispatchHistory)
                """, values: [.text(stamp), .text(edit.id), .text(workspaceId)]
            ) == 1 else {
                throw StudySyncRecoveryError.unverifiedSchedulerDelivery(operationId: edit.id, workspaceId: workspaceId)
            }
            clock += 1
            changed = true
            try core.execute(
                sql: "UPDATE workspaces SET fsrs_client_updated_at = ? WHERE workspace_id = ? AND fsrs_last_operation_id = ?",
                values: [.text(stamp), .text(workspaceId), .text(edit.id)]
            )
        }
        return changed
    }
}

extension ReviewModeStore {
    static let matchingDeferralBasisSQL = """
        \(cardStoreReviewableSQL) AND d.deleted_at_millis IS NULL AND \(reviewDeferralMatchesCardSQL)
        """

    func hasMatchingDeferralBasis(cardId: String) throws -> Bool {
        try self.core.scalarInt(
            sql: """
            SELECT EXISTS (
                SELECT 1 FROM review_deferrals d CROSS JOIN cards
                WHERE d.workspace_id = ? AND d.owner_id = ? AND d.card_id = ?
                    AND \(Self.matchingDeferralBasisSQL)
            )
            """,
            values: self.scope.bindings + [.text(cardId)] + self.scope.deferralBasisBindings
        ) == 1
    }
}

extension LocalDatabase {
    func reviewModeSyncScope(session: CloudLinkedSession, installationId: String) throws -> ReviewModeScope? {
        try Task.checkCancellation()
        let settings = try self.workspaceSettingsStore.loadCloudSettings()
        guard settings.installationId == installationId else { throw CancellationError() }
        guard let userId = settings.linkedUserId, !userId.isEmpty else { return nil }
        guard settings.cloudState == (session.authorization.isGuest ? .guest : .linked),
              userId == session.userId, (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == session.workspaceId else {
            throw CancellationError()
        }
        let configuration = try loadCloudServiceConfiguration()
        guard configuration.mode == session.configurationMode,
              equivalentStoredCloudApiBaseUrls(configuration: configuration).contains(session.apiBaseUrl) else {
            throw CancellationError()
        }
        return try ReviewModeScope(workspaceId: session.workspaceId, cloudSettings: settings)
    }

    private func deferralOwnerKey(
        installationId: String, localUserId: String, apiBaseUrl: String, mode: CloudServiceConfigurationMode
    ) throws -> String {
        let hosts = equivalentStoredCloudApiBaseUrls(apiBaseUrl: apiBaseUrl, mode: mode)
        let identity = [installationId, localUserId, mode.rawValue] + hosts.sorted()
        let digest = SHA256.hash(data: try JSONEncoder().encode(identity))
        return "review-deferral-owner." + Data(digest).base64EncodedString()
    }

    func recordVerifiedDeferralOwner(
        identity: CloudAccountIdentity, localUserId: String, installationId: String, apiBaseUrl: String,
        requestedAt: ContinuousClock.Instant
    ) throws {
        guard let canonical = identity.canonicalAccountId, !canonical.isEmpty,
              let aliases = identity.linkedAccountIds, !aliases.contains(""),
              aliases.contains(canonical), aliases.contains(identity.originalUserId), aliases.contains(localUserId) else {
            return
        }
        let configuration = try loadCloudServiceConfiguration()
        guard equivalentStoredCloudApiBaseUrls(configuration: configuration).contains(apiBaseUrl) else { return }
        let key = try self.deferralOwnerKey(
            installationId: installationId, localUserId: localUserId, apiBaseUrl: apiBaseUrl, mode: configuration.mode
        )
        let members = Set(aliases)
        let signature = Data(SHA256.hash(data: try JSONEncoder().encode([canonical] + members.sorted())))
        // Both /me callers can finish out of order, even across sync service instances.
        latestDeferralOwnerRequests.withLock { requests in
            if let latest = requests[key], requestedAt < latest { return }
            requests[key] = requestedAt
            let previous = UserDefaults.standard.data(forKey: key)
            guard members.count > 1 || previous != nil else { return }
            if signature != previous { UserDefaults.standard.set(signature, forKey: key) }
        }
    }

    // Consume a verified membership change at the next serialized hot sync. A /me
    // response during pagination must not let the old snapshot mark the new owner hydrated.
    func reconcileDeferralOwnerIfNeeded(session: CloudLinkedSession, installationId: String) throws {
        guard !session.authorization.isGuest,
              let scope = try self.reviewModeSyncScope(session: session, installationId: installationId) else { return }
        try self.workspaceSyncStateStore.beginDeferralSync(scope: scope)
        let key = try self.deferralOwnerKey(
            installationId: installationId, localUserId: session.userId,
            apiBaseUrl: session.apiBaseUrl, mode: session.configurationMode
        )
        let appliedKey = key + ".applied"
        guard let signature = UserDefaults.standard.data(forKey: key),
              signature != UserDefaults.standard.data(forKey: appliedKey) else { return }
        try self.withHotSyncTransaction(session: session, installationId: installationId, scope: scope) { _ in
            try self.workspaceSyncStateStore.invalidateDeferralSnapshotsForOwner(scope: scope)
            try self.core.execute(sql: "UPDATE study_state SET stack_generation = stack_generation + 1, cursor = 0, stack_json = '[]' WHERE owner_id = ?", values: [.text(scope.ownerId)])
        }
        UserDefaults.standard.set(signature, forKey: appliedKey)
    }

    func withHotSyncTransaction<Result>(
        session: CloudLinkedSession, installationId: String, scope: ReviewModeScope?,
        _ body: (ReviewModeStore?) throws -> Result
    ) throws -> Result {
        guard let scope else {
            // Legacy links without a verified user can sync ordinary content only.
            return try self.core.inTransaction {
                guard try self.reviewModeSyncScope(session: session, installationId: installationId) == nil else {
                    throw CancellationError()
                }
                return try body(nil)
            }
        }
        return try self.withReviewModeTransaction(scope: scope) { store in
            guard try self.reviewModeSyncScope(session: session, installationId: installationId) == scope else {
                throw CancellationError()
            }
            return try body(store)
        }
    }

    func markReviewDeferralsRefreshPending(workspaceId: String) throws {
        let previous = try self.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: workspaceId)
        if let previous, !previous.hasPrefix(reviewDeferralRefreshTokenPrefix) {
            // Rotate the pending token without narrowing an unfinished card refresh.
            try self.workspaceSyncStateStore.markRemoteCardRefreshPending(workspaceId: workspaceId, reviewScheduleImpact: false)
            return
        }
        try self.core.execute(
            sql: "UPDATE sync_state SET pending_remote_card_refresh_token = ? WHERE workspace_id = ?",
            values: [.text(reviewDeferralRefreshTokenPrefix + UUID().uuidString), .text(workspaceId)]
        )
    }

    /// Loads the next FIFO outbox page for one batched push request.
    func loadOutboxEntries(workspaceId: String, limit: Int) throws -> [PersistedOutboxEntry] {
        try self.outboxStore.loadOutboxEntries(workspaceId: workspaceId, limit: limit)
    }

    func deleteOutboxEntries(operationIds: [String]) throws {
        try self.outboxStore.deleteOutboxEntries(operationIds: operationIds)
    }

    func deleteAllOutboxEntries(workspaceId: String) throws {
        try self.outboxStore.deleteAllOutboxEntries(workspaceId: workspaceId)
    }

    func prepareCloudServerDisconnect() throws -> CloudServerDisconnectSnapshot {
        try core.inTransaction {
            let settings = try workspaceSettingsStore.loadCloudSettings()
            var checkpoints = [String: CloudServerDisconnectSnapshot.Checkpoint]()
            let linked = settings.cloudState == .linked || settings.cloudState == .guest
            if linked && settings.linkedUserId?.isEmpty != false {
                try requireNoUnownedStudyData()
            }
            for workspace in try workspaceSettingsStore.loadCachedWorkspaces() {
                let id = workspace.workspaceId
                try requireNoPendingStudy(workspaceId: id)
                try requireImportableStudyState(workspaceId: id)
                if linked, let operation = try core.scalarOptionalText(
                    sql: """
                    SELECT (SELECT operation_id FROM outbox WHERE workspace_id = ?
                        AND entity_type IN ('practice_answer', 'review_deferral') LIMIT 1)
                    """, values: [.text(id)]
                ) {
                    throw StudyTransferError.incompatibleHistory(workspaceId: id, reason: "Unresolved private review operation \(operation)")
                }
                // Hot sync can publish a graded card before the first history page arrives.
                if linked, settings.linkedUserId?.isEmpty == false,
                   try core.scalarInt(
                       sql: """
                       SELECT EXISTS(SELECT 1 FROM cards WHERE workspace_id = :workspace)
                           OR EXISTS(SELECT 1 FROM review_events WHERE workspace_id = :workspace)
                       """, values: [.text(id)]
                   ) == 1 {
                    let rows = try core.query(
                        sql: """
                        SELECT last_applied_hot_change_id, last_applied_review_sequence_id FROM sync_state
                        WHERE workspace_id = ? AND has_hydrated_hot_state = 1 AND has_hydrated_review_history = 1
                            AND pending_review_history_import = 0 AND needs_card_status_hydration = 0
                        """, values: [.text(id)]
                    ) { statement in
                        CloudServerDisconnectSnapshot.Checkpoint(
                            hotChangeId: DatabaseCore.columnInt64(statement: statement, index: 0),
                            reviewSequenceId: DatabaseCore.columnInt64(statement: statement, index: 1)
                        )
                    }
                    guard let checkpoint = rows.first else {
                        throw StudyTransferError.incompatibleHistory(workspaceId: id, reason: "Finish syncing cards and Review history before switching servers")
                    }
                    checkpoints[id] = checkpoint
                }
            }
            return CloudServerDisconnectSnapshot(
                settings: settings, checkpoints: checkpoints,
                connectionChanges: try core.scalarInt(sql: "SELECT total_changes()", values: []),
                dataVersion: try core.scalarInt(sql: "PRAGMA data_version", values: [])
            )
        }
    }

    private func requireNoUnownedStudyData() throws {
        guard try core.scalarInt(
            sql: """
            SELECT EXISTS (SELECT 1 FROM review_events)
                OR EXISTS (SELECT 1 FROM cards WHERE fsrs_card_state != 'new' OR reps != 0 OR lapses != 0
                    OR due_at IS NOT NULL OR fsrs_last_reviewed_at IS NOT NULL OR fsrs_step_index IS NOT NULL
                    OR fsrs_stability IS NOT NULL OR fsrs_difficulty IS NOT NULL OR fsrs_scheduled_days IS NOT NULL)
                OR EXISTS (SELECT 1 FROM practice_answers)
                OR EXISTS (SELECT 1 FROM review_deferrals)
                OR EXISTS (SELECT 1 FROM review_mode_sync_state)
                OR EXISTS (SELECT 1 FROM study_state)
                OR EXISTS (SELECT 1 FROM study_invalidations)
                OR EXISTS (SELECT 1 FROM study_cancellations)
                OR EXISTS (SELECT 1 FROM study_local_actions)
                OR EXISTS (SELECT 1 FROM study_rejections)
                OR EXISTS (SELECT 1 FROM study_repairs)
                OR EXISTS (SELECT 1 FROM outbox WHERE entity_type IN ('study_action','study_undo','practice_answer','review_deferral','review_event'))
            """, values: []
        ) == 0 else {
            throw LocalStoreError.validation("Sign in to the original account before switching servers. This device cannot verify the owner of its study data.")
        }
    }

    func disconnectCloudServerKeepingLocalWorkspace(
        workspaceId: String, verified: CloudServerDisconnectSnapshot,
        clearCredentials: () throws -> Void, publishServer: (CloudSettings) -> Void
    ) throws {
        let url = core.databaseURL.standardizedFileURL
        guard switchingCloudServers.withLock({ $0.insert(url).inserted }) else { throw CancellationError() }
        defer { switchingCloudServers.withLock { _ = $0.remove(url) } }
        let disconnected = try core.inTransaction {
            // BEGIN IMMEDIATE closes the gap after the network read. Check writes on
            // this connection and commits from other WAL connections independently.
            guard try core.scalarInt(sql: "SELECT total_changes()", values: []) == verified.connectionChanges,
                  try core.scalarInt(sql: "PRAGMA data_version", values: []) == verified.dataVersion,
                  try workspaceSettingsStore.loadCloudSettings() == verified.settings,
                  try workspaceSettingsStore.loadWorkspace().workspaceId == workspaceId else {
                throw LocalStoreError.validation("Local data changed during server verification. Finish syncing and try switching again.")
            }
            let settings = verified.settings
            try core.execute(sql: "DELETE FROM study_progress_membership", values: [])
            try core.execute(sql: "DELETE FROM study_progress_observations", values: [])
            for workspace in try workspaceSettingsStore.loadCachedWorkspaces() {
                let id = workspace.workspaceId
                if settings.linkedUserId?.isEmpty == false && (settings.cloudState == .linked || settings.cloudState == .guest) {
                    let scope = try ReviewModeScope(workspaceId: id, cloudSettings: settings)
                    // Retain rejected raw Review events and their exclusions together.
                    try bindSharedReviewHistory(workspaceId: id, ownerId: "local:\(settings.installationId)")
                    try outboxStore.deleteReviewModeOperations(scope: scope)
                    try ReviewModeStore(core: core, scope: scope).clearReviewModes()
                }
                try outboxStore.deleteContentOperations(workspaceId: id)
                try core.execute(sql: "DELETE FROM pending_card_tag_revisions WHERE workspace_id = ?", values: [.text(id)])
                #if !os(watchOS)
                if let pending = try cardMaintenanceRefreshStore.pendingCardMaintenanceRefresh(workspaceId: id) {
                    try cardMaintenanceRefreshStore.finishCardMaintenanceRefresh(workspaceId: id, token: pending.token)
                }
                #endif
                try workspaceSyncStateStore.resetCheckpointsForDisconnect(workspaceId: id)
            }
            try workspaceSettingsStore.updateCloudSettings(
                cloudState: .disconnected, linkedUserId: nil, linkedWorkspaceId: nil,
                activeWorkspaceId: workspaceId, linkedEmail: nil
            )
            let updated = try workspaceSettingsStore.loadCloudSettings()
            try clearCredentials()
            return updated
        }
        publishServer(disconnected)
    }

    func deleteStaleReviewEventOutboxEntries(workspaceId: String) throws -> DeletedOutboxEntriesSummary {
        try self.core.inTransaction {
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            return try self.outboxStore.deleteStaleReviewEventOutboxEntries(
                workspaceId: workspaceId,
                currentInstallationId: cloudSettings.installationId
            )
        }
    }

    func markOutboxEntriesFailed(operationIds: [String], message: String) throws {
        try self.outboxStore.markOutboxEntriesFailed(operationIds: operationIds, message: message)
    }

    func loadLastAppliedHotChangeId(workspaceId: String) throws -> Int64 {
        try self.workspaceSyncStateStore.loadLastAppliedHotChangeId(workspaceId: workspaceId)
    }

    func setLastAppliedHotChangeId(workspaceId: String, changeId: Int64) throws {
        try self.workspaceSyncStateStore.setLastAppliedHotChangeId(workspaceId: workspaceId, changeId: changeId)
    }

    func loadLastAppliedReviewSequenceId(workspaceId: String) throws -> Int64 {
        try self.workspaceSyncStateStore.loadLastAppliedReviewSequenceId(workspaceId: workspaceId)
    }

    func setLastAppliedReviewSequenceId(workspaceId: String, reviewSequenceId: Int64) throws {
        try self.workspaceSyncStateStore.setLastAppliedReviewSequenceId(
            workspaceId: workspaceId,
            reviewSequenceId: reviewSequenceId
        )
    }

    func hasHydratedHotState(workspaceId: String) throws -> Bool {
        try self.workspaceSyncStateStore.hasHydratedHotState(workspaceId: workspaceId)
    }

    func setHasHydratedHotState(workspaceId: String, hasHydratedHotState: Bool) throws {
        try self.workspaceSyncStateStore.setHasHydratedHotState(
            workspaceId: workspaceId,
            hasHydratedHotState: hasHydratedHotState
        )
    }

    func hasHydratedReviewHistory(workspaceId: String) throws -> Bool {
        try self.workspaceSyncStateStore.hasHydratedReviewHistory(workspaceId: workspaceId)
    }

    func setHasHydratedReviewHistory(workspaceId: String, hasHydratedReviewHistory: Bool) throws {
        try self.workspaceSyncStateStore.setHasHydratedReviewHistory(
            workspaceId: workspaceId,
            hasHydratedReviewHistory: hasHydratedReviewHistory
        )
    }

    func hasPendingReviewHistoryImport(workspaceId: String) throws -> Bool {
        try self.workspaceSyncStateStore.hasPendingReviewHistoryImport(workspaceId: workspaceId)
    }

    func setPendingReviewHistoryImport(workspaceId: String, pendingReviewHistoryImport: Bool) throws {
        try self.workspaceSyncStateStore.setPendingReviewHistoryImport(
            workspaceId: workspaceId,
            pendingReviewHistoryImport: pendingReviewHistoryImport
        )
    }

    func loadReviewEvents(workspaceId: String) throws -> [ReviewEvent] {
        try self.cardStore.loadReviewEvents(workspaceId: workspaceId)
    }

    func importableReviewEvents(workspaceId: String) throws -> [ReviewEvent] {
        try core.inReadTransaction {
            let studyIds = Set(try core.query(
                sql: "SELECT action_id FROM nonimportable_study_answers WHERE workspace_id = ?", values: [.text(workspaceId)]
            ) { DatabaseCore.columnText(statement: $0, index: 0) })
            return try loadReviewEvents(workspaceId: workspaceId).filter { !studyIds.contains($0.reviewEventId) }
        }
    }

    func studyExcludedActionIds(scope: ReviewModeScope) throws -> Set<String> {
        guard try reviewModeScope(workspaceId: scope.workspaceId) == scope else { throw CancellationError() }
        return Set(try core.query(
            sql: "SELECT action_id FROM study_exclusions WHERE workspace_id = ? AND owner_id = ?",
            values: scope.bindings
        ) { DatabaseCore.columnText(statement: $0, index: 0) })
    }

    func loadEffectiveReviewEvents(scope: ReviewModeScope) throws -> [ReviewEvent] {
        try core.inReadTransaction {
            let excluded = try studyExcludedActionIds(scope: scope)
            return try loadReviewEvents(workspaceId: scope.workspaceId).filter { !excluded.contains($0.reviewEventId) }
        }
    }

    func loadPendingReviewEventPayloads(
        workspaceId: String,
        installationId: String
    ) throws -> [ReviewEventSyncPayload] {
        let outboxEntries = try self.outboxStore.loadOutboxEntries(
            workspaceId: workspaceId,
            limit: Int.max
        )

        var pendingReviewEvents: [ReviewEventSyncPayload] = []
        let pendingStudyRatings = outboxEntries.contains { $0.operation.entityType == .studyAction }
        let scope = try pendingStudyRatings ? reviewModeScope(workspaceId: workspaceId) : nil
        let excluded = try scope.map { try studyExcludedActionIds(scope: $0) } ?? []
        for outboxEntry in outboxEntries {
            if case .study(let write) = outboxEntry.operation.payload, let scope,
               scope.installationId == installationId, write.ownerId == scope.ownerId,
               outboxEntry.operation.entityType == .studyAction, write.entry.payload.kind == .reviewRating,
               let rating = write.entry.payload.rating, !excluded.contains(write.entry.actionId) {
                pendingReviewEvents.append(ReviewEventSyncPayload(
                    reviewEventId: write.entry.actionId, cardId: write.entry.payload.cardId,
                    installationId: installationId, clientEventId: write.entry.actionId, rating: rating.rawValue,
                    reviewedAtClient: write.entry.occurredAt, reviewedTimeZone: write.entry.payload.timeZone
                ))
                continue
            }
            guard outboxEntry.operation.entityType == .reviewEvent else {
                continue
            }

            guard outboxEntry.operation.action == .append else {
                throw LocalStoreError.database(
                    "Pending review event outbox action is invalid: \(outboxEntry.operation.action.rawValue)"
                )
            }

            guard case .reviewEvent(let payload) = outboxEntry.operation.payload else {
                throw LocalStoreError.database("Pending review event outbox payload is invalid")
            }

            guard payload.installationId == installationId else {
                continue
            }

            pendingReviewEvents.append(payload)
        }

        return pendingReviewEvents
    }

    func hasPendingCardOperation(
        workspaceId: String,
        installationId: String
    ) throws -> Bool {
        try self.outboxStore.hasPendingCardOperation(
            workspaceId: workspaceId,
            installationId: installationId
        )
    }

    func hasPendingReviewScheduleImpactingCardOperation(
        workspaceId: String,
        installationId: String
    ) throws -> Bool {
        try self.outboxStore.hasPendingReviewScheduleImpactingCardOperation(
            workspaceId: workspaceId,
            installationId: installationId
        )
    }

    func loadPendingReviewScheduleCardTotalDelta(
        workspaceIds: [String],
        installationId: String
    ) throws -> Int {
        var totalDelta = 0
        for workspaceId in workspaceIds {
            totalDelta += try self.outboxStore.loadPendingReviewScheduleCardTotalDelta(
                workspaceId: workspaceId,
                installationId: installationId
            )
        }

        return totalDelta
    }

    func loadJournalMode() throws -> String {
        try self.core.scalarText(sql: "PRAGMA journal_mode;", values: [])
    }

    func loadHotBootstrapPushSnapshot(
        workspaceId: String, installationId: String, deferringUserAdditions: Bool
    ) throws -> HotBootstrapPushSnapshot {
        let pendingUserAdditions = try self.outboxStore.pendingUserAdditions(
            workspaceId: workspaceId, installationId: installationId, operationIds: nil
        )
        let pendingUserAdditionIds = Set(pendingUserAdditions.map(\.cardId))
        let outbox = try loadOutboxEntries(workspaceId: workspaceId, limit: Int.max)
        let owner = try outbox.contains { $0.operation.entityType.isStudy } ? reviewModeScope(workspaceId: workspaceId) : nil
        var basis = [String: StudySchedule]()
        var versions = [String: StudyCardVersion]()
        var hasGrades = false
        var replay = Set<String>()
        for item in outbox {
            let op = item.operation
            if op.entityType == .card && versions[op.entityId] != nil {
                replay.insert(op.operationId)
            }
            guard case .study(let write) = op.payload else { continue }
            guard let owner, write.ownerId == owner.ownerId, owner.installationId == installationId else {
                throw LocalStoreError.validation("Study owner changed before bootstrap of workspace \(workspaceId)")
            }
            let p = write.entry.payload
            if versions[p.cardId] == nil { versions[p.cardId] = write.cardVersion }
            if op.entityType == .studyAction, p.kind == .reviewRating { hasGrades = true }
            if basis[p.cardId] == nil {
                basis[p.cardId] = item.operation.entityType == .studyUndo ? p.afterSchedule : p.beforeSchedule
            }
        }
        let tagRevisions = try core.query(
            sql: "SELECT card_id, revision FROM pending_card_tag_revisions WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        ) { (DatabaseCore.columnText(statement: $0, index: 0), DatabaseCore.columnInt64(statement: $0, index: 1)) }
        let authored = Dictionary(uniqueKeysWithValues: tagRevisions)
        let localCards = try cardStore.loadCardsIncludingDeleted(workspaceId: workspaceId).map { card in
            let version = versions[card.cardId]
            let authoredRevision = authored[card.cardId]
            guard version != nil || authoredRevision != nil else { return card }
            let revision = authoredRevision ?? card.metadata.maintenanceRevision
            let schedule = try basis[card.cardId] ?? StudySchedule(card: card)
            return Card(
                cardId: card.cardId, workspaceId: workspaceId, frontText: card.frontText, backText: card.backText,
                cardType: card.cardType, metadata: card.metadata.withMaintenanceRevision(revision == 0 ? nil : revision),
                tags: card.tags, status: version == nil ? card.status : .active,
                dueAt: schedule.dueAt, createdAt: card.createdAt, reps: schedule.reps, lapses: schedule.lapses,
                fsrsCardState: schedule.fsrsCardState, fsrsStepIndex: schedule.fsrsStepIndex,
                fsrsStability: schedule.fsrsStability, fsrsDifficulty: schedule.fsrsDifficulty,
                fsrsLastReviewedAt: schedule.fsrsLastReviewedAt, fsrsScheduledDays: schedule.fsrsScheduledDays,
                clientUpdatedAt: version?.clientUpdatedAt ?? card.clientUpdatedAt,
                lastModifiedByReplicaId: card.lastModifiedByReplicaId, lastOperationId: version?.lastOperationId ?? card.lastOperationId,
                updatedAt: version?.updatedAt ?? card.updatedAt, deletedAt: version == nil ? card.deletedAt : nil
            )
        }
        // Start with the rare discards instead of scanning the workspace's entire Review history.
        let discardedParents = Set(try core.query(
            sql: """
            SELECT r.card_id FROM discarded_guest_demo_reviews
            CROSS JOIN review_events r USING (review_event_id) WHERE r.workspace_id = ?
            """, values: [.text(workspaceId)]
        ) { DatabaseCore.columnText(statement: $0, index: 0) })
        let userAddedCardIds = Set(localCards.filter { card in
            pendingUserAdditionIds.contains(card.cardId)
                && card.metadata.creationKind == .userAdded
                && card.metadata.onboardingDemo == nil
        }.map(\.cardId))
        // Inserting a tombstone first would consume the insert that proves the live creation.
        var replayedCardIds = deferringUserAdditions ? pendingUserAdditionIds : Set(localCards.filter { card in
            userAddedCardIds.contains(card.cardId) && card.deletedAt != nil
        }.map(\.cardId))
        // Replay creates before grades, edits and deletes, using the original creation payload.
        let creates = try core.query(
            sql: "SELECT entity_id FROM outbox WHERE workspace_id = ? AND entity_type = 'card' AND is_initial_create = 1",
            values: [.text(workspaceId)]
        ) { DatabaseCore.columnText(statement: $0, index: 0) }
        replayedCardIds.formUnion(Set(versions.keys).intersection(creates))
        let cards = localCards.filter { card in
            !replayedCardIds.contains(card.cardId) && (card.deletedAt == nil || !discardedParents.contains(card.cardId))
        }.map { card in
            SyncBootstrapEntryEnvelope(
                entry: SyncBootstrapEntry(entityType: .card, entityId: card.cardId, action: .upsert, payload: .card(card)),
                pendingUserAddition: userAddedCardIds.contains(card.cardId)
            )
        }
        let decks = try self.deckStore.loadDecksIncludingDeleted(workspaceId: workspaceId).map { deck in
            SyncBootstrapEntryEnvelope(
                entry: SyncBootstrapEntry(entityType: .deck, entityId: deck.deckId, action: .upsert, payload: .deck(deck)),
                pendingUserAddition: false
            )
        }
        let coveredOutboxEntries = outbox.filter { entry in
            if replay.contains(entry.operationId) { return false }
            switch entry.operation.payload {
            case .reviewDeferral, .practiceAnswer, .study, .guestDemoCleanup, .workspaceSchedulerSettings:
                return false
            case .card:
                return !replayedCardIds.contains(entry.operation.entityId)
            case .reviewEvent(let payload):
                // Ordinary review pushes must remain available if historical import is deferred.
                return !deferringUserAdditions && !replayedCardIds.contains(payload.cardId)
            default:
                return true
            }
        }

        // Media assets are registered remotely only through the upload API.
        return HotBootstrapPushSnapshot(
            entries: cards + decks,
            coveredOutboxEntries: coveredOutboxEntries,
            schedulerReplay: hasGrades ? outbox.filter {
                $0.operation.entityType == .workspaceSchedulerSettings || $0.operation.entityType == .studyAction
            } : []
        )
    }

    @discardableResult
    func prepareReferencedMediaAssetUploadsForHotBootstrap(workspaceId: String) throws -> [MediaTransferQueueEntry] {
        let studyCards = Set(try core.query(
            sql: """
            SELECT json_extract(payload_json, '$.entry.payload.cardId') FROM outbox
            WHERE workspace_id = ? AND entity_type IN ('study_action', 'study_undo')
            """, values: [.text(workspaceId)]
        ) { DatabaseCore.columnText(statement: $0, index: 0) })
        let activeCards = try self.cardStore.loadCardsIncludingDeleted(workspaceId: workspaceId).filter { card in
            card.deletedAt == nil || studyCards.contains(card.cardId)
        }
        let referencedMediaAssetIds = managedMediaAssetIdsReferencedByCards(cards: activeCards)
        guard referencedMediaAssetIds.isEmpty == false else {
            return []
        }

        let createdAt = nowIsoTimestamp()
        return try self.core.inTransaction {
            var transferEntries: [MediaTransferQueueEntry] = []
            for mediaAssetId in referencedMediaAssetIds.sorted() {
                if let transferEntry = try self.prepareReferencedMediaAssetUploadForHotBootstrap(
                    workspaceId: workspaceId,
                    mediaAssetId: mediaAssetId,
                    createdAt: createdAt
                ) {
                    transferEntries.append(transferEntry)
                }
            }

            return transferEntries
        }
    }

    func loadOptionalMediaAssetIncludingDeleted(workspaceId: String, mediaAssetId: String) throws -> MediaAsset? {
        try self.mediaAssetStore.loadOptionalMediaAssetIncludingDeleted(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId
        )
    }

    /// Applies one bootstrap entry from the hot current-state lane.
    func applySyncBootstrapEntry(workspaceId: String, entry: SyncBootstrapEntry) throws -> SyncApplyResult {
        try self.core.inTransaction {
            let result = try self.syncApplier.applySyncBootstrapEntry(workspaceId: workspaceId, entry: entry, reviewStore: nil)
            if entry.entityType == .card && result.didApply {
                try self.workspaceSyncStateStore.markRemoteCardRefreshPending(
                    workspaceId: workspaceId,
                    reviewScheduleImpact: result.reviewScheduleImpact
                )
            }
            return result
        }
    }

    /// Applies one immutable review-history event from background pull/import.
    ///
    /// Review history is no longer part of hot change replay. Keep this path
    /// aligned with:
    /// - `apps/ios/Flashcards/Flashcards/Cloud/Sync/CloudSyncService.swift`
    /// - `apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/cloud/sync/SyncLocalStore.kt`
    /// - the iOS sync tests that cover review-history application semantics
    func applyReviewHistoryEvent(workspaceId: String, reviewEvent: ReviewEvent) throws -> Bool {
        try self.core.inTransaction {
            try self.syncApplier.applyReviewHistoryEvent(workspaceId: workspaceId, reviewEvent: reviewEvent)
        }
    }

    /// Applies one hot current-state change from `/sync/pull`.
    ///
    /// If you add another hot entity type here, update the pull contract in
    /// `apps/backend/src/sync/contracts/types.ts`,
    /// `apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/cloud/sync/SyncLocalStore.kt`,
    /// and the iOS sync tests that assert hot-state application semantics.
    func applySyncChange(workspaceId: String, change: SyncChange) throws -> SyncApplyResult {
        try self.core.inTransaction {
            let result = try self.syncApplier.applySyncChange(workspaceId: workspaceId, change: change, reviewStore: nil)
            if change.entityType == .card && result.didApply {
                try self.workspaceSyncStateStore.markRemoteCardRefreshPending(
                    workspaceId: workspaceId,
                    reviewScheduleImpact: result.reviewScheduleImpact
                )
            }
            return result
        }
    }

    func prepareReferencedMediaAssetUploadForSavedCard(
        workspaceId: String,
        mediaAssetId: String,
        createdAt: String
    ) throws -> MediaTransferQueueEntry? {
        try self.prepareReferencedMediaAssetUpload(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId,
            createdAt: createdAt,
            context: .savedCard,
            existingTransferPolicy: .anyUpload
        )
    }

    private func prepareReferencedMediaAssetUploadForHotBootstrap(
        workspaceId: String,
        mediaAssetId: String,
        createdAt: String
    ) throws -> MediaTransferQueueEntry? {
        try self.prepareReferencedMediaAssetUpload(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId,
            createdAt: createdAt,
            context: .hotBootstrap,
            existingTransferPolicy: .pendingOnly
        )
    }

    private func prepareReferencedMediaAssetUpload(
        workspaceId: String,
        mediaAssetId: String,
        createdAt: String,
        context: ReferencedMediaAssetUploadContext,
        existingTransferPolicy: ReferencedMediaAssetUploadExistingTransferPolicy
    ) throws -> MediaTransferQueueEntry? {
        guard let mediaAsset = try self.mediaAssetStore.loadOptionalMediaAssetIncludingDeleted(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId
        ) else {
            throw LocalStoreError.validation(
                "\(context.actionDescription) because a card references a missing media asset: workspaceId=\(workspaceId) mediaAssetId=\(mediaAssetId)"
            )
        }
        guard mediaAsset.deletedAt == nil else {
            throw LocalStoreError.validation(
                "\(context.actionDescription) because a card references a deleted media asset: workspaceId=\(workspaceId) mediaAssetId=\(mediaAssetId)"
            )
        }

        let normalizedSha256 = try normalizedMediaSha256(sha256: mediaAsset.sha256)
        guard let cacheEntry = try self.mediaTransferStore.loadOptionalBlobCacheEntry(sha256: normalizedSha256) else {
            throw LocalStoreError.validation(
                "\(context.actionDescription) because referenced media is not cached for upload: workspaceId=\(workspaceId) mediaAssetId=\(mediaAssetId) sha256=\(normalizedSha256)"
            )
        }
        try validateReferencedMediaAssetCache(
            databaseURL: self.databaseURL,
            mediaAsset: mediaAsset,
            cacheEntry: cacheEntry,
            context: context
        )

        guard try self.hasExistingReferencedMediaAssetUploadTransfer(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId,
            sha256: normalizedSha256,
            mimeType: mediaAsset.mimeType,
            sizeBytes: mediaAsset.sizeBytes,
            existingTransferPolicy: existingTransferPolicy
        ) == false else {
            return nil
        }

        return try self.mediaTransferStore.enqueueTransfer(
            request: MediaTransferEnqueueRequest(
                transferId: UUID().uuidString.lowercased(),
                workspaceId: workspaceId,
                mediaAssetId: mediaAssetId,
                kind: .upload,
                sha256: normalizedSha256,
                mimeType: mediaAsset.mimeType,
                sizeBytes: mediaAsset.sizeBytes,
                createdAt: createdAt
            )
        )
    }

    private func hasExistingReferencedMediaAssetUploadTransfer(
        workspaceId: String,
        mediaAssetId: String,
        sha256: String,
        mimeType: String,
        sizeBytes: Int64,
        existingTransferPolicy: ReferencedMediaAssetUploadExistingTransferPolicy
    ) throws -> Bool {
        switch existingTransferPolicy {
        case .pendingOnly:
            return try self.mediaTransferStore.hasPendingUploadTransferMatchingAsset(
                workspaceId: workspaceId,
                mediaAssetId: mediaAssetId,
                sha256: sha256,
                mimeType: mimeType,
                sizeBytes: sizeBytes
            )
        case .anyUpload:
            return try self.mediaTransferStore.hasUploadTransferMatchingAsset(
                workspaceId: workspaceId,
                mediaAssetId: mediaAssetId,
                sha256: sha256,
                mimeType: mimeType,
                sizeBytes: sizeBytes
            )
        }
    }
}

private enum ReferencedMediaAssetUploadContext {
    case hotBootstrap
    case savedCard

    var actionDescription: String {
        switch self {
        case .hotBootstrap:
            return "Cannot bootstrap workspace"
        case .savedCard:
            return "Cannot save card"
        }
    }
}

private enum ReferencedMediaAssetUploadExistingTransferPolicy {
    case pendingOnly
    case anyUpload
}

private func managedMediaAssetIdsReferencedByCards(cards: [Card]) -> Set<String> {
    cards.reduce(into: Set<String>()) { result, card in
        result.formUnion(managedMediaAssetIdsReferencedInMarkdown(text: card.frontText))
        result.formUnion(managedMediaAssetIdsReferencedInMarkdown(text: card.backText))
    }
}

private func validateReferencedMediaAssetCache(
    databaseURL: URL,
    mediaAsset: MediaAsset,
    cacheEntry: MediaBlobCacheEntry,
    context: ReferencedMediaAssetUploadContext
) throws {
    let normalizedSha256 = try normalizedMediaSha256(sha256: mediaAsset.sha256)
    let expectedRelativePath = try mediaBlobCacheRelativePath(sha256: normalizedSha256)
    guard mediaAsset.sizeBytes > 0 else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media asset size must be positive: mediaAssetId=\(mediaAsset.mediaAssetId) sizeBytes=\(mediaAsset.sizeBytes)"
        )
    }
    guard cacheEntry.sha256 == normalizedSha256,
          cacheEntry.localRelativePath == expectedRelativePath,
          cacheEntry.mimeType.lowercased() == mediaAsset.mimeType.lowercased(),
          cacheEntry.sizeBytes == mediaAsset.sizeBytes else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache metadata does not match the media asset: mediaAssetId=\(mediaAsset.mediaAssetId)"
        )
    }

    let cacheURL = databaseURL
        .deletingLastPathComponent()
        .appendingPathComponent(cacheEntry.localRelativePath, isDirectory: false)
    guard FileManager.default.fileExists(atPath: cacheURL.path) else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache file is missing: mediaAssetId=\(mediaAsset.mediaAssetId) path=\(cacheEntry.localRelativePath)"
        )
    }

    let fileValidation = try streamReferencedMediaAssetCacheFileValidation(
        fileURL: cacheURL,
        mediaAssetId: mediaAsset.mediaAssetId,
        context: context
    )
    guard fileValidation.sizeBytes == mediaAsset.sizeBytes else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache file size does not match the media asset: mediaAssetId=\(mediaAsset.mediaAssetId) expected=\(mediaAsset.sizeBytes) actual=\(fileValidation.sizeBytes)"
        )
    }
    guard fileValidation.sha256 == normalizedSha256 else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache file SHA-256 does not match the media asset: mediaAssetId=\(mediaAsset.mediaAssetId) expected=\(normalizedSha256) actual=\(fileValidation.sha256)"
        )
    }
}

private func streamReferencedMediaAssetCacheFileValidation(
    fileURL: URL,
    mediaAssetId: String,
    context: ReferencedMediaAssetUploadContext
) throws -> ReferencedMediaAssetCacheFileValidation {
    do {
        let fileHandle = try FileHandle(forReadingFrom: fileURL)
        return try scanReferencedMediaAssetCacheFile(
            fileHandle: fileHandle,
            mediaAssetId: mediaAssetId
        )
    } catch let error as LocalStoreError {
        throw error
    } catch {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache file is unreadable: mediaAssetId=\(mediaAssetId) path=\(fileURL.path) error=\(Flashcards.errorMessage(error: error))"
        )
    }
}

private func scanReferencedMediaAssetCacheFile(
    fileHandle: FileHandle,
    mediaAssetId: String
) throws -> ReferencedMediaAssetCacheFileValidation {
    do {
        var sizeBytes: Int64 = 0
        var hasher = SHA256()
        while true {
            guard let chunk = try fileHandle.read(upToCount: referencedMediaAssetCacheValidationChunkSizeBytes),
                  chunk.isEmpty == false else {
                break
            }

            hasher.update(data: chunk)
            sizeBytes += Int64(chunk.count)
        }

        try closeReferencedMediaAssetCacheFileHandle(fileHandle: fileHandle, mediaAssetId: mediaAssetId)
        return ReferencedMediaAssetCacheFileValidation(
            sizeBytes: sizeBytes,
            sha256: referencedMediaAssetHexSHA256(digest: hasher.finalize())
        )
    } catch {
        try closeReferencedMediaAssetCacheFileHandleAfterFailure(
            fileHandle: fileHandle,
            mediaAssetId: mediaAssetId,
            failure: error
        )
    }
}

private func closeReferencedMediaAssetCacheFileHandle(
    fileHandle: FileHandle,
    mediaAssetId: String
) throws {
    do {
        try fileHandle.close()
    } catch {
        throw LocalStoreError.validation(
            "Cannot bootstrap workspace because referenced media cache file close failed: mediaAssetId=\(mediaAssetId) error=\(Flashcards.errorMessage(error: error))"
        )
    }
}

private func closeReferencedMediaAssetCacheFileHandleAfterFailure(
    fileHandle: FileHandle,
    mediaAssetId: String,
    failure: Error
) throws -> Never {
    do {
        try fileHandle.close()
    } catch {
        throw LocalStoreError.validation(
            "Cannot bootstrap workspace because referenced media cache file validation and close failed: mediaAssetId=\(mediaAssetId) validationError=\(Flashcards.errorMessage(error: failure)); closeError=\(Flashcards.errorMessage(error: error))"
        )
    }

    throw failure
}

private func referencedMediaAssetHexSHA256(digest: SHA256.Digest) -> String {
    digest.map { byte in
        String(format: "%02x", byte)
    }.joined()
}
