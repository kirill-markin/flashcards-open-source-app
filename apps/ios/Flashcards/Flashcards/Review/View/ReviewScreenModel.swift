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

// A local or synced deletion invalidates Review before the rebuilt snapshot is published.
private struct PracticeSourceVersion: Equatable {
    let localReadVersion: Int
    let practiceSourceVersion: Int

    @MainActor
    init(store: FlashcardsStore) {
        self.localReadVersion = store.localReadVersion
        self.practiceSourceVersion = store.reviewRuntime.state.practiceSourceVersion
    }
}

struct ReviewTagReadKey: Equatable {
    let source: LibraryReadSource
    let localReadVersion: Int
}

extension FlashcardsStore {
    var reviewTagReadKey: ReviewTagReadKey {
        ReviewTagReadKey(source: self.libraryReadSource, localReadVersion: self.localReadVersion)
    }
}

private extension FlashcardsStore {
    // Review can still hold pre-sync spellings or be resolving the published tags to All.
    var practiceQuery: ResolvedReviewQuery? {
        guard let query = self.reviewRuntime.state.resolvedReviewQuery else { return nil }
        return self.selectedReviewFilter.studyTagQuery ?? query
    }
}

@MainActor
@Observable
final class ReviewScreenModel {
    private var loadedTags: (key: ReviewTagReadKey, summaries: [WorkspaceTagSummary])?
    private(set) var failedTagRead: ReviewTagReadKey?
    private(set) var mode: AnalyticsReviewMode = .review
    private(set) var practiceSession: PracticeSession?
    private var practiceScope: ReviewStudyScope?
    private var practiceSourceVersion: PracticeSourceVersion?
    private var generation = UUID()
    private var loadedTarget: StudyUndoTarget?
    private(set) var undoInFlight: StudyUndoTarget?
    private(set) var undoFailure: ReviewSubmissionFailure?
    private var undoFailureScope: ReviewStudyScope?
    @ObservationIgnored private var practiceRecoveries: [PracticeSession.TurnRecovery] = []
    // A failed tap can restore a session snapshot taken before earlier writes completed.
    @ObservationIgnored private var savedPracticeTurns: [PracticeSession.TurnRecovery] = []
    private var scheduledPresentationId: UUID?
    @ObservationIgnored private var practiceRefillTask: Task<Void, Never>?
    @ObservationIgnored private var visiblePracticeId: String?
    @ObservationIgnored private var undoReveal: (target: StudyUndoTarget, state: PreparedReviewRevealState)?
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

    func tagSummaries(in store: FlashcardsStore) -> [WorkspaceTagSummary]? {
        guard let loadedTags, loadedTags.key.source == store.libraryReadSource else { return nil }
        return loadedTags.summaries
    }

    func refreshTags(in store: FlashcardsStore) async {
        let key = store.reviewTagReadKey
        guard !Task.isCancelled, self.loadedTags?.key != key else { return }
        self.failedTagRead = nil
        if self.loadedTags?.key.source != key.source { self.loadedTags = nil }

        do {
            let database = try requireLocalDatabase(database: store.database)
            let workspaceId = try requireWorkspaceId(workspace: store.workspace)
            let summary = try await loadLibraryTagsSummaryInBackground(
                databaseURL: database.databaseURL, workspaceId: workspaceId
            )
            guard !Task.isCancelled, store.reviewTagReadKey == key else { return }
            self.loadedTags = (key: key, summaries: summary.tags)
        } catch {
            guard !Task.isCancelled, store.reviewTagReadKey == key else { return }
            self.failedTagRead = key
            store.presentTechnicalError(error)
        }
    }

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
        guard let scope = store.reviewStudyScope, let query = store.practiceQuery,
              scope.filter == query.reviewFilter else { return }
        if self.practiceScope?.sharesSession(with: scope) != true {
            self.endPractice(reason: .scopeChanged)
            if self.mode == .practice { self.endPresentation() }
            self.practiceSession = PracticeSession(workspaceId: scope.workspaceId, resolvedReviewQuery: query)
        } else if !self.practiceSourceIsCurrent(in: store) {
            // A tag filter can normalize to All without starting a new session.
            self.refreshPracticeCandidates(query: query, in: store)
        }
        self.practiceScope = scope
        self.practiceSourceVersion = PracticeSourceVersion(store: store)
        if self.practiceSession?.isRevalidating == false {
            self.warmPractice(in: store, seed: [])
        }
        self.refillPracticeIfNeeded(in: store)
    }

    private func refreshPracticeCandidates(query: ResolvedReviewQuery, in store: FlashcardsStore) {
        self.practiceRefillTask?.cancel()
        self.practiceRefillTask = nil
        if !self.practiceSourceIsCurrent(in: store) {
            self.practiceSession?.invalidateCandidates(resolvedReviewQuery: query)
        }
    }

    func commitMode(_ mode: AnalyticsReviewMode, in store: FlashcardsStore) {
        guard mode != self.mode else { return }
        self.prepareMode(mode, in: store)
        if mode == .review {
            store.restoredStudyCards[.practice] = nil
            self.endPractice(reason: .modeChanged)
        }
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
        self.practiceRecoveries.removeAll()
        self.savedPracticeTurns.removeAll()
        self.practiceWindow.clear()
        if self.visiblePracticeId != nil {
            Analytics.track(.practiceEnded(reason: reason), screen: .review)
            self.visiblePracticeId = nil
        }
    }

    func ownsInput(_ key: ReviewPresentationKey, in store: FlashcardsStore) -> Bool {
        guard self.undoInFlight == nil, key == self.presentationKey(in: store) else { return false }
        if key.mode == .review { return !store.isReviewPending(cardId: key.cardId) }
        return self.practiceSourceIsCurrent(in: store) && self.practiceSession?.isRevalidating == false
    }

    private func practiceSourceIsCurrent(in store: FlashcardsStore) -> Bool {
        self.practiceSourceVersion == PracticeSourceVersion(store: store)
            && self.practiceSession?.resolvedReviewQuery == store.practiceQuery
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

    func hideAnswer(for key: ReviewPresentationKey, in store: FlashcardsStore) -> Bool {
        guard self.isAnswerVisible, key == self.presentationKey(in: store) else { return false }
        self.isAnswerVisible = false
        self.cardScrollOffset = nil
        self.widgetAnswerScrollRequest = nil
        return true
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
                card: card, actionId: UUID(), tap: .reviewLater(delaySeconds: store.reviewTiming.reviewLaterDelaySeconds),
                occurredAt: now, query: query, didSavePractice: { _ in }, rollbackPractice: { _ in }
            )
        }
        self.rememberStudyPresentation(key, in: store)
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
        guard let sessionId = UUID(uuidString: session.sessionId) else {
            throw LocalStoreError.validation("Invalid practice session ID \(session.sessionId)")
        }
        let actionId = UUID()
        let studyTap: StudyTap
        switch tap.action {
        case .later:
            studyTap = .practiceLater(sessionId: sessionId, delaySeconds: tap.delaySeconds)
        case .grade(let rating):
            let timeZone = TimeZone.current
            let millis = try studyTimestamp(formatIsoTimestamp(date: tap.occurredAt))
            studyTap = .practiceRating(LocalPracticeAttempt(
                attemptId: actionId, cardId: tap.presentation.card.cardId, sessionId: sessionId,
                rating: rating, answeredAtClientMillis: millis, timeZone: timeZone.identifier,
                answeredLocalDate: progressLocalDateStringForStore(
                    date: Date(timeIntervalSince1970: Double(millis) / 1_000),
                    calendar: makeProgressStoreCalendar(timeZone: timeZone)
                ),
                delaySeconds: tap.delaySeconds, shownEarly: tap.presentation.wasEarly
            ))
        }
        try store.enqueueReviewModeAction(
            card: tap.presentation.card, actionId: actionId, tap: studyTap, occurredAt: tap.occurredAt,
            query: session.resolvedReviewQuery, didSavePractice: { [weak self] operationId in
                self?.rememberSavedPracticeTurn(operationId)
            }
        ) { [weak self] pin in
            try await self?.restorePractice(
                before, scope: key.scope, operationId: actionId.uuidString.lowercased(),
                generation: nextGeneration, pin: pin, in: store
            )
        }
        self.rememberStudyPresentation(key, in: store)
        self.practiceRecoveries.append(before.recovery(operationId: actionId, cardId: key.cardId))
        self.resetPresentation(generation: nextGeneration)
        self.practiceSession = session
        self.warmPractice(in: store, seed: [])
        self.refillPracticeIfNeeded(in: store)
        return true
    }

    private func rememberSavedPracticeTurn(_ operationId: String) {
        guard let turn = self.practiceRecoveries.last(where: { $0.operationId == operationId }) else { return }
        self.savedPracticeTurns.append(turn)
        if self.savedPracticeTurns.count > 20 { self.savedPracticeTurns.removeFirst() }
    }

    private func restorePractice(
        _ before: PracticeSession, scope: ReviewStudyScope, operationId: String,
        generation: UUID, pin: RestoredStudyCard?, in store: FlashcardsStore
    ) async throws {
        var canRestorePresentation: Bool {
            self.mode == .practice && self.practiceScope == scope && store.reviewStudyScope == scope
                && self.generation == generation && !self.isAnswerVisible
                && self.practiceSession?.sessionId == before.sessionId
                && self.practiceSession?.recoveryRevision == before.recoveryRevision
        }
        var restoredPresentation = false
        defer {
            if !restoredPresentation, self.practiceSession?.sessionId == before.sessionId,
               let live = store.reviewStudyScope, live.sessionId == scope.sessionId, live.sharesWorkspace(with: scope) {
                let current = self.practiceSession?.current?.id
                self.practiceRefillTask?.cancel()
                self.practiceRefillTask = nil
                self.practiceSession?.reverseFailedTurn(operationId, turns: &self.practiceRecoveries)
                if current != self.practiceSession?.current?.id { self.endPresentation() }
                self.preparePractice(in: store)
            }
            self.practiceRecoveries.removeAll { $0.operationId == operationId }
        }
        guard canRestorePresentation, let query = store.practiceQuery else { return }
        let version = PracticeSourceVersion(store: store)
        var restored = before
        restored.invalidateCandidates(resolvedReviewQuery: query)
        let page = try await restored.loadPage(databaseURL: scope.databaseURL, limit: reviewSeedQueueSize)
        guard canRestorePresentation, PracticeSourceVersion(store: store) == version,
              store.practiceQuery == query,
              restored.apply(page: page, now: Date()),
              restored.current?.id == before.current?.id else { return }
        self.practiceRefillTask?.cancel()
        self.practiceRefillTask = nil
        self.endPresentation()
        if let pin, pin.scope == scope { store.restoredStudyCards[.practice] = pin }
        self.practiceSession = restored
        restoredPresentation = true
        self.practiceSourceVersion = version
        self.warmPractice(in: store, seed: [])
        self.refillPracticeIfNeeded(in: store)
    }

    private func warmPractice(in store: FlashcardsStore, seed: [PreparedReviewRevealStatePreparation]) {
        guard let session = self.practiceSession, let scope = self.practiceScope else { return }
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
                        store.restoredStudyCards[.practice] = nil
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

extension ReviewScreenModel {
    private func rememberStudyPresentation(_ key: ReviewPresentationKey, in store: FlashcardsStore) {
        self.loadedTarget = store.activeStudyTarget
        self.undoReveal = nil
        if let target = self.loadedTarget, let visible = self.visibleReveal, visible.key == key,
           visible.state.reviewAnswerOptionsErrorMessage == nil {
            self.undoReveal = (target, visible.state)
        }
    }

    func undoTarget(in store: FlashcardsStore) -> StudyUndoTarget? {
        guard let scope = store.reviewStudyScope else { return nil }
        if let pending = store.activeStudyTarget { return pending }
        guard let target = self.loadedTarget, store.matchesUndoScope(target.scope) else { return nil }
        return StudyUndoTarget(scope: scope, actionId: target.actionId)
    }

    func observeStudyHistory(in store: FlashcardsStore) async {
        let key = store.studyHistoryKey
        guard let scope = key.scope, scope.installationId != nil else {
            self.loadedTarget = nil
            return
        }
        if self.undoFailureScope?.sharesWorkspace(with: scope) != true { self.dismissUndoFailure() }
        if self.undoReveal?.target.scope.sharesWorkspace(with: scope) != true { self.undoReveal = nil }
        if let pending = key.pending {
            self.loadedTarget = pending
            return
        }
        do {
            let owner = try store.reviewActionOwner()
            while !Task.isCancelled {
                let pins = store.restoredStudyCards.values.filter { $0.scope == scope }
                let sessionId = self.practiceSession?.sessionId
                let history = try await loadStudyHistory(
                    databaseURL: scope.databaseURL, owner: owner.scope, pins: pins, turns: self.practiceRecoveries
                )
                guard !Task.isCancelled, store.studyHistoryKey == key else { return }
                for pin in pins where history.rejected.contains(pin.operationId.uuidString.lowercased()) {
                    guard pin.operationId == store.restoredStudyCards[pin.mode]?.operationId else { continue }
                    store.restoredStudyCards[pin.mode] = nil
                    if pin.mode == .review { store.restartReviewLoadKeepingShownCard(now: Date()) }
                }
                if sessionId == self.practiceSession?.sessionId, self.practiceScope == scope, !history.settled.isEmpty {
                    if !history.rejected.isDisjoint(with: history.settled) {
                        let current = self.practiceSession?.current?.id
                        self.practiceRefillTask?.cancel()
                        self.practiceRefillTask = nil
                        self.savedPracticeTurns.removeAll { history.rejected.contains($0.operationId) }
                        self.practiceSession?.reverseRejectedTurns(self.practiceRecoveries, rejected: history.rejected)
                        if current != self.practiceSession?.current?.id { self.endPresentation() }
                        self.preparePractice(in: store)
                    }
                    self.practiceRecoveries.removeAll { history.settled.contains($0.operationId) }
                }
                if store.currentStudyRejections == nil, let issues = history.issues {
                    store.studyRejections = (scope, issues)
                }
                let top = history.top
                self.loadedTarget = top.map { StudyUndoTarget(scope: scope, actionId: $0.actionId) }
                guard let top else { return }
                let expiration = try studyTimestamp(top.occurredAt) + 86_400_000
                try await Task.sleep(for: .milliseconds(max(1, expiration - epochMillis(date: Date()))))
            }
        } catch {
            guard !Task.isCancelled, store.studyHistoryKey == key else { return }
            self.loadedTarget = nil
            self.reportUndoFailure(error, scope: scope)
        }
    }

    func undo(_ target: StudyUndoTarget, in store: FlashcardsStore) {
        guard self.undoInFlight == nil, !self.isAnswerVisible, store.matchesUndoScope(target.scope) else { return }
        guard target.actionId == self.undoTarget(in: store)?.actionId else {
            self.reportUndoFailure(
                LocalStoreError.validation("Study target changed before Undo \(target.actionId)"), scope: target.scope
            )
            return
        }
        self.undoInFlight = target
        store.savedReviewPromptOpportunity = nil
        let now = Date()
        let mode = self.mode
        let pending = store.reviewRuntime.state.activeReviewProcessorTask
        Task { @MainActor in
            defer {
                self.undoInFlight = nil
                store.studyHistoryVersion += 1
            }
            await pending?.value
            guard store.reviewStudyScope?.sharesWorkspace(with: target.scope) == true else { return }
            do {
                guard store.matchesUndoScope(target.scope), self.mode == mode else {
                    throw LocalStoreError.validation("Study selection changed before Undo \(target.actionId)")
                }
                try store.assertLocalOutboxMutationAllowedDuringPendingGuestUpgrade()
                guard let executor = store.dependencies.reviewSubmissionExecutor as? any ReviewModeSubmissionExecuting else {
                    throw store.reviewRuntime.reviewSubmissionExecutorUnavailableError()
                }
                let owner = try store.reviewActionOwner()
                let change = try await executor.undoStudy(owner: owner, target: target.actionId, now: now)
                guard let query = change.restoredQuery else {
                    throw LocalStoreError.validation("Missing study filter for Undo \(target.actionId)")
                }
                guard store.reviewStudyScope?.sharesWorkspace(with: target.scope) == true else { return }
                store.triggerReviewActionSync(now: now)
                self.loadedTarget = nil
                guard store.matchesUndoScope(target.scope), self.mode == mode else {
                    store.restartReviewLoadKeepingShownCard(now: now)
                    throw LocalStoreError.validation("Study selection changed while restoring \(target.actionId)")
                }
                try store.restoreStudyQueue(change: change, query: query, owner: owner, now: now)
                self.presentRestoredCard(change, query: query, in: store)
            } catch {
                guard store.reviewStudyScope?.sharesWorkspace(with: target.scope) == true else { return }
                self.loadedTarget = nil
                self.reportUndoFailure(error, scope: target.scope)
            }
        }
    }

    private func presentRestoredCard(_ change: StudyChange, query: ResolvedReviewQuery, in store: FlashcardsStore) {
        let seed: [PreparedReviewRevealStatePreparation]
        if let cached = self.undoReveal, cached.target.actionId == change.entry.actionId,
           store.reviewStudyScope?.sharesWorkspace(with: cached.target.scope) == true, cached.state.card == change.card {
            seed = [PreparedReviewRevealStatePreparation(state: cached.state, technicalError: nil)]
        } else {
            seed = []
        }
        self.undoReveal = nil
        self.endPresentation()
        self.presentedReviewFilter = query.reviewFilter
        self.presentedReviewPresentationResetRevision = store.reviewPresentationResetRevision
        if change.entry.payload.kind.isReview {
            self.endPractice(reason: .modeChanged)
            self.mode = .review
            self.reconcileReviewPresentation(in: store)
            if let scope = store.reviewStudyScope, !seed.isEmpty {
                store.reviewRuntime.preparedHead = (scope, seed)
            }
            self.prepareMode(.review, in: store)
            return
        }
        if let scope = store.reviewStudyScope, self.practiceScope?.sharesSession(with: scope) == true {
            self.refreshPracticeCandidates(query: query, in: store)
        } else {
            self.endPractice(reason: .scopeChanged)
            self.practiceSession = PracticeSession(workspaceId: change.card.workspaceId, resolvedReviewQuery: query)
        }
        self.mode = .practice
        self.practiceScope = store.reviewStudyScope
        self.practiceSourceVersion = PracticeSourceVersion(store: store)
        if let session = self.practiceSession, let operationId = change.restoredByOperationId {
            self.practiceRecoveries.append(session.recovery(operationId: operationId, cardId: change.card.cardId))
        }
        self.practiceSession?.restore(change, savedTurns: self.savedPracticeTurns, now: Date())
        // The Undo transaction verified the front even when the remaining candidates need a new read.
        self.warmPractice(in: store, seed: seed)
        self.refillPracticeIfNeeded(in: store)
    }

    private func reportUndoFailure(_ error: Error, scope: ReviewStudyScope) {
        self.undoFailureScope = scope
        let detail = Flashcards.errorMessage(error: error)
        let message: String
        if case LocalStoreError.validation = error {
            message = reviewUndoConflictMessage() + "\n\n" + detail
        } else {
            message = detail
        }
        self.undoFailure = ReviewSubmissionFailure(id: UUID().uuidString, message: message)
    }

    func currentUndoFailure(in store: FlashcardsStore) -> ReviewSubmissionFailure? {
        guard let scope = self.undoFailureScope, store.reviewStudyScope?.sharesWorkspace(with: scope) == true else {
            return nil
        }
        return self.undoFailure
    }

    func dismissUndoFailure() {
        self.undoFailure = nil
        self.undoFailureScope = nil
    }
}
