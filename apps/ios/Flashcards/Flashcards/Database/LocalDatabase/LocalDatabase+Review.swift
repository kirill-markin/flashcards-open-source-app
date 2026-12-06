import Foundation

struct ReviewSubmissionChange: Sendable {
    let previousCard: Card
    let ratedCard: Card
}

extension LocalDatabase {
    // Keep in sync with apps/backend/src/cards/review/reviews.ts::submitReview.
    func submitReview(workspaceId: String, reviewSubmission: ReviewSubmission) throws -> ReviewSubmissionChange {
        return try self.core.inTransaction {
            let card = try self.cardStore.loadCard(workspaceId: workspaceId, cardId: reviewSubmission.cardId)
            guard card.isReviewable else {
                throw LocalStoreError.validation("Suspended cards cannot be reviewed")
            }
            let schedulerSettings = try self.workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspaceId)
            guard let reviewedAtClient = parseIsoTimestamp(value: reviewSubmission.reviewedAtClient) else {
                throw LocalStoreError.validation("reviewedAtClient must be a valid ISO timestamp")
            }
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
            let now = nowIsoTimestamp()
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
