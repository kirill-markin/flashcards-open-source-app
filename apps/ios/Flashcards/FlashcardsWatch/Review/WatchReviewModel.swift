import Foundation
import Observation
import OSLog

private let watchReviewLogger: Logger = Logger(subsystem: appBundleIdentifier(), category: "watch_review")
private let watchReviewSeedQueueSize: Int = 8
private let watchReviewQueueReplenishmentThreshold: Int = 4

enum WatchReviewLoadState: Equatable {
    case loading
    case loaded
    case failed(message: String)
}

enum WatchReviewReloadIntent: Equatable {
    case startNewSession
    case keepShownCard
}

/**
 The compact Watch UI supports scheduled Review only. It honors synced Later holds but offers
 neither Later nor Practice. The question, Show answer and four ratings use the shared Review queue.
 */
@Observable
@MainActor
final class WatchReviewModel {
    private(set) var reviewState: ReviewQueuePublishedState
    private(set) var loadState: WatchReviewLoadState
    private(set) var nextDueAt: Date?
    private var schedulerSettings: WorkspaceSchedulerSettings?
    /// The card whose answer is shown; a rating or a new card ends the presentation.
    private var revealedCardId: String?

    @ObservationIgnored private var runtime: ReviewQueueRuntime
    @ObservationIgnored private let session: WatchSessionModel
    @ObservationIgnored private let reader: WatchReviewReader
    @ObservationIgnored private let submissionExecutor: ReviewSubmissionExecutor
    @ObservationIgnored private let databaseURL: URL
    @ObservationIgnored private var requestedReviewFilter: ReviewFilter
    @ObservationIgnored private var scope: ReviewModeScope?
    @ObservationIgnored private var appliedRefreshVersion: Int?
    @ObservationIgnored private var resolvedReviewQuery: ResolvedReviewQuery?
    /// Rejects late reads and taps after a rating, rollback or change of presentation.
    @ObservationIgnored private var queueRevision: Int
    @ObservationIgnored private var activeReload: Task<Void, Never>?
    @ObservationIgnored private var pendingReloadIntent: WatchReviewReloadIntent?
    @ObservationIgnored private var activeProcessor: Task<Void, Never>?
    @ObservationIgnored private var nextDueRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var isStopped: Bool

    init(session: WatchSessionModel, databaseURL: URL, reviewFilter: ReviewFilter) {
        self.session = session
        self.databaseURL = databaseURL
        self.reader = WatchReviewReader(databaseURL: databaseURL)
        self.submissionExecutor = ReviewSubmissionExecutor(
            databaseURL: databaseURL,
            outboxMutationGate: ReviewSubmissionOutboxMutationGate()
        )
        self.runtime = ReviewQueueRuntime(
            reviewSeedQueueSize: watchReviewSeedQueueSize,
            reviewQueueReplenishmentThreshold: watchReviewQueueReplenishmentThreshold
        )
        self.reviewState = ReviewQueueRuntime.makeInitialPublishedState(selectedReviewFilter: reviewFilter)
        self.loadState = .loading
        self.nextDueAt = nil
        self.schedulerSettings = nil
        self.revealedCardId = nil
        self.requestedReviewFilter = reviewFilter
        self.scope = nil
        self.appliedRefreshVersion = nil
        self.resolvedReviewQuery = nil
        self.queueRevision = 0
        self.activeReload = nil
        self.pendingReloadIntent = nil
        self.activeProcessor = nil
        self.nextDueRefreshTask = nil
        self.isStopped = false
    }

    private var canReview: Bool {
        !self.isStopped && self.session.state == .ready
    }

    var presentedCard: Card? {
        guard self.canReview, self.loadState == .loaded else { return nil }
        return currentReviewCard(reviewQueue: self.runtime.effectiveReviewQueue(publishedState: self.reviewState))
    }

    var isAnswerRevealed: Bool {
        self.revealedCardId != nil && self.revealedCardId == self.presentedCard?.cardId
    }

    /// No card is left to show, and the loaded window has no more cards behind it.
    var isQueueExhausted: Bool {
        self.loadState == .loaded
            && self.presentedCard == nil
            && self.runtime.state.hasMoreReviewQueueCards == false
    }

    func start() {
        self.requestReload(intent: .startNewSession)
    }

    func selectReviewFilter(reviewFilter: ReviewFilter) {
        guard self.canReview, reviewFilter != self.requestedReviewFilter else {
            return
        }
        self.requestedReviewFilter = reviewFilter
        self.appliedRefreshVersion = nil
        // Picking the scope already shown, such as the all-cards fallback the iPhone saves after the selected
        // deck was deleted, keeps the card, as on iPhone.
        guard reviewFilter != self.reviewState.selectedReviewFilter else {
            self.requestReload(intent: .keepShownCard)
            return
        }
        self.revealedCardId = nil
        self.requestReload(intent: .startNewSession)
    }

    /// A sync, a return to the foreground or a card coming due; the shown card stays.
    func refreshKeepingShownCard() {
        self.requestReload(intent: .keepShownCard)
    }

    func retry() {
        guard self.canReview else { return }
        self.loadState = .loading
        self.requestReload(intent: .startNewSession)
    }

    /// The session left the signed-in workspace: nothing from this model may be shown or saved again.
    func stop() {
        self.isStopped = true
        self.activeReload?.cancel()
        self.activeProcessor?.cancel()
        self.nextDueRefreshTask?.cancel()
        self.runtime.cancelForAccountDeletion()
    }

    private func withCurrentPresentation(_ action: @escaping @MainActor (Card) -> Void) {
        guard let card = self.presentedCard, let scope, self.appliedRefreshVersion != nil,
              self.session.reviewFilter == self.requestedReviewFilter else { return }
        let revision = self.queueRevision
        let filter = self.requestedReviewFilter
        let revealed = self.revealedCardId
        func stillPresented() -> Bool {
            self.queueRevision == revision && self.revealedCardId == revealed
                && self.requestedReviewFilter == filter && self.session.reviewFilter == filter
                && self.presentedCard == card
        }

        Task { @MainActor in
            do {
                // A hot page can have committed before the session publishes its refresh version.
                let token = try await self.reader.remoteCardRefreshToken(scope: scope)
                guard stillPresented() else { return }
                if token != nil || self.session.reviewRefreshVersion != self.appliedRefreshVersion {
                    await self.reload(intent: .keepShownCard)
                    guard stillPresented() else { return }
                }
                action(card)
            } catch {
                if stillPresented() { self.failReload(error: error) }
            }
        }
    }

    func revealAnswer() {
        guard !self.isAnswerRevealed else { return }
        self.withCurrentPresentation { card in
            self.revealedCardId = card.cardId
            Analytics.track(.reviewCardRevealed)
        }
    }

    func rate(rating: ReviewRating) {
        guard self.isAnswerRevealed else { return }
        self.withCurrentPresentation { card in
            self.enqueueRating(rating: rating, presentedCard: card)
        }
    }

    private func enqueueRating(rating: ReviewRating, presentedCard: Card) {
        guard let scope, let resolvedReviewQuery else { return }

        do {
            self.reviewState = try self.runtime.enqueueReviewSubmission(
                publishedState: self.reviewState,
                workspaceId: scope.workspaceId,
                cardId: presentedCard.cardId,
                rating: rating,
                reviewContext: ReviewSubmissionContext(
                    selectedReviewFilter: resolvedReviewQuery.reviewFilter,
                    reviewQueryDefinition: resolvedReviewQuery.queryDefinition
                ),
                schedulerSettings: self.schedulerSettings
            )
        } catch {
            logWatchReviewFailure(event: "watch_review_enqueue_failed", error: error)
            return
        }
        self.queueRevision += 1
        self.revealedCardId = nil
        self.startProcessorIfNeeded()
    }

    private func startProcessorIfNeeded() {
        guard self.runtime.startReviewProcessorIfNeeded() else {
            return
        }
        self.activeProcessor = Task { @MainActor in
            await self.processPendingSubmissions()
            let shouldRestart = self.runtime.finishReviewProcessor()
            self.activeProcessor = nil
            if shouldRestart && self.canReview {
                self.startProcessorIfNeeded()
            }
        }
    }

    private func processPendingSubmissions() async {
        while self.canReview, let request = self.runtime.dequeuePendingReviewRequest() {
            do {
                guard let scope else { throw CancellationError() }
                _ = try await self.submissionExecutor.submitWatchReview(scope: scope, request: request)
            } catch {
                guard self.canReview else { return }
                Analytics.track(
                    .reviewAnswerFailed(reason: analyticsReviewAnswerFailureReason(error: error)),
                    screen: .review
                )
                logWatchReviewFailure(event: "watch_review_submission_failed", error: error)
                await self.restoreFailedReviewSubmission(request: request, error: error)
                continue
            }
            guard self.canReview else {
                return
            }

            // The rating is already in the local outbox, so the sync can push it.
            Task { @MainActor in
                guard self.canReview else { return }
                await self.session.syncNow()
            }
            // The rated card leaves the window before it stops being pending, so it never shows again.
            await self.reload(intent: .keepShownCard)
            guard self.canReview else {
                return
            }
            self.reviewState = self.runtime.completeReviewSubmission(
                publishedState: self.reviewState,
                request: request,
                validationContext: nil
            )
        }
    }

    private func eligibleSubmissionCard(request: ReviewSubmissionRequest, now: Date) async throws -> Card? {
        guard let scope = self.scope, self.canReview else { throw CancellationError() }
        let version = self.session.reviewRefreshVersion
        let result = try await self.reader.loadSubmissionCard(scope: scope, request: request, now: now)
        let token = try await self.reader.remoteCardRefreshToken(scope: scope)
        try Task.checkCancellation()
        guard self.canReview, self.session.reviewRefreshVersion == version, token == result.refreshToken else {
            throw LocalStoreError.validation("Watch Review changed while checking card \(request.cardId)")
        }
        return result.card
    }

    private func restoreFailedReviewSubmission(request: ReviewSubmissionRequest, error: Error) async {
        var message = Flashcards.errorMessage(error: error)
        var candidate: Card?
        do {
            candidate = try await self.eligibleSubmissionCard(request: request, now: Date())
        } catch {
            logWatchReviewFailure(event: "watch_review_rollback_load_failed", error: error)
            message += "\n\nReload failed: \(Flashcards.errorMessage(error: error))"
        }
        guard self.canReview, self.runtime.ownsReviewSubmission(request) else { return }

        let sameSession = self.requestedReviewFilter == self.session.reviewFilter
            && self.runtime.reviewSubmissionRequestMatchesCurrentSession(
                publishedState: self.reviewState, request: request, validationContext: nil
            )
        self.reviewState = self.runtime.failReviewSubmission(
            publishedState: self.reviewState,
            cardId: request.cardId, transitionId: request.id, message: message,
            eligibleRollbackCard: sameSession ? candidate : nil,
            restorePresentation: self.runtime.state.lastTransitionId == request.id && self.revealedCardId == nil
        )
        // A read that started before the card returned would replace it as the shown card.
        self.queueRevision += 1
        if self.presentedCard?.cardId == request.cardId {
            self.revealedCardId = request.cardId
        }
    }

    private func requestReload(intent: WatchReviewReloadIntent) {
        guard self.canReview else { return }
        Task { @MainActor in
            await self.reload(intent: intent)
        }
    }

    /// A call during a running reload waits for it and one more run after it, so it always sees the
    /// database as of the call.
    private func reload(intent: WatchReviewReloadIntent) async {
        guard self.canReview else { return }
        self.mergePendingReloadIntent(intent: intent)
        if let activeReload = self.activeReload {
            await activeReload.value
            return
        }

        let task = Task { @MainActor in
            while self.canReview, let nextIntent = self.pendingReloadIntent {
                self.pendingReloadIntent = nil
                await self.reloadOnce(intent: nextIntent)
            }
            self.activeReload = nil
        }
        self.activeReload = task
        await task.value
    }

    private func mergePendingReloadIntent(intent: WatchReviewReloadIntent) {
        self.pendingReloadIntent = self.pendingReloadIntent == .startNewSession ? .startNewSession : intent
    }

    private func failReload(error: Error) {
        guard self.canReview else { return }
        logWatchReviewFailure(event: "watch_review_load_failed", error: error)
        self.revealedCardId = nil
        self.loadState = .failed(message: Flashcards.errorMessage(error: error))
    }

    private func reloadOnce(intent: WatchReviewReloadIntent) async {
        let now = Date()
        let revision = self.queueRevision
        let refreshVersion = self.session.reviewRefreshVersion
        let requestedReviewFilter = self.requestedReviewFilter
        let effectiveQueue = self.runtime.effectiveReviewQueue(publishedState: self.reviewState)
        let shownCardId = intent == .keepShownCard ? currentReviewCard(reviewQueue: effectiveQueue)?.cardId : nil
        let nextCardId = intent == .keepShownCard ? nextReviewCard(reviewQueue: effectiveQueue)?.cardId : nil

        let snapshot: WatchReviewSnapshot
        do {
            snapshot = try await self.reader.loadSnapshot(
                request: WatchReviewSnapshotRequest(
                    scope: self.scope,
                    requestedReviewFilter: requestedReviewFilter,
                    keptCardIds: Set([shownCardId, nextCardId].compactMap { $0 }),
                    now: now,
                    seedQueueSize: watchReviewSeedQueueSize
                )
            )
            let token = try await self.reader.remoteCardRefreshToken(scope: snapshot.scope)
            guard self.canReview, !Task.isCancelled, self.session.reviewFilter == self.requestedReviewFilter else { return }
            guard revision == self.queueRevision, requestedReviewFilter == self.requestedReviewFilter,
                  refreshVersion == self.session.reviewRefreshVersion, token == snapshot.remoteCardRefreshToken else {
                self.mergePendingReloadIntent(intent: intent)
                return
            }
        } catch {
            guard revision == self.queueRevision, requestedReviewFilter == self.requestedReviewFilter,
                  refreshVersion == self.session.reviewRefreshVersion, !Task.isCancelled else { return }
            self.failReload(error: error)
            return
        }

        self.apply(snapshot: snapshot, intent: intent, shownCardId: shownCardId, nextCardId: nextCardId, now: now)
    }

    private func apply(
        snapshot: WatchReviewSnapshot,
        intent: WatchReviewReloadIntent,
        shownCardId: String?,
        nextCardId: String?,
        now: Date
    ) {
        let resolvedReviewFilter = snapshot.resolvedReviewQuery.reviewFilter
        // A deck disappearing or returning changes scope. A tag selection normalizing to All does not.
        let deckChanged = if case .deck = self.requestedReviewFilter {
            self.reviewState.selectedReviewFilter != resolvedReviewFilter
        } else {
            false
        }
        let startsNewSession = intent == .startNewSession || deckChanged
        func retainedCard(_ id: String?) -> Card? {
            guard !startsNewSession, let id, !self.reviewState.pendingReviewCardIds.contains(id) else { return nil }
            return snapshot.keptCards[id]
        }
        let validatedShownCard = retainedCard(shownCardId)
        let validatedNextCard = retainedCard(nextCardId)
        // A shown card that left review advances to the prepared next card.
        let preservedShownCard = validatedShownCard ?? validatedNextCard
        let preservedNextCard = validatedShownCard == nil ? nil : validatedNextCard

        let plan = self.runtime.startReviewLoad(
            publishedState: self.reviewState,
            resolvedReviewQuery: snapshot.resolvedReviewQuery,
            workspaceId: snapshot.scope.workspaceId,
            databaseURL: self.databaseURL,
            now: now,
            preservedPresentedReviewCard: preservedShownCard,
            preservedNextReviewCard: preservedNextCard
        )
        self.runtime.startReviewCountsLoad(request: plan.countsRequest)
        guard let headLoadedState = self.runtime.applyReviewHeadLoadSuccess(
            publishedState: plan.publishedState,
            reviewHeadState: snapshot.reviewHead,
            preparedNextReviewCard: preservedNextCard,
            requestId: plan.headRequest.requestId,
            sourceVersion: plan.headRequest.sourceVersion
        ), let loadedState = self.runtime.applyReviewCountsLoadSuccess(
            publishedState: headLoadedState,
            reviewCounts: snapshot.reviewCounts,
            requestId: plan.countsRequest.requestId,
            sourceVersion: plan.countsRequest.sourceVersion
        ) else {
            // Only a cancelled reload is refused.
            return
        }

        if startsNewSession || shownCardId != loadedState.presentedReviewCard?.cardId {
            self.queueRevision += 1
            self.revealedCardId = nil
        }
        self.scope = snapshot.scope
        self.appliedRefreshVersion = self.session.reviewRefreshVersion
        self.resolvedReviewQuery = snapshot.resolvedReviewQuery
        self.schedulerSettings = snapshot.schedulerSettings
        self.nextDueAt = snapshot.nextDueAt
        self.reviewState = loadedState
        self.loadState = .loaded
        self.scheduleNextDueRefresh(nextDueAt: snapshot.nextDueAt)
        if let token = snapshot.remoteCardRefreshToken {
            do {
                try self.session.finishRemoteCardRefresh(workspaceId: snapshot.scope.workspaceId, token: token)
            } catch {
                logWatchReviewFailure(event: "watch_review_refresh_acknowledgement_failed", error: error)
            }
        }
    }

    /// One timer at the next due time rereads the window, so a card rated "Again" returns.
    private func scheduleNextDueRefresh(nextDueAt: Date?) {
        self.nextDueRefreshTask?.cancel()
        guard let nextDueAt else {
            self.nextDueRefreshTask = nil
            return
        }
        self.nextDueRefreshTask = Task { @MainActor in
            do {
                try await Task.sleep(for: .seconds(max(nextDueAt.timeIntervalSinceNow, 0) + 1))
            } catch {
                return
            }
            self.refreshKeepingShownCard()
        }
    }
}

private func logWatchReviewFailure(event: String, error: Error) {
    watchReviewLogger.error(
        "event=\(event, privacy: .public) error=\(Flashcards.errorMessage(error: error), privacy: .public) errorType=\(String(reflecting: type(of: error)), privacy: .public)"
    )
}
