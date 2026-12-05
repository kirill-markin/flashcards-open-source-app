import Foundation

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
        let firstPage = try await self.loadHotBootstrapPage(
            linkedSession: linkedSession,
            installationId: installationId,
            syncBasePath: syncBasePath,
            cursor: nil,
            includeMediaAssets: true
        )

        if firstPage.remoteIsEmpty {
            return InitialHotStateSyncResult(
                syncResult: try await self.bootstrapEmptyRemoteWorkspace(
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
            linkedSession: linkedSession,
            workspaceId: workspaceId,
            installationId: installationId,
            syncBasePath: syncBasePath
        )
    }

    private func bootstrapNonEmptyRemoteWorkspace(
        firstPage: RemoteBootstrapPullResponseEnvelope,
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> InitialHotStateSyncResult {
        var appliedPullChangeCount = 0
        var reviewScheduleImpactingPullChangeCount = 0
        var changedEntityTypes = Set<SyncEntityType>()
        var currentPage = firstPage
        var pendingLocalHotEntityKeys = Set<PendingLocalHotEntityKey>()
        var appliedBootstrapHotEntityKeys = Set<PendingLocalHotEntityKey>()
        var requiresPostPushHotHydration = false

        while true {
            let latestPendingLocalHotEntityKeys = try self.loadPendingLocalHotEntityKeys(workspaceId: workspaceId)
            if latestPendingLocalHotEntityKeys.isDisjoint(with: appliedBootstrapHotEntityKeys) == false {
                requiresPostPushHotHydration = true
            }
            pendingLocalHotEntityKeys.formUnion(latestPendingLocalHotEntityKeys)

            if currentPage.entries.contains(where: { $0.entityType == .card }) {
                try self.database.recordFirstCardAdditionOnboardingRefreshForPulledCards(userId: linkedSession.userId)
            }
            for entry in currentPage.entries {
                let entryKey = self.makePendingLocalHotEntityKey(
                    entityType: entry.entityType,
                    entityId: entry.entityId
                )
                if let entryKey, pendingLocalHotEntityKeys.contains(entryKey) {
                    requiresPostPushHotHydration = true
                    continue
                }

                let applyResult = try self.database.applySyncBootstrapEntry(
                    workspaceId: workspaceId,
                    entry: CloudSyncMapper.makeSyncBootstrapEntry(workspaceId: workspaceId, entry: entry)
                )
                if applyResult.didApply == false {
                    continue
                }
                if let entryKey {
                    appliedBootstrapHotEntityKeys.insert(entryKey)
                }
                appliedPullChangeCount += 1
                if applyResult.reviewScheduleImpact {
                    reviewScheduleImpactingPullChangeCount += 1
                }
                changedEntityTypes.insert(entry.entityType)
            }

            if currentPage.hasMore == false {
                if requiresPostPushHotHydration == false {
                    requiresPostPushHotHydration = try self.finalizeBootstrapHotStateIfClean(
                        workspaceId: workspaceId,
                        bootstrapHotChangeId: currentPage.bootstrapHotChangeId,
                        appliedBootstrapHotEntityKeys: appliedBootstrapHotEntityKeys
                    )
                }

                return InitialHotStateSyncResult(
                    syncResult: CloudSyncResult(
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
                        entitlement: nil
                    ),
                    requiresPostPushHotHydration: requiresPostPushHotHydration
                )
            }

            guard let nextCursor = currentPage.nextCursor else {
                throw LocalStoreError.database("Bootstrap cursor is missing while more bootstrap pages remain")
            }

            currentPage = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession,
                installationId: installationId,
                syncBasePath: syncBasePath,
                cursor: nextCursor,
                includeMediaAssets: true
            )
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
                includeMediaAssets: false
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
                includeMediaAssets: false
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
        includeMediaAssets: Bool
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
                includeMediaAssets: includeMediaAssets
            )
        )
    }

    private func finalizeBootstrapHotStateIfClean(
        workspaceId: String,
        bootstrapHotChangeId: Int64,
        appliedBootstrapHotEntityKeys: Set<PendingLocalHotEntityKey>
    ) throws -> Bool {
        try self.database.core.inTransaction {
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
    }

    private func bootstrapEmptyRemoteWorkspace(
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

        try self.database.core.inTransaction {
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
            entitlement: nil
        )
    }
}
