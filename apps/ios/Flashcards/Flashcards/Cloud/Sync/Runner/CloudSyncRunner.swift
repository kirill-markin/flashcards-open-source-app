import Foundation

enum GuestFirstCardAdditionAdoptionError: LocalizedError, Hashable, Sendable {
    case clockSkew
    case requestFailed(String)

    var errorDescription: String? {
        switch self {
        case .clockSkew:
            return "The first card addition guide reset is ahead of the server clock. Check the device time and try again."
        case .requestFailed(let message):
            return message
        }
    }
}

/*
 Keep the iOS sync runner flow aligned with:
 - apps/backend/src/sync/replication/bootstrap.ts
 - apps/backend/src/sync/replication/hotPull.ts
 - apps/backend/src/sync/replication/push.ts
 - apps/backend/src/sync/replication/reviewHistory.ts
 - apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/repository/cloudsync/sync/CloudSyncRunner.kt
 */

struct CloudSyncRunner {
    typealias SuccessfulSyncObserver = @Sendable (_ installationId: String, _ workspaceId: String) -> Void

    let database: LocalDatabase
    let transport: CloudSyncTransport
    private let successfulSyncObserver: SuccessfulSyncObserver?

    init(
        database: LocalDatabase,
        transport: CloudSyncTransport,
        successfulSyncObserver: SuccessfulSyncObserver? = nil
    ) {
        self.database = database
        self.transport = transport
        self.successfulSyncObserver = successfulSyncObserver
    }

    func runLinkedSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult {
        let (hot, history) = try await self.runLinkedSyncWithRecovery(linkedSession: linkedSession)
        return try await hot.merging(history.pull())
    }

    func runGuestLocalRecoveryLinkedSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult {
        try self.markLegacyGuestLocalReviewHistoryImportIfNeeded(workspaceId: linkedSession.workspaceId)
        return try await self.runLinkedSync(linkedSession: linkedSession)
    }

    /// The app and Watch publish this result before resuming its history pull.
    func runLinkedHotSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult {
        let (hot, history) = try await self.runLinkedSyncWithRecovery(linkedSession: linkedSession)
        var result = hot
        result.pendingHistory = history
        return result
    }

    private func runLinkedSyncWithRecovery(linkedSession: CloudLinkedSession) async throws -> (CloudSyncResult, ReviewHistoryPull) {
        let cloudSettings = try self.database.loadBootstrapSnapshot().cloudSettings
        let workspaceId = linkedSession.workspaceId
        let historyScope = try ReviewModeScope(workspaceId: workspaceId, cloudSettings: cloudSettings)
        let syncBasePath = "/workspaces/\(workspaceId)/sync"
        var recoveredExpiredCursor = false
        var repairedPublicWorkspaceForkConflicts: Set<PublicWorkspaceForkRecoveryKey> = []
        var publicWorkspaceForkRepairEntityTypes: Set<SyncEntityType> = []

        while true {
            do {
                var syncResult = try await self.runLinkedSyncOnce(
                    linkedSession: linkedSession,
                    workspaceId: workspaceId,
                    installationId: cloudSettings.installationId,
                    syncBasePath: syncBasePath
                )
                try Task.checkCancellation()
                if !publicWorkspaceForkRepairEntityTypes.isEmpty {
                    syncResult = syncResult.merging(
                        self.makeLocalIdRepairSyncResult(changedEntityTypes: publicWorkspaceForkRepairEntityTypes)
                    )
                }
                return (syncResult, ReviewHistoryPull(
                    linkedSession: linkedSession, scope: historyScope,
                    databaseURL: self.database.databaseURL, transport: self.transport,
                    successfulSyncObserver: self.successfulSyncObserver
                ))
            } catch CloudSyncError.invalidResponse(let details, _)
                where details.code == "SYNC_BOOTSTRAP_REQUIRED" && !recoveredExpiredCursor {
                let scope = try database.reviewModeSyncScope(session: linkedSession, installationId: cloudSettings.installationId)
                try database.withHotSyncTransaction(
                    session: linkedSession, installationId: cloudSettings.installationId, scope: scope
                ) { store in
                    if let store {
                        try database.core.execute(
                            sql: "UPDATE study_state SET stack_generation = stack_generation + 1, cursor = 0 WHERE workspace_id = ? AND owner_id = ?",
                            values: store.scope.bindings
                        )
                    }
                    try database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: false)
                    try database.setLastAppliedHotChangeId(workspaceId: workspaceId, changeId: 0)
                }
                recoveredExpiredCursor = true
            } catch {
                do {
                    if let recovery = try self.repairPublicWorkspaceForkConflictIfNeeded(
                        linkedSession: linkedSession,
                        workspaceId: workspaceId,
                        error: error,
                        repairedConflicts: repairedPublicWorkspaceForkConflicts
                    ) {
                        repairedPublicWorkspaceForkConflicts.insert(recovery.key)
                        publicWorkspaceForkRepairEntityTypes.insert(recovery.entityType)
                        continue
                    }
                } catch {
                    throw self.wrapFailureAfterLocalIdRepairIfNeeded(
                        error: error,
                        changedEntityTypes: publicWorkspaceForkRepairEntityTypes
                    )
                }

                throw self.wrapFailureAfterLocalIdRepairIfNeeded(
                    error: error,
                    changedEntityTypes: publicWorkspaceForkRepairEntityTypes
                )
            }
        }
    }

    func adoptGuestFirstCardAdditionOnboardingIfNeeded(linkedSession: CloudLinkedSession) async throws {
        guard let adoption = try self.database.guestFirstCardAdditionAdoption(session: linkedSession) else { return }
        if let rejectedAt = adoption.clockSkewAt.flatMap({ parseIsoTimestamp(value: $0) }) {
            let timeSinceRejection = Date().timeIntervalSince(rejectedAt)
            // Allow millisecond rounding. A larger backwards correction can make the cutoff acceptable.
            if (-1..<60).contains(timeSinceRejection) {
                throw GuestFirstCardAdditionAdoptionError.clockSkew
            }
        }
        let snapshot = try self.database.beginFirstCardAdditionOnboardingSnapshot()
        let preferences: FirstCardAdditionOnboardingPreferences?
        do {
            preferences = try await self.transport.initializeGuestFirstCardAdditionOnboarding(
                session: linkedSession, payload: adoption.payload
            )
        } catch CloudSyncError.invalidResponse(let details, 400)
            where details.code == "GUEST_CARD_ADDITION_ONBOARDING_CLOCK_SKEW" {
            try Task.checkCancellation()
            try self.database.rememberGuestFirstCardAdditionAdoptionClockSkew(adoption: adoption, session: linkedSession)
            throw GuestFirstCardAdditionAdoptionError.clockSkew
        } catch {
            if isRequestCancellationError(error: error) || [401, 410].contains((error as? CloudSyncError)?.statusCode ?? 0) {
                throw error
            }
            throw GuestFirstCardAdditionAdoptionError.requestFailed(error.localizedDescription)
        }
        try Task.checkCancellation()
        if let preferences {
            guard preferences.completed != nil, preferences.includesResetAt else {
                throw GuestFirstCardAdditionAdoptionError.requestFailed(
                    "The server did not include complete first card guide preferences."
                )
            }
            try self.database.acknowledgeGuestFirstCardAdditionAdoption(
                adoption: adoption, preferences: preferences, session: linkedSession, snapshot: snapshot
            )
        }
    }

    private func runLinkedSyncOnce(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> CloudSyncResult {
        let adoptionFailure: GuestFirstCardAdditionAdoptionError?
        do {
            try await self.adoptGuestFirstCardAdditionOnboardingIfNeeded(linkedSession: linkedSession)
            adoptionFailure = nil
        } catch let error as GuestFirstCardAdditionAdoptionError {
            adoptionFailure = error
            logCloudFlowPhase(
                phase: .linkedSync, outcome: "failure", workspaceId: workspaceId,
                installationId: installationId, errorMessage: error.localizedDescription
            )
        }
        try Task.checkCancellation()
        var syncResult = try self.cleanupStaleReviewEventOutboxEntries(
            workspaceId: workspaceId,
            installationId: installationId
        )
        if adoptionFailure == nil {
            try self.database.outboxStore.repairPendingUserAdditionVersions(
                workspaceId: workspaceId, installationId: installationId
            )
        }
        try self.database.reconcileDeferralOwnerIfNeeded(session: linkedSession, installationId: installationId)
        let initialHotStateSyncResult: InitialHotStateSyncResult?

        if try self.database.hasHydratedHotState(workspaceId: workspaceId) == false {
            let hotStateSyncResult = try await self.performInitialHotStateSync(
                linkedSession: linkedSession,
                workspaceId: workspaceId,
                installationId: installationId,
                syncBasePath: syncBasePath,
                deferringUserAdditions: adoptionFailure != nil
            )
            syncResult = syncResult.merging(hotStateSyncResult.syncResult)
            initialHotStateSyncResult = hotStateSyncResult
        } else {
            initialHotStateSyncResult = nil
            syncResult = syncResult.merging(
                try await self.hydrateReviewDeferralsIfNeeded(
                    linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath
                )
            )
        }

        syncResult = syncResult.merging(
            try await self.pushOutboxBatches(
                linkedSession: linkedSession,
                workspaceId: workspaceId,
                installationId: installationId,
                syncBasePath: syncBasePath,
                deferringUserAdditions: adoptionFailure != nil,
                bootstrapSettings: initialHotStateSyncResult?.schedulerSettings
            )
        )
        syncResult = syncResult.merging(try await repairStudyChanges(
            linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath
        ))
        let hotPullResult: CloudSyncResult
        if initialHotStateSyncResult?.requiresPostPushHotHydration == true {
            hotPullResult = try await self.pullHotChangesCompletingInitialHotStateHydration(
                linkedSession: linkedSession,
                workspaceId: workspaceId,
                installationId: installationId,
                syncBasePath: syncBasePath
            )
        } else {
            hotPullResult = try await self.pullHotChanges(
                linkedSession: linkedSession,
                workspaceId: workspaceId,
                installationId: installationId,
                syncBasePath: syncBasePath
            )
        }
        syncResult = syncResult.merging(hotPullResult)
        if try self.database.hasPendingReviewHistoryImport(workspaceId: workspaceId) {
            let deferredCardIds: Set<String> = adoptionFailure == nil ? [] : Set(try self.database.outboxStore
                .pendingUserAdditions(workspaceId: workspaceId, installationId: installationId, operationIds: nil)
                .map(\.cardId))
            syncResult = syncResult.merging(
                try await self.importPendingLocalReviewHistory(
                    linkedSession: linkedSession,
                    workspaceId: workspaceId,
                    installationId: installationId,
                    syncBasePath: syncBasePath,
                    deferredCardIds: deferredCardIds
                )
            )
        }
        syncResult = syncResult.merging(
            try await self.hydrateCardStatusesIfNeeded(
                linkedSession: linkedSession,
                workspaceId: workspaceId,
                installationId: installationId,
                syncBasePath: syncBasePath
            )
        )

        syncResult.guestFirstCardAdditionAdoptionFailure = adoptionFailure
        if let adoptionFailure,
           try !self.database.outboxStore.pendingUserAdditions(
                workspaceId: workspaceId, installationId: installationId, operationIds: nil
           ).isEmpty {
            syncResult.deferredGuestContentFailure = adoptionFailure
        }
        return syncResult
    }
}
