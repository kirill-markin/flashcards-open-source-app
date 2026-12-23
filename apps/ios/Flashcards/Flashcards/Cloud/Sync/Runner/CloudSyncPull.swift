import Foundation

let reviewModeSyncUnavailable = "This server does not support Review Later and Practice sync. Pending actions remain on this device."

func studyRefreshFailureMessage() -> String {
    String(
        localized: "review.sync.refresh_failed", defaultValue: "Study progress couldn’t be refreshed. Sync again.",
        table: "ReviewCards"
    )
}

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
            // Deferred grades still need the next bootstrap's canonical scheduler before dispatch.
            let pending = try self.database.hasPendingStudyRating(workspaceId: workspaceId)
            try self.database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: !pending)
        }
    }

    func loadPendingLocalHotEntityKeys(workspaceId: String) throws -> Set<PendingLocalHotEntityKey> {
        // Deferrals have opaque remote keys and are matched against the scoped overlay in SyncApplier.
        let keys = try self.database.core.query(
            sql: """
            SELECT DISTINCT entity_type, entity_id FROM outbox
            WHERE workspace_id = ? AND operation_type = 'upsert' AND entity_type <> 'review_deferral'
                AND NOT (entity_type = 'card' AND json_extract(payload_json, '$.contentOnly') IS 1)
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
        case .reviewDeferral, .practiceAnswer, .reviewEvent, .studyAction, .studyUndo:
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

    static func loadHotPullPage(
        linkedSession: CloudLinkedSession, installationId: String, syncBasePath: String,
        transport: CloudSyncTransport, afterHotChangeId: Int64, study: StudyPullRequest?, limit: Int
    ) async throws -> RemotePullResponseEnvelope {
        try await transport.request(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorization.headerValue,
            path: "\(syncBasePath)/pull",
            method: "POST",
            body: PullRequest(
                installationId: installationId,
                platform: "ios",
                appVersion: transport.appVersion(),
                osName: currentClientOsName(),
                deviceType: currentClientDeviceType(),
                isAutomation: AutomationRun.current.isAutomation,
                isTestDistribution: TestDistribution.isTestDistribution,
                afterHotChangeId: afterHotChangeId,
                limit: limit,
                includeMediaAssets: true, study: study
            )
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
            let study = try scope.map { try ReviewModeStore(core: database.core, scope: $0).studyRequest() }
            let limit = 200
            let pullEnvelope = try await Self.loadHotPullPage(
                linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath,
                transport: transport, afterHotChangeId: afterHotChangeId, study: study, limit: limit
            )

            guard pullEnvelope.nextHotChangeId >= afterHotChangeId,
                  !pullEnvelope.hasMore || pullEnvelope.nextHotChangeId > afterHotChangeId else {
                throw LocalStoreError.validation("Invalid hot sync cursor \(pullEnvelope.nextHotChangeId) after \(afterHotChangeId)")
            }
            let moreCancellations = study != nil && pullEnvelope.study?.cancellationsHaveMore == true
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
                if let reviewStore, let study, let response = pullEnvelope.study {
                    if try reviewStore.applyStudyPage(response, request: study, limit: limit) {
                        changes.record(SyncApplyResult(didApply: true, reviewScheduleImpact: false), entityType: .studyAction)
                    }
                }
                if let reviewStore {
                    try self.database.core.execute(
                        sql: "DELETE FROM study_repairs WHERE workspace_id = ? AND owner_id = ? AND hot_id <= ?",
                        values: reviewStore.scope.bindings + [.integer(pullEnvelope.nextHotChangeId)]
                    )
                }
                let refresh = try reviewStore?.pendingStudyHistoryRefresh()
                if refresh != nil && !moreCancellations && !pullEnvelope.hasMore {
                    changes.record(SyncApplyResult(didApply: true, reviewScheduleImpact: false), entityType: .studyUndo)
                }
                var page = try changes.finish(database: self.database, workspaceId: workspaceId, entitlement: latestEntitlement)
                page.studyHistoryRefresh = refresh
                if !pullEnvelope.hasMore && !moreCancellations {
                    page.studyRejections = try reviewStore?.pendingStudyRejections()
                }
                if let reviewStore, pullEnvelope.study == nil, try database.core.scalarInt(
                    sql: """
                    SELECT EXISTS(SELECT 1 FROM outbox WHERE \(ReviewModeStore.pendingStudySQL))
                       OR EXISTS(SELECT 1 FROM study_state WHERE workspace_id = ? AND owner_id = ?)
                       OR EXISTS(SELECT 1 FROM study_repairs WHERE workspace_id = ? AND owner_id = ?)
                    """, values: reviewStore.scope.bindings + reviewStore.scope.bindings + reviewStore.scope.bindings
                ) == 1 {
                    logCloudFlowPhase(
                        phase: .initialPull, outcome: "failure", workspaceId: workspaceId, installationId: installationId,
                        errorMessage: "Study history unavailable"
                    )
                    page.reviewModeSyncIssue = studyRefreshFailureMessage()
                }
                if let reviewStore, pullEnvelope.reviewDeferralsIncluded != true {
                    try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(
                        scope: reviewStore.scope, changeId: nil
                    )
                    page.reviewModeSyncIssue = mergedReviewModeIssue(page.reviewModeSyncIssue, reviewModeSyncUnavailable)
                }
                try self.database.setLastAppliedHotChangeId(
                    workspaceId: workspaceId, changeId: pullEnvelope.nextHotChangeId
                )
                if !pullEnvelope.hasMore && !moreCancellations { try finish() }
                return page
            }
            result = result.merging(page)
            afterHotChangeId = pullEnvelope.nextHotChangeId
            if !pullEnvelope.hasMore && !moreCancellations { return result }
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
