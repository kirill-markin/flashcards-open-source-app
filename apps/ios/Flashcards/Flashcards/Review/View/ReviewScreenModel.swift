import CoreGraphics
import Foundation
import Observation

enum ReviewCardSide {
    case question
    case answer
}

struct ReviewCardScrollOffset {
    let cardId: String
    let y: CGFloat
}

struct ReviewPresentationKey: Hashable, Sendable {
    let scope: ReviewStudyScope
    let mode: AnalyticsReviewMode
    let cardId: String
    let presentationId: String
    let generation: UUID
}

extension ReviewTimingPreferences {
    var practiceDelays: PracticeSession.Delays {
        PracticeSession.Delays(
            practiceAgainSeconds: self.practiceAgainSeconds, practiceHardSeconds: self.practiceHardSeconds,
            practiceGoodSeconds: self.practiceGoodSeconds, practiceEasySeconds: self.practiceEasySeconds,
            practiceLaterSeconds: self.practiceLaterSeconds
        )
    }
}

@MainActor
@Observable
final class ReviewScreenModel {
    private(set) var mode: AnalyticsReviewMode = .review
    private(set) var practiceSession: PracticeSession?
    private var practiceScope: ReviewStudyScope?
    private var practiceSourceVersion: Int?
    private var generation = UUID()
    private var scheduledPresentationId: UUID?
    @ObservationIgnored private var practiceRefillTask: Task<Void, Never>?
    @ObservationIgnored private var visiblePracticeId: String?
    @ObservationIgnored var visibleReveal: (key: ReviewPresentationKey, state: PreparedReviewRevealState)?
    private(set) var isAnswerVisible: Bool = false
    private(set) var widgetAnswerScrollRequest: UUID? = nil
    var lastPresentedReviewCardId: String? = nil
    var lastPresentedReviewWorkspaceId: String? = nil
    /// The filter and reset revision this state was last reset for, so a change made while
    /// Review was off screen still resets it when Review is recreated.
    var presentedReviewFilter: ReviewFilter? = nil
    var presentedReviewPresentationResetRevision: Int? = nil
    let reviewWindow = ReviewPreparedWindow()
    let practiceWindow = ReviewPreparedWindow()

    var preparedWindow: ReviewPreparedWindow { self.mode == .review ? self.reviewWindow : self.practiceWindow }
    var preparedImageCache: ReviewPreparedImageCache { self.preparedWindow.images }
    /// Written on every scroll frame, so it stays out of observation.
    @ObservationIgnored var cardScrollOffset: ReviewCardScrollOffset? = nil

    func presentWidgetCard(
        card: Card,
        reviewFilter: ReviewFilter,
        resetRevision: Int,
        initialSide: ReviewCardSide
    ) -> Bool {
        if self.mode == .practice {
            self.endPractice(reason: .modeChanged)
            self.mode = .review
            self.endPresentation()
        }
        if initialSide == .question
            || self.lastPresentedReviewCardId != card.cardId
            || self.lastPresentedReviewWorkspaceId != card.workspaceId
            || self.presentedReviewFilter != reviewFilter
            || self.presentedReviewPresentationResetRevision != resetRevision {
            self.endPresentation()
        }

        self.scheduledPresentationId = nil
        self.lastPresentedReviewCardId = card.cardId
        self.lastPresentedReviewWorkspaceId = card.workspaceId
        self.presentedReviewFilter = reviewFilter
        self.presentedReviewPresentationResetRevision = resetRevision
        guard initialSide == .answer else { return false }

        let didRevealAnswer = self.isAnswerVisible == false
        self.isAnswerVisible = true
        self.cardScrollOffset = nil
        self.widgetAnswerScrollRequest = UUID()
        return didRevealAnswer
    }

    func consumeWidgetAnswerScrollRequest(_ request: UUID, cardId: String) -> Bool {
        guard self.widgetAnswerScrollRequest == request, self.lastPresentedReviewCardId == cardId else {
            return false
        }
        self.widgetAnswerScrollRequest = nil
        return true
    }

    func reconcileReviewPresentation(in store: FlashcardsStore) {
        guard self.mode == .review else { return }
        guard let card = store.presentedReviewCard else {
            guard !store.isReviewHeadLoading, !store.isReviewQueueChunkLoading,
                  self.lastPresentedReviewCardId != nil else { return }
            self.endPresentation()
            return
        }

        if let previous = self.lastPresentedReviewCardId, previous != card.cardId {
            let migrated = self.lastPresentedReviewWorkspaceId.map { source in
                source != card.workspaceId && forkedCardIdForWorkspace(
                    sourceWorkspaceId: source, destinationWorkspaceId: card.workspaceId, sourceCardId: previous
                ) == card.cardId
            } ?? false
            if !migrated { self.endPresentation() }
        } else if let scheduledPresentationId, scheduledPresentationId != store.reviewRuntime.scheduledPresentation?.id {
            self.endPresentation()
        }
        self.scheduledPresentationId = store.reviewRuntime.scheduledPresentation?.id
        self.lastPresentedReviewCardId = card.cardId
        self.lastPresentedReviewWorkspaceId = card.workspaceId
    }

    func presentedCard(in store: FlashcardsStore) -> Card? {
        if self.mode == .review { return store.presentedReviewCard }
        guard self.practiceScope == store.reviewStudyScope else { return nil }
        return self.practiceSession?.current?.card
    }

    func presentedQueue(in store: FlashcardsStore) -> [Card] {
        if self.mode == .review { return store.effectiveReviewQueue }
        guard self.practiceScope == store.reviewStudyScope, let session = self.practiceSession else { return [] }
        return [session.current?.card, session.prepared?.card].compactMap { $0 }
    }

    func presentationKey(in store: FlashcardsStore) -> ReviewPresentationKey? {
        guard let scope = store.reviewStudyScope, let card = self.presentedCard(in: store),
              card.workspaceId == scope.workspaceId, card.isReviewable else { return nil }
        if self.mode == .review, let scheduledPresentationId, self.lastPresentedReviewCardId == card.cardId,
           scheduledPresentationId != store.reviewRuntime.scheduledPresentation?.id { return nil }
        let id = self.mode == .practice ? self.practiceSession?.current?.id : nil
        return ReviewPresentationKey(
            scope: scope, mode: self.mode, cardId: card.cardId,
            presentationId: id ?? self.generation.uuidString, generation: self.generation
        )
    }

    func prepareMode(_ mode: AnalyticsReviewMode, in store: FlashcardsStore) {
        guard let scope = store.reviewStudyScope else { return }
        switch mode {
        case .practice:
            self.preparePractice(in: store)
        case .review:
            self.reviewWindow.prepare(
                cards: Array(store.effectiveReviewQueue.prefix(reviewSeedQueueSize)), policy: .review(store.schedulerSettings),
                scope: scope, store: store, seed: []
            )
        }
    }

    func preparePractice(in store: FlashcardsStore) {
        guard let scope = store.reviewStudyScope, let query = store.reviewRuntime.state.resolvedReviewQuery,
              scope.filter == query.reviewFilter else { return }
        if self.practiceScope?.sessionId != scope.sessionId || self.practiceScope?.sharesWorkspace(with: scope) != true {
            self.endPractice(reason: .scopeChanged)
            if self.mode == .practice { self.endPresentation() }
            self.practiceSession = PracticeSession(workspaceId: scope.workspaceId, resolvedReviewQuery: query)
        } else if self.practiceSourceVersion != store.localReadVersion || self.practiceSession?.resolvedReviewQuery != query {
            // A tag filter can normalize to All without starting a new session.
            self.practiceRefillTask?.cancel()
            self.practiceRefillTask = nil
            self.practiceSession?.invalidateCandidates(resolvedReviewQuery: query)
        }
        self.practiceScope = scope
        self.practiceSourceVersion = store.localReadVersion
        self.warmPractice(in: store, seed: [])
        self.refillPracticeIfNeeded(in: store)
    }

    func commitMode(_ mode: AnalyticsReviewMode, in store: FlashcardsStore) {
        guard mode != self.mode else { return }
        self.prepareMode(mode, in: store)
        if mode == .review { self.endPractice(reason: .modeChanged) }
        store.reviewRuntime.state.lastTransitionId = nil
        self.endPresentation()
        self.mode = mode
    }

    func endPractice(reason: AnalyticsPracticeEndReason) {
        self.practiceRefillTask?.cancel()
        self.practiceRefillTask = nil
        self.practiceScope = nil
        self.practiceSourceVersion = nil
        self.practiceSession = nil
        self.practiceWindow.clear()
        if self.visiblePracticeId != nil {
            Analytics.track(.practiceEnded(reason: reason), screen: .review)
            self.visiblePracticeId = nil
        }
    }

    func ownsInput(_ key: ReviewPresentationKey, in store: FlashcardsStore) -> Bool {
        guard key == self.presentationKey(in: store) else { return false }
        if key.mode == .review { return !store.isReviewPending(cardId: key.cardId) }
        return self.practiceSourceIsCurrent(in: store) && self.practiceSession?.isRevalidating == false
    }

    private func practiceSourceIsCurrent(in store: FlashcardsStore) -> Bool {
        self.practiceSourceVersion == store.localReadVersion
            && self.practiceSession?.resolvedReviewQuery == store.reviewRuntime.state.resolvedReviewQuery
    }

    func currentPracticeSession(in store: FlashcardsStore) -> PracticeSession? {
        guard self.practiceScope == store.reviewStudyScope, self.practiceSourceIsCurrent(in: store) else { return nil }
        return self.practiceSession
    }

    func recordVisibleQuestion(_ key: ReviewPresentationKey, at now: Date, in store: FlashcardsStore) {
        guard key.mode == .practice, self.ownsInput(key, in: store), self.visiblePracticeId != key.presentationId else { return }
        self.practiceSession?.recordFirstVisibility(at: now)
        guard let current = self.practiceSession?.current else { return }
        if self.visiblePracticeId == nil { Analytics.track(.practiceStarted, screen: .review) }
        self.visiblePracticeId = current.id
        Analytics.track(.practiceCardShown(shownEarly: current.wasEarly), screen: .review)
    }

    func revealAnswer(for key: ReviewPresentationKey, in store: FlashcardsStore) {
        guard self.ownsInput(key, in: store), !self.isAnswerVisible else { return }
        if self.mode == .review {
            store.reviewRuntime.state.lastTransitionId = nil
            self.isAnswerVisible = true
            Analytics.track(.reviewCardRevealed)
        } else {
            self.recordVisibleQuestion(key, at: Date(), in: store)
            guard let current = self.practiceSession?.current else { return }
            self.isAnswerVisible = true
            Analytics.track(.practiceCardRevealed(shownEarly: current.wasEarly), screen: .review)
        }
    }

    func canPerform(_ action: PracticeSession.Action, for key: ReviewPresentationKey, in store: FlashcardsStore) -> Bool {
        guard self.ownsInput(key, in: store) else { return false }
        switch action {
        case .later: return !self.isAnswerVisible && store.reviewTiming.reviewLaterEnabled
        case .grade: return self.isAnswerVisible
        }
    }

    @discardableResult
    func perform(_ action: PracticeSession.Action, for key: ReviewPresentationKey, in store: FlashcardsStore) throws -> Bool {
        guard self.canPerform(action, for: key, in: store) else { return false }
        let now = Date()
        if self.mode == .practice {
            self.recordVisibleQuestion(key, at: now, in: store)
            return try self.advancePractice(action, for: key, at: now, in: store)
        }

        switch action {
        case .grade(let rating):
            try store.enqueueReviewSubmission(cardId: key.cardId, rating: rating)
        case .later:
            guard let card = store.presentedReviewCard, let query = store.reviewRuntime.state.resolvedReviewQuery else {
                return false
            }
            try store.enqueueReviewModeAction(
                .deferReview(card: card, occurredAt: now, delaySeconds: store.reviewTiming.reviewLaterDelaySeconds),
                query: query
            )
        }
        self.endPresentation()
        self.prepareMode(.review, in: store)
        return true
    }

    private func advancePractice(
        _ action: PracticeSession.Action, for key: ReviewPresentationKey, at now: Date, in store: FlashcardsStore
    ) throws -> Bool {
        let delays = store.reviewTiming.practiceDelays
        let seconds = delays.seconds(for: action)
        guard ReviewTimingPreferences.validSeconds.contains(seconds) else {
            throw LocalStoreError.validation("Invalid Practice delay \(seconds)")
        }
        guard let before = self.practiceSession else { return false }
        var session = before
        guard let tap = session.advance(
            presentationId: key.presentationId, action: action, delays: delays, now: now
        ) else { return false }
        let nextGeneration = UUID()
        switch tap.action {
        case .later:
            Analytics.track(.reviewDeferred(mode: .practice, delaySeconds: tap.delaySeconds), screen: .review)
        case .grade(let rating):
            guard let sessionId = UUID(uuidString: session.sessionId) else {
                throw LocalStoreError.validation("Invalid practice session ID \(session.sessionId)")
            }
            let timeZone = TimeZone.current
            let millis = epochMillis(date: tap.occurredAt)
            let attempt = LocalPracticeAttempt(
                attemptId: UUID(), cardId: tap.presentation.card.cardId, sessionId: sessionId,
                rating: rating, answeredAtClientMillis: millis, timeZone: timeZone.identifier,
                answeredLocalDate: progressLocalDateStringForStore(
                    date: Date(timeIntervalSince1970: Double(millis) / 1_000),
                    calendar: makeProgressStoreCalendar(timeZone: timeZone)
                ),
                delaySeconds: tap.delaySeconds, shownEarly: tap.presentation.wasEarly
            )
            try store.enqueueReviewModeAction(.practice(attempt), query: session.resolvedReviewQuery) { [weak self] in
                try await self?.restorePractice(before, generation: nextGeneration, in: store)
            }
        }
        self.resetPresentation(generation: nextGeneration)
        self.practiceSession = session
        self.warmPractice(in: store, seed: [])
        self.refillPracticeIfNeeded(in: store)
        return true
    }

    private func restorePractice(_ before: PracticeSession, generation: UUID, in store: FlashcardsStore) async throws {
        guard let scope = self.practiceScope, self.generation == generation, !self.isAnswerVisible,
              let query = store.reviewRuntime.state.resolvedReviewQuery else { return }
        let version = store.localReadVersion
        var restored = before
        restored.invalidateCandidates(resolvedReviewQuery: query)
        let page = try await restored.loadPage(databaseURL: scope.databaseURL, limit: reviewSeedQueueSize)
        guard self.mode == .practice, scope == store.reviewStudyScope, self.practiceScope == scope,
              self.generation == generation, !self.isAnswerVisible,
              store.localReadVersion == version, store.reviewRuntime.state.resolvedReviewQuery == query,
              restored.apply(page: page, now: Date()),
              restored.current?.id == before.current?.id else { return }
        self.practiceRefillTask?.cancel()
        self.practiceRefillTask = nil
        self.endPresentation()
        self.practiceSession = restored
        self.practiceSourceVersion = version
        self.warmPractice(in: store, seed: [])
        self.refillPracticeIfNeeded(in: store)
    }

    private func warmPractice(in store: FlashcardsStore, seed: [PreparedReviewRevealStatePreparation]) {
        guard let session = self.practiceSession, !session.isRevalidating, let scope = self.practiceScope else { return }
        self.practiceWindow.prepare(
            cards: session.preparationCards,
            policy: .practice(store.reviewTiming.practiceDelays), scope: scope, store: store, seed: seed
        )
    }

    private func refillPracticeIfNeeded(in store: FlashcardsStore) {
        guard self.practiceRefillTask == nil, self.practiceSession?.needsRefill == true,
              let scope = self.practiceScope else { return }
        self.practiceRefillTask = Task { @MainActor in
            defer { if !Task.isCancelled { self.practiceRefillTask = nil } }
            do {
                while let snapshot = self.practiceSession, snapshot.needsRefill {
                    let page = try await snapshot.loadPage(databaseURL: scope.databaseURL, limit: reviewSeedQueueSize)
                    guard !Task.isCancelled, store.reviewStudyScope == scope else { return }
                    guard self.practiceSourceIsCurrent(in: store) else {
                        self.preparePractice(in: store)
                        return
                    }
                    let seed = await self.practiceWindow.prepareMissing(
                        cards: page.preparationCards, policy: .practice(store.reviewTiming.practiceDelays), scope: scope
                    )
                    guard !Task.isCancelled, store.reviewStudyScope == scope else { return }
                    guard self.practiceSourceIsCurrent(in: store) else {
                        self.preparePractice(in: store)
                        return
                    }
                    guard var updated = self.practiceSession, updated.apply(page: page, now: Date()) else { continue }
                    // A tap already owns the gap while a sparse scan finds its next presentation.
                    if self.mode == .practice, let previousId = self.practiceSession?.current?.id,
                       updated.current?.id != previousId {
                        self.endPresentation()
                    }
                    self.practiceSession = updated
                    self.warmPractice(in: store, seed: seed)
                    if self.practiceSession?.isEmpty == true, self.visiblePracticeId != nil {
                        Analytics.track(.practiceEnded(reason: .noActiveCards), screen: .review)
                        self.visiblePracticeId = nil
                    }
                }
            } catch {
                guard !Task.isCancelled, store.reviewStudyScope == scope else { return }
                store.presentTechnicalError(error)
            }
        }
    }

    func endPresentation() {
        self.resetPresentation(generation: UUID())
    }

    private func resetPresentation(generation: UUID) {
        self.generation = generation
        self.visibleReveal = nil
        self.scheduledPresentationId = nil
        self.lastPresentedReviewCardId = nil
        self.lastPresentedReviewWorkspaceId = nil
        self.isAnswerVisible = false
        self.cardScrollOffset = nil
        self.widgetAnswerScrollRequest = nil
    }
}
