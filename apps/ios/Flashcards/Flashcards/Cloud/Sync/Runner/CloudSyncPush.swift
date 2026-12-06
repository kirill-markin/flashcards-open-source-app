import Foundation

extension CloudSyncRunner {
    func cleanupStaleReviewEventOutboxEntries(
        workspaceId: String,
        installationId: String
    ) throws -> CloudSyncResult {
        let deletionSummary = try self.database.deleteStaleReviewEventOutboxEntries(workspaceId: workspaceId)
        if deletionSummary.operationCount == 0 {
            return .noChanges
        }

        logCloudFlowPhase(
            phase: .initialPush,
            outcome: "self_heal",
            workspaceId: workspaceId,
            installationId: installationId,
            operationsCount: deletionSummary.operationCount,
            // review_event outbox rows are always non-impacting (see
            // OutboxStore.enqueueReviewEventAppendOperation), so this cleanup
            // can never touch the schedule-impacting counter. The literal 0
            // makes that invariant visible in the structured log instead of
            // implicit by omission.
            reviewScheduleImpactingOperationCount: 0
        )

        return CloudSyncResult(
            appliedPullChangeCount: 0,
            reviewScheduleImpactingPullChangeCount: 0,
            changedEntityTypes: [],
            localIdRepairEntityTypes: [],
            acknowledgedOperationCount: 0,
            acknowledgedReviewEventOperationCount: 0,
            acknowledgedReviewScheduleImpactingOperationCount: 0,
            cleanedUpOperationCount: deletionSummary.operationCount,
            cleanedUpReviewEventOperationCount: deletionSummary.operationCount,
            // Review-event outbox rows are always enqueued non-impacting (see
            // OutboxStore.enqueueReviewEventAppendOperation), so cleanup never
            // touches the schedule-impacting counter.
            cleanedUpReviewScheduleImpactingOperationCount: 0,
            entitlement: nil
        )
    }

    func pushOutboxBatches(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String,
        deferringUserAdditions: Bool
    ) async throws -> CloudSyncResult {
        var acknowledgedOperationCount = 0
        var acknowledgedReviewEventOperationCount = 0
        var acknowledgedReviewScheduleImpactingOperationCount = 0

        while true {
            try Task.checkCancellation()
            let outboxEntries = try self.database.outboxStore.claimNextPushBatch(
                workspaceId: workspaceId, limit: 100,
                deferringUserAdditionsForInstallationId: deferringUserAdditions ? installationId : nil
            )
            if outboxEntries.isEmpty {
                return CloudSyncResult(
                    appliedPullChangeCount: 0,
                    reviewScheduleImpactingPullChangeCount: 0,
                    changedEntityTypes: [],
                    localIdRepairEntityTypes: [],
                    acknowledgedOperationCount: acknowledgedOperationCount,
                    acknowledgedReviewEventOperationCount: acknowledgedReviewEventOperationCount,
                    acknowledgedReviewScheduleImpactingOperationCount: acknowledgedReviewScheduleImpactingOperationCount,
                    cleanedUpOperationCount: 0,
                    cleanedUpReviewEventOperationCount: 0,
                    cleanedUpReviewScheduleImpactingOperationCount: 0,
                    entitlement: nil
                )
            }

            // Claimed entries carry their dispatch state from before this request.
            let newlyClaimedCleanupIds = Set(outboxEntries.filter { entry in
                entry.operation.action == .deleteGuestDemo && !entry.guestDemoCleanupDispatched
            }.map(\.operationId))
            let pushResponse: SyncPushResponse
            do {
                pushResponse = try await self.transport.request(
                    apiBaseUrl: linkedSession.apiBaseUrl,
                    authorizationHeader: linkedSession.authorization.headerValue,
                    path: "\(syncBasePath)/push",
                    method: "POST",
                    body: PushRequest(
                        installationId: installationId,
                        platform: "ios",
                        appVersion: self.transport.appVersion(),
                        osName: currentClientOsName(),
                        deviceType: currentClientDeviceType(),
                        isAutomation: AutomationRun.current.isAutomation,
                        isTestDistribution: TestDistribution.isTestDistribution,
                        operations: outboxEntries.map { entry in
                            SyncOperationEnvelope(operation: entry.operation)
                        }
                    )
                )
            } catch {
                try self.database.core.inTransaction {
                    // Push authenticates before processing, and cleanup batches bypass transport retries.
                    if (error as? CloudSyncError)?.statusCode == 401 {
                        try self.database.outboxStore.releaseGuestDemoCleanupClaims(
                            operationIds: newlyClaimedCleanupIds
                        )
                    }
                    try self.database.markOutboxEntriesFailed(
                        operationIds: outboxEntries.map(\.operationId),
                        message: error.localizedDescription
                    )
                }
                throw error
            }

            let acknowledgedResults = pushResponse.operations.filter { result in
                switch result.status {
                case "applied", "ignored", "duplicate":
                    return true
                default:
                    return false
                }
            }
            let rejectedResults = pushResponse.operations.filter { result in
                result.status == "rejected"
            }
            let rejectionMessage = rejectedResults.map { result in
                let errorMessage = result.error ?? "Unknown rejection"
                return "\(result.operationId): \(errorMessage)"
            }.joined(separator: "; ")
            if !rejectedResults.isEmpty {
                let rejectedOperationIds = rejectedResults.map(\.operationId)
                try self.database.core.inTransaction {
                    try self.database.outboxStore.releaseGuestDemoCleanupClaims(
                        operationIds: newlyClaimedCleanupIds.intersection(rejectedOperationIds)
                    )
                    try self.database.markOutboxEntriesFailed(operationIds: rejectedOperationIds, message: rejectionMessage)
                }
            }

            if !acknowledgedResults.isEmpty {
                let acknowledgedOperationIdSet = Set(acknowledgedResults.map(\.operationId))
                let canonicalStatusOperationIds = Set(acknowledgedResults
                    .filter { $0.status == "duplicate" || $0.status == "ignored" }.map(\.operationId))
                let canonicalStatusCardIds = Set(outboxEntries.compactMap { entry -> String? in
                    guard canonicalStatusOperationIds.contains(entry.operationId),
                          case .card(let payload) = entry.operation.payload, payload.status != nil else {
                        return nil
                    }
                    return entry.operation.entityId
                })
                // Keep the receipts pending until their canonical eligibility can be read.
                let canonicalEligibility = try await self.loadCanonicalCardReviewEligibility(
                    cardIds: canonicalStatusCardIds,
                    linkedSession: linkedSession,
                    installationId: installationId,
                    syncBasePath: syncBasePath
                )
                let acknowledgedReviewEventCount = outboxEntries.filter { entry in
                    acknowledgedOperationIdSet.contains(entry.operationId)
                        && entry.operation.entityType == .reviewEvent
                }.count
                let acknowledgedReviewScheduleImpactingCount = outboxEntries.filter { entry in
                    acknowledgedOperationIdSet.contains(entry.operationId) && entry.reviewScheduleImpact
                }.count
                try self.database.core.inTransaction {
                    try self.database.acknowledgeFirstCardAddition(
                        operationIds: acknowledgedResults.map(\.operationId), userId: linkedSession.userId
                    )
                    try self.acknowledgePushOperations(
                        workspaceId: workspaceId,
                        entries: outboxEntries,
                        results: acknowledgedResults,
                        canonicalEligibility: canonicalEligibility
                    )
                    if acknowledgedReviewScheduleImpactingCount > 0 {
                        try self.database.workspaceSyncStateStore.recordReviewScheduleChange(workspaceId: workspaceId)
                    }
                }
                acknowledgedOperationCount += acknowledgedResults.count
                acknowledgedReviewEventOperationCount += acknowledgedReviewEventCount
                acknowledgedReviewScheduleImpactingOperationCount += acknowledgedReviewScheduleImpactingCount
            }

            if !rejectedResults.isEmpty {
                throw LocalStoreError.validation("Cloud sync rejected one or more operations: \(rejectionMessage)")
            }
        }
    }

    private func acknowledgePushOperations(
        workspaceId: String,
        entries: [PersistedOutboxEntry],
        results: [SyncOperationResult],
        canonicalEligibility: [String: Bool]
    ) throws {
        let outbox = self.database.outboxStore
        let cursor = try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId)
        let resultsById = Dictionary(results.map { ($0.operationId, $0) }, uniquingKeysWith: { first, _ in first })
        var eligibilityByCardId: [String: Bool] = [:]
        for entry in entries {
            guard let result = resultsById[entry.operationId],
                  case .card(let payload) = entry.operation.payload,
                  let status = payload.status else {
                continue
            }

            let cardId = entry.operation.entityId
            let hasUnpulledHotChange = (result.resultingHotChangeId ?? 0) > cursor
            if !hasUnpulledHotChange {
                // A losing or replayed edit can refer to a hot row this device already consumed.
                try self.database.workspaceSyncStateStore.requireCardStatusHydration(workspaceId: workspaceId)
            }
            if let isReviewable = canonicalEligibility[cardId] {
                // The read took place after every operation in this batch.
                eligibilityByCardId[cardId] = isReviewable
                continue
            }
            if hasUnpulledHotChange, result.status == "applied", entry.operation.statusOnly {
                eligibilityByCardId[cardId] = status == .active
                continue
            }
            if eligibilityByCardId[cardId] == nil {
                eligibilityByCardId[cardId] = try outbox.pendingCardReviewEligibilityBaseline(
                    workspaceId: workspaceId, cardId: cardId
                )
            }
        }

        try outbox.deleteOutboxEntries(operationIds: results.map(\.operationId))
        for (cardId, isReviewable) in eligibilityByCardId {
            try outbox.rebasePendingCardReviewEligibility(
                workspaceId: workspaceId, cardId: cardId, isReviewable: isReviewable
            )
        }
    }
}
