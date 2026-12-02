import Foundation

extension CloudSyncRunner {
    func markLegacyGuestLocalReviewHistoryImportIfNeeded(workspaceId: String) throws {
        guard try self.database.hasHydratedHotState(workspaceId: workspaceId) else {
            return
        }
        guard try self.database.hasHydratedReviewHistory(workspaceId: workspaceId) == false else {
            return
        }
        guard try self.database.hasPendingReviewHistoryImport(workspaceId: workspaceId) == false else {
            return
        }
        guard try self.database.loadReviewEvents(workspaceId: workspaceId).isEmpty == false else {
            return
        }

        // Legacy iOS guest-local recovery predates `pending_review_history_import`.
        // A device can upgrade after local hot state was committed to the new cloud
        // workspace but before local review history was imported. Convert that
        // partial state to the marker-driven recovery path used by current builds.
        try self.database.setPendingReviewHistoryImport(
            workspaceId: workspaceId,
            pendingReviewHistoryImport: true
        )
    }

    func importPendingLocalReviewHistory(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String,
        deferredCardIds: Set<String>
    ) async throws -> CloudSyncResult {
        let reviewEvents = try self.database.loadReviewEvents(workspaceId: workspaceId)
        // The workspace marker represents the initial import as a whole. Partial uploads would
        // leave it set and reimport acknowledged events on every sync.
        guard !reviewEvents.contains(where: { deferredCardIds.contains($0.cardId) }) else { return .noChanges }
        let importedCount = try await self.importReviewEventsToRemote(
            linkedSession: linkedSession,
            installationId: installationId,
            syncBasePath: syncBasePath,
            reviewEvents: reviewEvents
        )
        try self.database.setPendingReviewHistoryImport(workspaceId: workspaceId, pendingReviewHistoryImport: false)
        guard importedCount > 0 else { return .noChanges }

        return CloudSyncResult(
            appliedPullChangeCount: 0,
            reviewScheduleImpactingPullChangeCount: 0,
            changedEntityTypes: [.reviewEvent],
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

    private func importReviewEventsToRemote(
        linkedSession: CloudLinkedSession,
        installationId: String,
        syncBasePath: String,
        reviewEvents: [ReviewEvent]
    ) async throws -> Int {
        var importedCount = 0
        var startIndex = 0
        while startIndex < reviewEvents.count {
            let endIndex = min(startIndex + 200, reviewEvents.count)
            let response: RemoteReviewHistoryImportResponseEnvelope = try await self.transport.request(
                apiBaseUrl: linkedSession.apiBaseUrl,
                authorizationHeader: linkedSession.authorization.headerValue,
                path: "\(syncBasePath)/review-history/import",
                method: "POST",
                body: ReviewHistoryImportRequest(
                    installationId: installationId,
                    platform: "ios",
                    appVersion: self.transport.appVersion(),
                    osName: currentClientOsName(),
                    deviceType: currentClientDeviceType(),
                    isAutomation: AutomationRun.current.isAutomation,
                    isTestDistribution: TestDistribution.isTestDistribution,
                    reviewEvents: Array(reviewEvents[startIndex..<endIndex])
                )
            )
            guard response.nextReviewSequenceId != nil else {
                throw LocalStoreError.validation("Review history import response is missing nextReviewSequenceId")
            }

            importedCount += response.importedCount
            startIndex = endIndex
        }

        return importedCount
    }

    func pullReviewHistory(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> CloudSyncResult {
        var afterReviewSequenceId = try self.database.loadLastAppliedReviewSequenceId(workspaceId: workspaceId)
        var appliedReviewEventCount = 0

        while true {
            let reviewHistoryEnvelope: RemoteReviewHistoryPullResponseEnvelope = try await self.transport.request(
                apiBaseUrl: linkedSession.apiBaseUrl,
                authorizationHeader: linkedSession.authorization.headerValue,
                path: "\(syncBasePath)/review-history/pull",
                method: "POST",
                body: ReviewHistoryPullRequest(
                    installationId: installationId,
                    platform: "ios",
                    appVersion: self.transport.appVersion(),
                    osName: currentClientOsName(),
                    deviceType: currentClientDeviceType(),
                    isAutomation: AutomationRun.current.isAutomation,
                    isTestDistribution: TestDistribution.isTestDistribution,
                    afterReviewSequenceId: afterReviewSequenceId,
                    limit: 200
                )
            )

            // The pull returns our own pushed reviews too; only rows actually inserted count as applied.
            for reviewEvent in reviewHistoryEnvelope.reviewEvents {
                let didInsert = try self.database.applyReviewHistoryEvent(
                    workspaceId: workspaceId,
                    reviewEvent: CloudSyncMapper.makeReviewEvent(payload: reviewEvent)
                )
                if didInsert {
                    appliedReviewEventCount += 1
                }
            }

            afterReviewSequenceId = reviewHistoryEnvelope.nextReviewSequenceId
            try self.database.setLastAppliedReviewSequenceId(
                workspaceId: workspaceId,
                reviewSequenceId: afterReviewSequenceId
            )

            if reviewHistoryEnvelope.hasMore == false {
                if try self.database.hasHydratedReviewHistory(workspaceId: workspaceId) == false {
                    try self.database.setHasHydratedReviewHistory(
                        workspaceId: workspaceId,
                        hasHydratedReviewHistory: true
                    )
                }

                return CloudSyncResult(
                    appliedPullChangeCount: appliedReviewEventCount,
                    reviewScheduleImpactingPullChangeCount: 0,
                    changedEntityTypes: appliedReviewEventCount == 0 ? [] : [.reviewEvent],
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
        }
    }
}
