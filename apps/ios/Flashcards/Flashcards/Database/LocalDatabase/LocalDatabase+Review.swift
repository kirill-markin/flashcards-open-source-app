import Foundation

struct ReviewSubmissionChange: Sendable {
    let previousCard: Card
    let ratedCard: Card
}

extension LocalDatabase {
    func submitReview(workspaceId: String, reviewSubmission: ReviewSubmission) throws -> ReviewSubmissionChange {
        try self.submitReview(workspaceId: workspaceId, reviewSubmission: reviewSubmission) { _ in
            try self.cardStore.loadCard(workspaceId: workspaceId, cardId: reviewSubmission.cardId)
        }
    }

    #if os(watchOS)
    func submitWatchReview(scope: ReviewModeScope, request: ReviewSubmissionRequest) throws -> ReviewSubmissionChange {
        let submission = ReviewSubmission(
            cardId: request.cardId, rating: request.rating,
            reviewedAtClient: request.reviewedAtClient, reviewedTimeZone: request.reviewedTimeZone
        )
        return try self.submitReview(workspaceId: request.workspaceId, reviewSubmission: submission) { reviewedAt in
            try Task.checkCancellation()
            guard let card = try self.loadEligibleWatchSubmissionCard(
                scope: scope, request: request, now: reviewedAt
            ) else {
                throw LocalStoreError.validation("Card \(request.cardId) is no longer available for Review")
            }
            return try self.cardStore.validateOrResetLoadedCard(workspaceId: scope.workspaceId, card: card)
        }
    }
    #endif

    // Keep in sync with apps/backend/src/cards/review/reviews.ts::submitReview.
    private func submitReview(
        workspaceId: String, reviewSubmission: ReviewSubmission, loadCard: (Date) throws -> Card
    ) throws -> ReviewSubmissionChange {
        return try self.core.inTransaction {
            guard let reviewedAtClient = parseIsoTimestamp(value: reviewSubmission.reviewedAtClient) else {
                throw LocalStoreError.validation("reviewedAtClient must be a valid ISO timestamp")
            }
            let card = try loadCard(reviewedAtClient)
            guard card.isReviewable else {
                throw LocalStoreError.validation("Suspended cards cannot be reviewed")
            }
            let schedulerSettings = try self.workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspaceId)
            let schedule = try computeReviewSchedule(
                card: card,
                settings: schedulerSettings,
                rating: reviewSubmission.rating,
                now: reviewedAtClient
            )
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            let reviewEventOperationId = UUID().uuidString.lowercased()
            let cardOperationId = UUID().uuidString.lowercased()
            let reviewEventId = UUID().uuidString.lowercased()
            let clientEventId = UUID().uuidString.lowercased()
            let reviewedAtServer = nowIsoTimestamp()
            let cardVersion = try self.outboxStore.nextCardMutationTimestamp(
                card: card, proposed: reviewSubmission.reviewedAtClient
            )

            let reviewEvent = try self.cardStore.appendReviewEvent(
                workspaceId: workspaceId,
                cardId: reviewSubmission.cardId,
                rating: reviewSubmission.rating,
                reviewedAtClient: reviewSubmission.reviewedAtClient,
                reviewedTimeZone: reviewSubmission.reviewedTimeZone,
                installationId: cloudSettings.installationId,
                reviewEventId: reviewEventId,
                clientEventId: clientEventId,
                reviewedAtServer: reviewedAtServer
            )

            let updatedCard = try self.cardStore.applyReviewSchedule(
                workspaceId: workspaceId,
                cardId: reviewSubmission.cardId,
                schedule: schedule,
                installationId: cloudSettings.installationId,
                operationId: cardOperationId,
                clientUpdatedAt: cardVersion,
                reviewedAtServer: reviewedAtServer
            )

            try self.outboxStore.enqueueReviewEventAppendOperation(
                workspaceId: workspaceId,
                installationId: cloudSettings.installationId,
                operationId: reviewEventOperationId,
                clientUpdatedAt: reviewSubmission.reviewedAtClient,
                reviewEvent: reviewEvent
            )

            try self.outboxStore.enqueueCardUpsertOperation(
                workspaceId: workspaceId,
                installationId: cloudSettings.installationId,
                operationId: cardOperationId,
                clientUpdatedAt: cardVersion,
                card: updatedCard,
                statusChange: nil,
                statusOnly: false,
                contentOnly: false,
                previouslyReviewable: card.isReviewable,
                isInitialCreate: false,
                reviewScheduleImpact: true
            )
            try self.setFirstReviewOnboardingCompleted(
                completed: true,
                reviewToken: "\(reviewSubmission.cardId)|\(reviewSubmission.reviewedAtClient)"
            )
            return ReviewSubmissionChange(previousCard: card, ratedCard: updatedCard)
        }
    }

    // Keep in sync with apps/backend/src/scheduling/workspaceSettings.ts::updateWorkspaceSchedulerSettings.
    func updateWorkspaceSchedulerSettings(
        workspaceId: String,
        desiredRetention: Double,
        learningStepsMinutes: [Int],
        relearningStepsMinutes: [Int],
        maximumIntervalDays: Int,
        enableFuzz: Bool
    ) throws {
        try self.core.inTransaction {
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            let operationId = UUID().uuidString.lowercased()
            let previous = try self.workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspaceId)
            let clientReplica = ReviewModeScope.replicaId(workspaceId: workspaceId, actor: cloudSettings.installationId)
            var now = nowIsoTimestamp()
            // A verified seed or our own earlier edit can be ahead of this device's clock.
            if previous.lastModifiedByReplicaId == cloudSettings.installationId
                || previous.lastModifiedByReplicaId == clientReplica || previous.isUntouchedSeed(workspaceId: workspaceId) {
                let prior = try studyTimestamp(previous.clientUpdatedAt)
                if try studyTimestamp(now) <= prior {
                    now = formatIsoTimestamp(date: Date(timeIntervalSince1970: Double(prior + 1) / 1_000))
                }
            }
            let updatedSettings = try self.workspaceSettingsStore.updateWorkspaceSchedulerSettings(
                workspaceId: workspaceId,
                desiredRetention: desiredRetention,
                learningStepsMinutes: learningStepsMinutes,
                relearningStepsMinutes: relearningStepsMinutes,
                maximumIntervalDays: maximumIntervalDays,
                enableFuzz: enableFuzz,
                installationId: cloudSettings.installationId,
                operationId: operationId,
                now: now
            )
            try self.outboxStore.enqueueWorkspaceSchedulerSettingsUpsertOperation(
                workspaceId: workspaceId,
                installationId: cloudSettings.installationId,
                operationId: operationId,
                clientUpdatedAt: now,
                settings: updatedSettings
            )
        }
    }
}
