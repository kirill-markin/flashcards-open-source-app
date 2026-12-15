import Foundation

private enum HotBootstrapProjection {
    case all
    case cardStatuses
    case reviewDeferrals
}

struct InitialHotStateSyncResult: Hashable {
    let syncResult: CloudSyncResult
    let requiresPostPushHotHydration: Bool
}

extension CloudSyncRunner {
    /// Bootstraps the blocking mutable current state first.
    ///
    /// Every request to `\(syncBasePath)/bootstrap` must use the same explicit
    /// nullable `cursor` contract documented in `BootstrapPullRequest` above and
    /// accepted by `apps/backend/src/sync/contracts/input.ts`. Keep this flow aligned with
    /// `apps/backend/src/sync/contracts/input.ts` `syncBootstrapPullInputSchema`.
    ///
    /// If the remote workspace is empty, the local workspace becomes the source
    /// of truth through bootstrap push/import instead of replaying the entire
    /// outbox through normal sync/push.
    func performInitialHotStateSync(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String,
        deferringUserAdditions: Bool
    ) async throws -> InitialHotStateSyncResult {
        let scope = try self.database.reviewModeSyncScope(session: linkedSession, installationId: installationId)
        let firstPage = try await self.loadHotBootstrapPage(
            linkedSession: linkedSession,
            installationId: installationId,
            syncBasePath: syncBasePath,
            cursor: nil,
            projection: .all
        )

        if firstPage.remoteIsEmpty {
            guard try self.database.reviewModeSyncScope(session: linkedSession, installationId: installationId) == scope else {
                throw CancellationError()
            }
            return InitialHotStateSyncResult(
                syncResult: try await self.bootstrapEmptyRemoteWorkspace(
                    firstPage: firstPage,
                    scope: scope,
                    linkedSession: linkedSession,
                    workspaceId: workspaceId,
                    installationId: installationId,
                    syncBasePath: syncBasePath,
                    deferringUserAdditions: deferringUserAdditions
                ),
                requiresPostPushHotHydration: false
            )
        }

        return try await self.bootstrapNonEmptyRemoteWorkspace(
            firstPage: firstPage,
            scope: scope,
            linkedSession: linkedSession,
            workspaceId: workspaceId,
            installationId: installationId,
            syncBasePath: syncBasePath
        )
    }

    private func bootstrapNonEmptyRemoteWorkspace(
        firstPage: RemoteBootstrapPullResponseEnvelope,
        scope: ReviewModeScope?,
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> InitialHotStateSyncResult {
        var result = CloudSyncResult.noChanges
        var currentPage = firstPage
        var cursor: String?
        var includedDeferrals = true
        var pendingLocalHotEntityKeys = Set<PendingLocalHotEntityKey>()
        var appliedBootstrapHotEntityKeys = Set<PendingLocalHotEntityKey>()
        var requiresPostPushHotHydration = false

        while true {
            guard currentPage.bootstrapHotChangeId == firstPage.bootstrapHotChangeId else {
                throw LocalStoreError.validation("Bootstrap changed its hot watermark between pages")
            }
            includedDeferrals = includedDeferrals && currentPage.reviewDeferralsIncluded == true
            let page = try self.database.withHotSyncTransaction(
                session: linkedSession, installationId: installationId, scope: scope
            ) { reviewStore in
                let latestPending = try self.loadPendingLocalHotEntityKeys(workspaceId: workspaceId)
                if !latestPending.isDisjoint(with: appliedBootstrapHotEntityKeys) {
                    requiresPostPushHotHydration = true
                }
                pendingLocalHotEntityKeys.formUnion(latestPending)
                if currentPage.entries.contains(where: { $0.entityType == .card }) {
                    try self.database.recordFirstCardAdditionOnboardingRefreshForPulledCards(userId: linkedSession.userId)
                }
                var changes = HotSyncPageChanges()
                for entry in currentPage.entries {
                    try Task.checkCancellation()
                    if entry.entityType == .reviewDeferral && (reviewStore == nil || !includedDeferrals) { continue }
                    let key = self.makePendingLocalHotEntityKey(entityType: entry.entityType, entityId: entry.entityId)
                    if let key, pendingLocalHotEntityKeys.contains(key) {
                        requiresPostPushHotHydration = true
                        continue
                    }
                    let applied = try self.database.syncApplier.applySyncBootstrapEntry(
                        workspaceId: workspaceId,
                        entry: CloudSyncMapper.makeSyncBootstrapEntry(workspaceId: workspaceId, entry: entry),
                        reviewStore: reviewStore
                    )
                    if applied.didApply, let key { appliedBootstrapHotEntityKeys.insert(key) }
                    changes.record(applied, entityType: entry.entityType)
                }
                var page = try changes.finish(database: self.database, workspaceId: workspaceId, entitlement: nil)
                if !currentPage.hasMore {
                    if let reviewStore {
                        try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(
                            scope: reviewStore.scope, changeId: includedDeferrals ? firstPage.bootstrapHotChangeId : nil
                        )
                        if !includedDeferrals { page.reviewModeSyncIssue = reviewModeSyncUnavailable }
                    }
                    if !requiresPostPushHotHydration {
                        requiresPostPushHotHydration = try self.finalizeBootstrapHotStateIfClean(
                            workspaceId: workspaceId, bootstrapHotChangeId: firstPage.bootstrapHotChangeId,
                            appliedBootstrapHotEntityKeys: appliedBootstrapHotEntityKeys
                        )
                    }
                }
                return page
            }
            result = result.merging(page)
            if !currentPage.hasMore {
                return InitialHotStateSyncResult(
                    syncResult: result, requiresPostPushHotHydration: requiresPostPushHotHydration
                )
            }
            guard let nextCursor = currentPage.nextCursor, !nextCursor.isEmpty, nextCursor != cursor else {
                throw LocalStoreError.database("Bootstrap cursor did not advance while more pages remain")
            }
            cursor = nextCursor
            currentPage = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath,
                cursor: cursor, projection: .all
            )
        }
    }

    func hydrateReviewDeferralsIfNeeded(
        linkedSession: CloudLinkedSession, installationId: String, syncBasePath: String
    ) async throws -> CloudSyncResult {
        guard let scope = try self.database.reviewModeSyncScope(session: linkedSession, installationId: installationId),
              try self.database.workspaceSyncStateStore.loadReviewModeSyncState(scope: scope)
                .reviewDeferralsSnapshotChangeId == nil else {
            return .noChanges
        }

        // Older versions could advance past hidden personal changes. Replay from the
        // existing general cursor after this snapshot, including writes made while paging.
        var result = CloudSyncResult.noChanges
        var cursor: String?
        var watermark: Int64?
        while true {
            try Task.checkCancellation()
            let page = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath,
                cursor: cursor, projection: .reviewDeferrals
            )
            guard page.reviewDeferralsIncluded == true else {
                result.reviewModeSyncIssue = reviewModeSyncUnavailable
                return result
            }
            if let watermark, watermark != page.bootstrapHotChangeId {
                throw LocalStoreError.validation("Review deferral snapshot changed its hot watermark between pages")
            }
            watermark = page.bootstrapHotChangeId
            let appliedPage = try self.database.withHotSyncTransaction(
                session: linkedSession, installationId: installationId, scope: scope
            ) { store in
                guard let store else { throw CancellationError() }
                var changes = HotSyncPageChanges()
                for entry in page.entries {
                    try Task.checkCancellation()
                    guard entry.entityType == .reviewDeferral else {
                        throw LocalStoreError.validation("Unexpected \(entry.entityType.rawValue) in review deferral snapshot")
                    }
                    let applied = try self.database.syncApplier.applySyncBootstrapEntry(
                        workspaceId: scope.workspaceId,
                        entry: CloudSyncMapper.makeSyncBootstrapEntry(workspaceId: scope.workspaceId, entry: entry),
                        reviewStore: store
                    )
                    changes.record(applied, entityType: entry.entityType)
                }
                if !page.hasMore {
                    try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(
                        scope: scope, changeId: page.bootstrapHotChangeId
                    )
                }
                return try changes.finish(database: self.database, workspaceId: scope.workspaceId, entitlement: nil)
            }
            result = result.merging(appliedPage)
            if !page.hasMore { return result }
            guard let next = page.nextCursor, !next.isEmpty, next != cursor else {
                throw LocalStoreError.validation("Review deferral snapshot cursor did not advance")
            }
            cursor = next
            await Task.yield()
        }
    }

    func hydrateCardStatusesIfNeeded(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> CloudSyncResult {
        guard try self.database.workspaceSyncStateStore.needsCardStatusHydration(workspaceId: workspaceId) else {
            return .noChanges
        }

        // Upgrade and replay can leave the canonical status behind the saved hot cursor.
        let hotChangeId = try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId)
        let locallyAffectedCardIds = Set(try self.database.core.query(
            sql: """
            SELECT card_id FROM cards WHERE workspace_id = ? AND deleted_at IS NULL AND status = 'suspended'
            UNION
            SELECT entity_id FROM outbox WHERE workspace_id = ? AND entity_type = 'card'
                AND operation_type = 'upsert' AND review_schedule_impact = 1
            """,
            values: [.text(workspaceId), .text(workspaceId)]
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        })
        var statuses: [String: (status: CardStatus, isReviewable: Bool)] = [:]
        var cursor: String?
        while true {
            let page = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession,
                installationId: installationId,
                syncBasePath: syncBasePath,
                cursor: cursor,
                projection: .cardStatuses
            )
            for entry in page.entries {
                guard case .card(let card) = entry.payload, let status = card.status else {
                    continue
                }
                if status == .suspended || locallyAffectedCardIds.contains(card.cardId) {
                    statuses[card.cardId] = (status, card.deletedAt == nil && status == .active)
                }
            }
            if page.hasMore == false {
                break
            }
            guard let nextCursor = page.nextCursor else {
                throw LocalStoreError.database("Bootstrap cursor is missing while recovering card study statuses")
            }
            cursor = nextCursor
        }

        let changeCount = try self.database.core.inTransaction {
            guard try self.database.workspaceSyncStateStore.needsCardStatusHydration(workspaceId: workspaceId),
                  try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId) == hotChangeId else {
                return 0
            }

            var changeCount = 0
            for (cardId, canonical) in statuses {
                let result = try self.database.syncApplier.applyRemoteCardStatus(
                    workspaceId: workspaceId,
                    cardId: cardId,
                    status: canonical.status,
                    isReviewable: canonical.isReviewable
                )
                if result.didApply {
                    changeCount += 1
                }
            }
            if changeCount > 0 {
                try self.database.workspaceSyncStateStore.markRemoteCardRefreshPending(workspaceId: workspaceId, reviewScheduleImpact: true)
            }
            try self.database.workspaceSyncStateStore.finishCardStatusHydration(workspaceId: workspaceId)
            return changeCount
        }
        guard changeCount > 0 else {
            return .noChanges
        }
        return CloudSyncResult(
            appliedPullChangeCount: changeCount,
            reviewScheduleImpactingPullChangeCount: changeCount,
            changedEntityTypes: [.card],
            localIdRepairEntityTypes: [],
            acknowledgedOperationCount: 0,
            acknowledgedReviewEventOperationCount: 0,
            acknowledgedReviewScheduleImpactingOperationCount: 0,
            cleanedUpOperationCount: 0,
            cleanedUpReviewEventOperationCount: 0,
            cleanedUpReviewScheduleImpactingOperationCount: 0,
            entitlement: nil
        )
    }

    func loadCanonicalCardReviewEligibility(
        cardIds: Set<String>,
        linkedSession: CloudLinkedSession,
        installationId: String,
        syncBasePath: String
    ) async throws -> [String: Bool] {
        var remainingCardIds = cardIds
        var eligibility = [String: Bool]()
        var cursor: String?
        while !remainingCardIds.isEmpty {
            let page = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession,
                installationId: installationId,
                syncBasePath: syncBasePath,
                cursor: cursor,
                projection: .cardStatuses
            )
            try Task.checkCancellation()
            for entry in page.entries {
                guard case .card(let card) = entry.payload, remainingCardIds.remove(card.cardId) != nil else {
                    continue
                }
                eligibility[card.cardId] = card.deletedAt == nil && card.status != .suspended
            }
            if remainingCardIds.isEmpty {
                break
            }
            if !page.hasMore {
                for cardId in remainingCardIds {
                    eligibility[cardId] = false
                }
                break
            }
            guard let nextCursor = page.nextCursor else {
                throw LocalStoreError.database("Bootstrap cursor is missing while recovering duplicate card receipts")
            }
            cursor = nextCursor
        }
        return eligibility
    }

    private func loadHotBootstrapPage(
        linkedSession: CloudLinkedSession,
        installationId: String,
        syncBasePath: String,
        cursor: String?,
        projection: HotBootstrapProjection
    ) async throws -> RemoteBootstrapPullResponseEnvelope {
        try await self.transport.request(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorization.headerValue,
            path: "\(syncBasePath)/bootstrap",
            method: "POST",
            body: BootstrapPullRequest(
                mode: "pull",
                installationId: installationId,
                platform: "ios",
                appVersion: self.transport.appVersion(),
                osName: currentClientOsName(),
                deviceType: currentClientDeviceType(),
                isAutomation: AutomationRun.current.isAutomation,
                isTestDistribution: TestDistribution.isTestDistribution,
                cursor: cursor,
                limit: 200,
                includeMediaAssets: projection == .all,
                reviewDeferralsOnly: projection == .reviewDeferrals
            )
        )
    }

    private func finalizeBootstrapHotStateIfClean(
        workspaceId: String,
        bootstrapHotChangeId: Int64,
        appliedBootstrapHotEntityKeys: Set<PendingLocalHotEntityKey>
    ) throws -> Bool {
        try self.database.core.requireReviewModeTransaction()
        let latestPendingLocalHotEntityKeys = try self.loadPendingLocalHotEntityKeys(workspaceId: workspaceId)
        guard latestPendingLocalHotEntityKeys.isDisjoint(with: appliedBootstrapHotEntityKeys) else {
            return true
        }

        try self.database.setLastAppliedHotChangeId(
            workspaceId: workspaceId,
            changeId: bootstrapHotChangeId
        )
        try self.database.setHasHydratedHotState(
            workspaceId: workspaceId,
            hasHydratedHotState: true
        )
        return false
    }

    private func bootstrapEmptyRemoteWorkspace(
        firstPage: RemoteBootstrapPullResponseEnvelope,
        scope: ReviewModeScope?,
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String,
        deferringUserAdditions: Bool
    ) async throws -> CloudSyncResult {
        try self.database.prepareReferencedMediaAssetUploadsForHotBootstrap(workspaceId: workspaceId)
        let (snapshot, hasReviewHistory) = try self.database.core.inReadTransaction {
            let snapshot = try self.database.loadHotBootstrapPushSnapshot(
                workspaceId: workspaceId, installationId: installationId, deferringUserAdditions: deferringUserAdditions
            )
            let hasReviewHistory = try !self.database.loadReviewEvents(workspaceId: workspaceId).isEmpty
            return (snapshot, hasReviewHistory)
        }
        let coveredOutboxEntries = snapshot.coveredOutboxEntries
        let coveredReviewEventCount = coveredOutboxEntries.filter { $0.operation.entityType == .reviewEvent }.count
        let coveredScheduleImpactCount = coveredOutboxEntries.filter(\.reviewScheduleImpact).count

        if hasReviewHistory {
            try self.database.setPendingReviewHistoryImport(
                workspaceId: workspaceId,
                pendingReviewHistoryImport: true
            )
        }

        var bootstrapHotChangeId: Int64 = 0
        if snapshot.entries.isEmpty == false {
            let response: RemoteBootstrapPushResponseEnvelope = try await self.transport.request(
                apiBaseUrl: linkedSession.apiBaseUrl,
                authorizationHeader: linkedSession.authorization.headerValue,
                path: "\(syncBasePath)/bootstrap",
                method: "POST",
                body: BootstrapPushRequest(
                    mode: "push",
                    installationId: installationId,
                    platform: "ios",
                    appVersion: self.transport.appVersion(),
                    osName: currentClientOsName(),
                    deviceType: currentClientDeviceType(),
                    isAutomation: AutomationRun.current.isAutomation,
                    isTestDistribution: TestDistribution.isTestDistribution,
                    includeMediaAssets: true,
                    entries: snapshot.entries
                )
            )
            guard let responseHotChangeId = response.bootstrapHotChangeId else {
                throw LocalStoreError.validation("Bootstrap push response is missing bootstrapHotChangeId")
            }

            bootstrapHotChangeId = responseHotChangeId
        }

        let unavailable = try self.database.withHotSyncTransaction(
            session: linkedSession, installationId: installationId, scope: scope
        ) { store in
            let acknowledgedOperationIds = coveredOutboxEntries.map(\.operationId)
            try self.database.acknowledgeFirstCardAddition(
                operationIds: acknowledgedOperationIds, userId: linkedSession.userId
            )
            try self.database.deleteOutboxEntries(operationIds: acknowledgedOperationIds)
            if coveredScheduleImpactCount > 0 {
                try self.database.workspaceSyncStateStore.recordReviewScheduleChange(workspaceId: workspaceId)
            }
            try self.database.setLastAppliedHotChangeId(
                workspaceId: workspaceId,
                changeId: bootstrapHotChangeId
            )
            try self.database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: true)
            if let store {
                let included = firstPage.reviewDeferralsIncluded == true
                try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(
                    scope: store.scope, changeId: included ? firstPage.bootstrapHotChangeId : nil
                )
                return !included
            }
            return false
        }

        var changedEntityTypes = Set<SyncEntityType>()
        if snapshot.entries.isEmpty == false {
            changedEntityTypes.formUnion(snapshot.entries.map(\.entry.entityType))
        }

        return CloudSyncResult(
            appliedPullChangeCount: 0,
            reviewScheduleImpactingPullChangeCount: 0,
            changedEntityTypes: changedEntityTypes,
            localIdRepairEntityTypes: [],
            acknowledgedOperationCount: 0,
            acknowledgedReviewEventOperationCount: 0,
            acknowledgedReviewScheduleImpactingOperationCount: 0,
            cleanedUpOperationCount: coveredOutboxEntries.count,
            cleanedUpReviewEventOperationCount: coveredReviewEventCount,
            cleanedUpReviewScheduleImpactingOperationCount: coveredScheduleImpactCount,
            entitlement: nil,
            reviewModeSyncIssue: unavailable ? reviewModeSyncUnavailable : nil
        )
    }
}
