import Foundation

let reviewModeSyncUnavailable = "This server does not support Review Later and Practice sync. Pending actions remain on this device."

struct HotSyncPageChanges {
    private var appliedCount = 0
    private var scheduleCount = 0
    private var types = Set<SyncEntityType>()

    mutating func record(_ result: SyncApplyResult, entityType: SyncEntityType) {
        guard result.didApply else { return }
        self.appliedCount += 1
        if result.reviewScheduleImpact { self.scheduleCount += 1 }
        self.types.insert(entityType)
    }

    func finish(database: LocalDatabase, workspaceId: String, entitlement: CloudEntitlement?) throws -> CloudSyncResult {
        if self.types.contains(.card) {
            try database.workspaceSyncStateStore.markRemoteCardRefreshPending(
                workspaceId: workspaceId, reviewScheduleImpact: self.scheduleCount > 0
            )
        } else if self.types.contains(.reviewDeferral) {
            try database.markReviewDeferralsRefreshPending(workspaceId: workspaceId)
        }
        return CloudSyncResult(
            appliedPullChangeCount: self.appliedCount,
            reviewScheduleImpactingPullChangeCount: self.scheduleCount,
            changedEntityTypes: self.types,
            localIdRepairEntityTypes: [],
            acknowledgedOperationCount: 0,
            acknowledgedReviewEventOperationCount: 0,
            acknowledgedReviewScheduleImpactingOperationCount: 0,
            cleanedUpOperationCount: 0,
            cleanedUpReviewEventOperationCount: 0,
            cleanedUpReviewScheduleImpactingOperationCount: 0,
            entitlement: entitlement
        )
    }
}

struct PendingLocalHotEntityKey: Hashable {
    let entityType: SyncEntityType
    let entityId: String
}

extension CloudSyncRunner {
    func pullHotChangesCompletingInitialHotStateHydration(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> CloudSyncResult {
        try await self.pullHotPages(
            linkedSession: linkedSession,
            workspaceId: workspaceId,
            installationId: installationId,
            syncBasePath: syncBasePath
        ) {
            try self.database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: true)
        }
    }

    func loadPendingLocalHotEntityKeys(workspaceId: String) throws -> Set<PendingLocalHotEntityKey> {
        // Deferrals have opaque remote keys and are matched against the scoped overlay in SyncApplier.
        let keys = try self.database.core.query(
            sql: """
            SELECT DISTINCT entity_type, entity_id FROM outbox
            WHERE workspace_id = ? AND operation_type = 'upsert' AND entity_type <> 'review_deferral'
            """,
            values: [.text(workspaceId)]
        ) { statement in
            let rawType = DatabaseCore.columnText(statement: statement, index: 0)
            guard let type = SyncEntityType(rawValue: rawType) else {
                throw LocalStoreError.database("Invalid pending hot entity type \(rawType)")
            }
            return PendingLocalHotEntityKey(
                entityType: type, entityId: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }
        return Set(keys)
    }

    func makePendingLocalHotEntityKey(
        entityType: SyncEntityType,
        entityId: String
    ) -> PendingLocalHotEntityKey? {
        switch entityType {
        case .card, .deck, .mediaAsset, .workspaceSchedulerSettings:
            return PendingLocalHotEntityKey(entityType: entityType, entityId: entityId)
        case .reviewDeferral, .practiceAnswer, .reviewEvent:
            return nil
        }
    }

    func pullHotChanges(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> CloudSyncResult {
        try await self.pullHotPages(
            linkedSession: linkedSession, workspaceId: workspaceId,
            installationId: installationId, syncBasePath: syncBasePath, finish: {}
        )
    }

    private func pullHotPages(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String,
        finish: () throws -> Void
    ) async throws -> CloudSyncResult {
        let scope = try self.database.reviewModeSyncScope(session: linkedSession, installationId: installationId)
        var afterHotChangeId = try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId)
        var result = CloudSyncResult.noChanges

        while true {
            try Task.checkCancellation()
            let pullEnvelope: RemotePullResponseEnvelope = try await self.transport.request(
                apiBaseUrl: linkedSession.apiBaseUrl,
                authorizationHeader: linkedSession.authorization.headerValue,
                path: "\(syncBasePath)/pull",
                method: "POST",
                body: PullRequest(
                    installationId: installationId,
                    platform: "ios",
                    appVersion: self.transport.appVersion(),
                    osName: currentClientOsName(),
                    deviceType: currentClientDeviceType(),
                    isAutomation: AutomationRun.current.isAutomation,
                    isTestDistribution: TestDistribution.isTestDistribution,
                    afterHotChangeId: afterHotChangeId,
                    limit: 200,
                    includeMediaAssets: true
                )
            )

            guard pullEnvelope.nextHotChangeId >= afterHotChangeId,
                  !pullEnvelope.hasMore || pullEnvelope.nextHotChangeId > afterHotChangeId else {
                throw LocalStoreError.validation("Invalid hot sync cursor \(pullEnvelope.nextHotChangeId) after \(afterHotChangeId)")
            }
            var latestEntitlement: CloudEntitlement?
            switch pullEnvelope.entitlement {
            case .none:
                break
            case .some(.success(let entitlement)):
                latestEntitlement = entitlement
            case .some(.failure(let error)):
                captureCloudEntitlementDecodingFailure(
                    error: error,
                    linkedSession: linkedSession,
                    workspaceId: workspaceId
                )
            }

            let page = try self.database.withHotSyncTransaction(
                session: linkedSession, installationId: installationId, scope: scope
            ) { reviewStore in
                guard try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId) == afterHotChangeId else {
                    throw CancellationError()
                }
                if pullEnvelope.changes.contains(where: { $0.entityType == .card }) {
                    try self.database.recordFirstCardAdditionOnboardingRefreshForPulledCards(userId: linkedSession.userId)
                }
                var changes = HotSyncPageChanges()
                for change in pullEnvelope.changes {
                    try Task.checkCancellation()
                    if change.entityType == .reviewDeferral && (reviewStore == nil || pullEnvelope.reviewDeferralsIncluded != true) {
                        continue
                    }
                    let applied = try self.database.syncApplier.applySyncChange(
                        workspaceId: workspaceId,
                        change: CloudSyncMapper.makeSyncChange(workspaceId: workspaceId, change: change),
                        reviewStore: reviewStore
                    )
                    changes.record(applied, entityType: change.entityType)
                }
                var page = try changes.finish(database: self.database, workspaceId: workspaceId, entitlement: latestEntitlement)
                if let reviewStore, pullEnvelope.reviewDeferralsIncluded != true {
                    try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(
                        scope: reviewStore.scope, changeId: nil
                    )
                    page.reviewModeSyncIssue = reviewModeSyncUnavailable
                }
                try self.database.setLastAppliedHotChangeId(
                    workspaceId: workspaceId, changeId: pullEnvelope.nextHotChangeId
                )
                if !pullEnvelope.hasMore { try finish() }
                return page
            }
            result = result.merging(page)
            afterHotChangeId = pullEnvelope.nextHotChangeId
            if !pullEnvelope.hasMore { return result }
        }
    }
}

/// A malformed entitlement costs the Subscription page its input and nothing else: the pull and the
/// rest of the sync go on (docs/premium-entitlements.md, "What a client receives").
private func captureCloudEntitlementDecodingFailure(
    error: Error,
    linkedSession: CloudLinkedSession,
    workspaceId: String
) {
    FlashcardsObservability.captureSilentFailure(
        error: error,
        scope: IOSObservationScope(
            feature: .cloudSync,
            userId: linkedSession.userId,
            workspaceId: workspaceId,
            requestId: nil,
            clientRequestId: nil,
            sessionId: nil,
            runId: nil,
            cloudState: nil,
            configurationMode: linkedSession.configurationMode
        ),
        action: "sync_pull_entitlement_decode",
        stage: "decode",
        statusCode: nil,
        backendCode: nil,
        requestId: nil
    )
}
