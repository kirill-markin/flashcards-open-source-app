import SwiftUI

struct ReviewPreparationKey: Hashable {
    let presentation: ReviewPresentationKey?
    let scope: ReviewStudyScope?
    let policy: ReviewRevealPolicy
    let contentIds: [String]
    let localReadVersion: Int
    let practiceSourceVersion: Int?
}

extension ReviewView {
    /// Shows at most one prompt: the first in the config `order` that its config settings and fixed
    /// code rules allow; see apps/backend/src/reviewPrompts/reviewPromptConfig.ts.
    func presentPromptAfterSavedReview(opportunity: SavedReviewPromptOpportunity) async {
        guard self.isSavedReviewPromptOpportunityCurrent(opportunity) else { return }
        let now = Date()
        let config = self.store.activeReviewPromptConfig
        let counters: ReviewPromptCounters
        do {
            counters = try await self.store.loadReviewPromptCounters(now: now)
        } catch {
            if isRequestCancellationError(error: error) { return }
            self.store.captureReviewPromptFailure(error: error, stage: "load_counters")
            return
        }
        for promptId in reviewPromptWalk(config: config) {
            guard let settings = config.prompts[promptId.rawValue] else { continue }
            guard self.isSavedReviewPromptOpportunityCurrent(opportunity) else { return }
            let endsWalk = await self.presentReviewPromptIfDue(
                promptId: promptId,
                settings: settings,
                counters: counters,
                opportunity: opportunity,
                configVersion: config.version,
                now: now
            )
            if endsWalk { return }
        }
    }

    private func isSavedReviewPromptOpportunityCurrent(_ opportunity: SavedReviewPromptOpportunity) -> Bool {
        self.reviewScreen.mode == .review
            && self.store.savedReviewPromptOpportunity?.id == opportunity.id
            && self.store.workspace?.workspaceId == opportunity.workspaceId
            && self.store.selectedReviewFilter == opportunity.reviewFilter
            && self.canPresentSavedReviewPrompt
    }

    /// `true` ends the walk: the prompt was shown, or its check failed and was reported.
    private func presentReviewPromptIfDue(
        promptId: ReviewPromptId,
        settings: ReviewPromptSettings,
        counters: ReviewPromptCounters,
        opportunity: SavedReviewPromptOpportunity,
        configVersion: String,
        now: Date
    ) async -> Bool {
        switch promptId {
        case .hardReminder:
            return self.store.presentReviewHardReminderIfDue(
                rating: opportunity.rating, settings: settings, counters: counters,
                configVersion: configVersion, now: now
            )
        case .paywallInitial, .paywallSecond, .paywallPeriodic:
            return false
        case .notificationsPrePrompt:
            guard let permissionStatus = await self.store.reviewNotificationPrePromptPermissionStatusIfDue(
                settings: settings, counters: counters, now: now
            ), self.isSavedReviewPromptOpportunityCurrent(opportunity) else { return false }
            self.store.presentReviewNotificationPrePrompt(
                permissionStatus: permissionStatus, configVersion: configVersion, now: now
            )
            return true
        case .ratingRequest:
            return self.store.prepareStoreReviewRequestAttemptIfDue(
                settings: settings, counters: counters, configVersion: configVersion, now: now
            )
        case .guestSignIn:
            return self.store.presentGuestSignInAfterReviewPromptIfDue(
                settings: settings, counters: counters, configVersion: configVersion, now: now
            )
        case .automaticFeedback:
            return await self.store.presentAutomaticFeedbackPromptIfDue(
                settings: settings, counters: counters, now: now,
                canPresent: { self.isSavedReviewPromptOpportunityCurrent(opportunity) }
            )
        }
    }

    @discardableResult
    func performReviewAction(_ action: PracticeSession.Action, for key: ReviewPresentationKey) -> Bool {
        do {
            guard try self.reviewScreen.perform(action, for: key, in: self.store) else { return false }
            self.screenErrorMessage = ""
            return true
        } catch {
            switch action {
            case .later: trackReviewActionFailure(.deferCard(mode: key.mode), error: error)
            case .grade where key.mode == .practice: trackReviewActionFailure(.practiceAnswer, error: error)
            case .grade: break
            }
            if let inlineErrorMessage = reviewSubmissionInlineErrorMessage(error: error) {
                self.screenErrorMessage = inlineErrorMessage
            } else {
                self.screenErrorMessage = ""
                store.presentTechnicalError(error)
            }
            return false
        }
    }

    func reloadReviewMetadata() async {
        do {
            let database = try requireLocalDatabase(database: store.database)
            let workspaceId = try requireWorkspaceId(workspace: store.workspace)
            // Reads every card tag, so it stays off the main thread; see docs/fsrs-scheduling-logic.md#non-blocking-review.
            let tagsSummary = try await loadWorkspaceTagsSummaryInBackground(
                databaseURL: database.databaseURL,
                workspaceId: workspaceId
            )
            // A newer reload replaced this one while the read ran.
            guard Task.isCancelled == false else {
                return
            }
            self.reviewTagSummaries = tagsSummary.tags
            self.screenErrorMessage = ""
        } catch {
            guard Task.isCancelled == false else {
                return
            }
            self.screenErrorMessage = ""
            store.presentTechnicalError(error)
        }
    }

    var reviewPresentationKey: ReviewPresentationKey? {
        self.reviewScreen.presentationKey(in: self.store)
    }

    var revealPolicy: ReviewRevealPolicy {
        switch self.reviewScreen.mode {
        case .practice: .practice(self.store.reviewTiming.practiceDelays)
        case .review: .review(self.store.schedulerSettings)
        }
    }

    var reviewPreparationKey: ReviewPreparationKey {
        let policy = self.revealPolicy
        // A mixed sync can publish schedule changes before the local snapshot.
        if self.reviewScreen.mode == .practice { _ = self.store.reviewScheduleVersion }
        return ReviewPreparationKey(
            presentation: self.reviewPresentationKey, scope: self.store.reviewStudyScope,
            policy: policy, contentIds: self.reviewScreen.presentedQueue(in: self.store).prefix(reviewSeedQueueSize).map(policy.stateId),
            localReadVersion: self.store.localReadVersion,
            practiceSourceVersion: self.reviewScreen.mode == .practice
                ? self.store.reviewRuntime.state.practiceSourceVersion : nil
        )
    }

    func refreshPreparedRevealStates() {
        guard !Task.isCancelled else { return }
        self.reviewScreen.prepareMode(self.reviewScreen.mode, in: self.store)
        if self.reviewScreen.mode == .review, self.reviewScreen.practiceSession != nil {
            self.reviewScreen.preparePractice(in: self.store)
        }
    }

    func displayedRevealState(card: Card) -> PreparedReviewRevealState? {
        let id = self.revealPolicy.stateId(card: card)
        if let state = self.reviewScreen.preparedWindow.state(id: id, scope: self.store.reviewStudyScope)
            ?? self.store.preparedReviewHead.first(where: { $0.state.id == id })?.state {
            return state
        }
        guard let visible = self.reviewScreen.visibleReveal, visible.key == self.reviewPresentationKey,
              visible.key.cardId == card.cardId else { return nil }
        return visible.state
    }
}

private func reviewSubmissionInlineErrorMessage(error: Error) -> String? {
    if let localStoreError = error as? LocalStoreError {
        switch localStoreError {
        case .validation:
            return Flashcards.errorMessage(error: error)
        case .database, .storageFull, .notFound, .uninitialized:
            return nil
        }
    }

    if error is PendingGuestUpgradeLocalMutationError {
        return Flashcards.errorMessage(error: error)
    }

    return nil
}
