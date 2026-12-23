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
        try await pushOutboxBatches(
            linkedSession: linkedSession, workspaceId: workspaceId, installationId: installationId,
            syncBasePath: syncBasePath, deferringUserAdditions: deferringUserAdditions, bootstrapSettings: nil
        )
    }

    func pushOutboxBatches(
        linkedSession: CloudLinkedSession, workspaceId: String, installationId: String, syncBasePath: String,
        deferringUserAdditions: Bool, bootstrapSettings: WorkspaceSchedulerSettings?
    ) async throws -> CloudSyncResult {
        var acknowledgedOperationCount = 0
        var acknowledgedReviewEventOperationCount = 0
        var acknowledgedReviewScheduleImpactingOperationCount = 0
        let scope = try self.database.reviewModeSyncScope(session: linkedSession, installationId: installationId)
        var replay = try scope.flatMap { scope in
            try bootstrapSettings.map { try BootstrapSchedulerReplay(scope: scope, canonical: $0) }
        }
        var deliveryScope = scope
        if let scope, try self.database.workspaceSyncStateStore.loadReviewModeSyncState(scope: scope)
            .reviewDeferralsSnapshotChangeId == nil {
            deliveryScope = nil
        }
        var reviewModeIssue: String?
        var removedDeferral = false
        var appliedSettings = false
        var needsDeferralSnapshot = false

        while true {
            try Task.checkCancellation()
            let outboxEntries = try self.database.outboxStore.claimNextPushBatch(
                workspaceId: workspaceId, limit: 100,
                deferringUserAdditionsForInstallationId: deferringUserAdditions ? installationId : nil,
                reviewScope: deliveryScope, verifiedScope: scope, replay: &replay
            )
            if outboxEntries.isEmpty {
                var changed = Set<SyncEntityType>()
                if removedDeferral { changed.insert(.reviewDeferral) }
                if appliedSettings { changed.insert(.workspaceSchedulerSettings) }
                let result = CloudSyncResult(
                    appliedPullChangeCount: 0,
                    reviewScheduleImpactingPullChangeCount: 0,
                    changedEntityTypes: changed,
                    localIdRepairEntityTypes: [],
                    acknowledgedOperationCount: acknowledgedOperationCount,
                    acknowledgedReviewEventOperationCount: acknowledgedReviewEventOperationCount,
                    acknowledgedReviewScheduleImpactingOperationCount: acknowledgedReviewScheduleImpactingOperationCount,
                    cleanedUpOperationCount: 0,
                    cleanedUpReviewEventOperationCount: 0,
                    cleanedUpReviewScheduleImpactingOperationCount: 0,
                    entitlement: nil,
                    reviewModeSyncIssue: reviewModeIssue
                )
                guard needsDeferralSnapshot, deliveryScope != nil else { return result }
                return result.merging(try await self.hydrateReviewDeferralsIfNeeded(
                    linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath
                ))
            }

            let containsPrivateOperations = outboxEntries.contains { entry in
                entry.operation.entityType.isStudy || entry.operation.entityType == .reviewDeferral
                    || entry.operation.entityType == .practiceAnswer
            }
            if containsPrivateOperations {
                guard let deliveryScope,
                      try self.database.reviewModeSyncScope(session: linkedSession, installationId: installationId) == deliveryScope else {
                    throw CancellationError()
                }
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
                try validatePushReceipts(pushResponse.operations, entries: outboxEntries)
            } catch {
                let unsupportedBatch: Bool
                if containsPrivateOperations, case CloudSyncError.invalidResponse(let details, 400) = error,
                   details.code == "SYNC_INVALID_INPUT" {
                    unsupportedBatch = true
                } else {
                    unsupportedBatch = false
                }
                try self.database.withHotSyncTransaction(
                    session: linkedSession, installationId: installationId, scope: scope
                ) { _ in
                    // A final rejection cannot rule out delivery on an earlier transport attempt.
                    if (error as? CloudSyncError)?.statusCode == 401 || unsupportedBatch,
                       outboxEntries.contains(where: { $0.operation.requiresSinglePushAttempt }) {
                        try self.database.outboxStore.releaseGuestDemoCleanupClaims(
                            operationIds: newlyClaimedCleanupIds
                        )
                        let needsScheduler = try self.database.outboxStore.releaseUnprocessedClaims(
                            workspaceId: workspaceId, entries: outboxEntries
                        )
                        if needsScheduler {
                            try self.database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: false)
                        }
                    }
                    if unsupportedBatch, let scope {
                        try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(scope: scope, changeId: nil)
                    }
                    try self.database.markOutboxEntriesFailed(
                        operationIds: outboxEntries.map(\.operationId),
                        message: error.localizedDescription
                    )
                }
                if unsupportedBatch {
                    // A host can roll back after a successful snapshot. Keep the failed
                    // payloads queued, but let unrelated writes through in this run.
                    deliveryScope = nil
                    let issue = outboxEntries.contains(where: { $0.operation.entityType.isStudy })
                        ? "Server rejected study sync. Pending actions remain on this device. \(error.localizedDescription)"
                        : "Review Later and Practice sync failed. \(error.localizedDescription)"
                    reviewModeIssue = mergedReviewModeIssue(reviewModeIssue, issue)
                    continue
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
            let rejectedDeferrals = rejectedResults.filter { $0.entityType == .reviewDeferral }
            let rejectedPractice = rejectedResults.filter { $0.entityType == .practiceAnswer }
            let rejectedStudy = rejectedResults.filter { $0.entityType.isStudy }
            let retryableResults = rejectedResults.filter {
                !$0.entityType.isStudy && $0.entityType != .reviewDeferral && $0.entityType != .practiceAnswer
            }
            if !retryableResults.isEmpty || !rejectedPractice.isEmpty {
                let rejectedOperationIds = retryableResults.map(\.operationId)
                try self.database.withHotSyncTransaction(
                    session: linkedSession, installationId: installationId, scope: scope
                ) { store in
                    for result in rejectedPractice {
                        guard let store else { throw CancellationError() }
                        try self.database.outboxStore.recordPracticeRejection(
                            scope: store.scope, operationId: result.operationId, message: result.rejectionDiagnostic
                        )
                    }
                    try self.database.outboxStore.releaseGuestDemoCleanupClaims(
                        operationIds: newlyClaimedCleanupIds.intersection(rejectedOperationIds)
                    )
                    try self.database.markOutboxEntriesFailed(
                        operationIds: rejectedOperationIds,
                        message: retryableResults.map(\.rejectionDiagnostic).joined(separator: "; ")
                    )
                }
            }

            if !acknowledgedResults.isEmpty || !rejectedDeferrals.isEmpty || !rejectedStudy.isEmpty {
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
                let confirmed: WorkspaceSchedulerSettings?
                if replay != nil, acknowledgedResults.contains(where: {
                    $0.entityType == .workspaceSchedulerSettings && ($0.status == "ignored" || $0.status == "duplicate")
                }) {
                    confirmed = try await loadCanonicalScheduler(
                        linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath
                    )
                    if let scope, let confirmed {
                        replay = try BootstrapSchedulerReplay(scope: scope, canonical: confirmed)
                    }
                } else {
                    confirmed = nil
                }
                let acknowledgedReviewEventCount = outboxEntries.filter { entry in
                    guard acknowledgedOperationIdSet.contains(entry.operationId) else { return false }
                    if case .study(let write) = entry.operation.payload { return write.entry.payload.rating != nil }
                    return entry.operation.entityType == .reviewEvent
                }.count
                let acknowledgedReviewScheduleImpactingCount = outboxEntries.filter { entry in
                    acknowledgedOperationIdSet.contains(entry.operationId) && entry.reviewScheduleImpact
                }.count
                try self.database.withHotSyncTransaction(
                    session: linkedSession, installationId: installationId, scope: scope
                ) { store in
                    if containsPrivateOperations {
                        guard let store else { throw CancellationError() }
                        let reconciled = try self.reconcileDeferralReceipts(store: store, results: pushResponse.operations)
                        removedDeferral = removedDeferral || reconciled.removed
                        needsDeferralSnapshot = needsDeferralSnapshot || reconciled.needsSnapshot
                    }
                    if let store, outboxEntries.contains(where: { $0.operation.entityType.isStudy || $0.operation.contentOnly }) {
                        // Repair reports the durable reasons from every batch, including interrupted runs.
                        try store.reconcileStudyReceipts(
                            entries: outboxEntries, results: pushResponse.operations,
                            cursor: self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId)
                        )
                    }
                    try self.database.acknowledgeFirstCardAddition(
                        operationIds: acknowledgedResults.map(\.operationId), userId: linkedSession.userId
                    )
                    try self.acknowledgePushOperations(
                        workspaceId: workspaceId,
                        entries: outboxEntries,
                        results: acknowledgedResults,
                        canonicalEligibility: canonicalEligibility
                    )
                    if let confirmed, try database.applyBootstrapSchedulerIfClean(workspaceId: workspaceId, canonical: confirmed) {
                        appliedSettings = true
                    }
                    if acknowledgedReviewScheduleImpactingCount > 0 {
                        try self.database.workspaceSyncStateStore.recordReviewScheduleChange(workspaceId: workspaceId)
                    }
                }
                acknowledgedOperationCount += acknowledgedResults.count
                acknowledgedReviewEventOperationCount += acknowledgedReviewEventCount
                acknowledgedReviewScheduleImpactingOperationCount += acknowledgedReviewScheduleImpactingCount
            }

            let legacyRejections = rejectedDeferrals + rejectedPractice
            if !retryableResults.isEmpty {
                let details = rejectedResults.map(\.rejectionDiagnostic).joined(separator: "; ")
                guard !rejectedStudy.isEmpty || !legacyRejections.isEmpty else {
                    throw LocalStoreError.validation("Cloud sync rejected one or more operations: \(details)")
                }
                let summary = StudyRejectionSummary(diagnostics: (rejectedStudy + legacyRejections).map(\.rejectionDiagnostic))
                let pending = String(
                    localized: "review.sync.pending", defaultValue: "Other changes are still pending. Sync again.",
                    table: "ReviewCards"
                )
                throw studyValidationError(message: summary.message + "\n" + pending, detail: details)
            }
            if !legacyRejections.isEmpty {
                let diagnostics = legacyRejections.map(\.rejectionDiagnostic)
                logCloudFlowPhase(
                    phase: .initialPush, outcome: "failure", workspaceId: workspaceId, installationId: installationId,
                    errorMessage: diagnostics.joined(separator: "; ")
                )
                let summary = StudyRejectionSummary(diagnostics: diagnostics)
                reviewModeIssue = mergedReviewModeIssue(reviewModeIssue, summary.message)
            }
        }
    }

    private func reconcileDeferralReceipts(
        store: ReviewModeStore, results: [SyncOperationResult]
    ) throws -> (removed: Bool, needsSnapshot: Bool) {
        let workspaceId = store.scope.workspaceId
        let cursor = try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId)
        var removed = false
        var needsSnapshot = false
        for result in results where result.entityType == .reviewDeferral {
            if result.status == "rejected" {
                try self.database.outboxStore.deleteOutboxEntries(operationIds: [result.operationId])
            }
            let behindCursor = (result.resultingHotChangeId ?? 0) <= cursor
            guard result.status == "rejected" || result.status == "ignored" || behindCursor else { continue }
            // A losing provisional version cannot participate in LWW against the
            // canonical winner. A later tap on this card must survive this receipt.
            if try store.removeProvisionalDeferral(cardId: result.entityId, matchingOperationId: result.operationId) {
                removed = true
                needsSnapshot = needsSnapshot || behindCursor
            }
        }
        if removed { try self.database.markReviewDeferralsRefreshPending(workspaceId: workspaceId) }
        if needsSnapshot {
            try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(scope: store.scope, changeId: nil)
        }
        return (removed, needsSnapshot)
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

private func validatePushReceipts(_ results: [SyncOperationResult], entries: [PersistedOutboxEntry]) throws {
    var pending = Dictionary(uniqueKeysWithValues: entries.map { ($0.operationId, $0.operation) })
    for result in results {
        if result.entityType.isStudy {
            let accepted = ["applied", "duplicate"].contains(result.status) && result.error == nil
                && (1...9_007_199_254_740_991).contains(result.resultingHotChangeId ?? 1)
            let rejected = result.status == "rejected" && result.resultingHotChangeId == nil
                && result.error?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            guard accepted || rejected else {
                throw LocalStoreError.validation("Invalid study receipt \(result.status) for \(result.operationId)")
            }
        }
        guard let operation = pending.removeValue(forKey: result.operationId),
              operation.entityType == result.entityType, operation.entityId == result.entityId,
              ["applied", "duplicate", "ignored", "rejected"].contains(result.status) else {
            throw LocalStoreError.validation("Invalid sync receipt for operation \(result.operationId)")
        }
    }
    guard pending.isEmpty else {
        throw LocalStoreError.validation("Missing sync receipts for operations \(pending.keys.sorted())")
    }
}
