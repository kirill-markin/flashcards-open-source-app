import Foundation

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
        let syncResult = try await self.pullHotChanges(
            linkedSession: linkedSession,
            workspaceId: workspaceId,
            installationId: installationId,
            syncBasePath: syncBasePath
        )
        try self.database.setHasHydratedHotState(
            workspaceId: workspaceId,
            hasHydratedHotState: true
        )
        return syncResult
    }

    func loadPendingLocalHotEntityKeys(workspaceId: String) throws -> Set<PendingLocalHotEntityKey> {
        let outboxEntries = try self.database.loadOutboxEntries(workspaceId: workspaceId, limit: Int.max)
        return Set(
            outboxEntries.compactMap { entry in
                guard entry.operation.action != .deleteGuestDemo else {
                    return nil
                }
                return self.makePendingLocalHotEntityKey(
                    entityType: entry.operation.entityType,
                    entityId: entry.operation.entityId
                )
            }
        )
    }

    func makePendingLocalHotEntityKey(
        entityType: SyncEntityType,
        entityId: String
    ) -> PendingLocalHotEntityKey? {
        switch entityType {
        case .card, .deck, .mediaAsset, .workspaceSchedulerSettings:
            return PendingLocalHotEntityKey(entityType: entityType, entityId: entityId)
        case .reviewEvent:
            return nil
        }
    }

    func pullHotChanges(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> CloudSyncResult {
        var afterHotChangeId = try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId)
        var appliedPullChangeCount = 0
        var reviewScheduleImpactingPullChangeCount = 0
        var changedEntityTypes = Set<SyncEntityType>()
        var latestEntitlement: CloudEntitlement? = nil

        while true {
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

            if pullEnvelope.changes.contains(where: { $0.entityType == .card }) {
                try self.database.recordFirstCardAdditionOnboardingRefreshForPulledCards(userId: linkedSession.userId)
            }
            for change in pullEnvelope.changes {
                let applyResult = try self.database.applySyncChange(
                    workspaceId: workspaceId,
                    change: CloudSyncMapper.makeSyncChange(workspaceId: workspaceId, change: change)
                )
                if applyResult.didApply == false {
                    continue
                }

                appliedPullChangeCount += 1
                if applyResult.reviewScheduleImpact {
                    reviewScheduleImpactingPullChangeCount += 1
                }
                changedEntityTypes.insert(change.entityType)
            }

            afterHotChangeId = pullEnvelope.nextHotChangeId
            try self.database.setLastAppliedHotChangeId(
                workspaceId: workspaceId,
                changeId: afterHotChangeId
            )

            if pullEnvelope.hasMore == false {
                return CloudSyncResult(
                    appliedPullChangeCount: appliedPullChangeCount,
                    reviewScheduleImpactingPullChangeCount: reviewScheduleImpactingPullChangeCount,
                    changedEntityTypes: changedEntityTypes,
                    localIdRepairEntityTypes: [],
                    acknowledgedOperationCount: 0,
                    acknowledgedReviewEventOperationCount: 0,
                    acknowledgedReviewScheduleImpactingOperationCount: 0,
                    cleanedUpOperationCount: 0,
                    cleanedUpReviewEventOperationCount: 0,
                    cleanedUpReviewScheduleImpactingOperationCount: 0,
                    entitlement: latestEntitlement
                )
            }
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
