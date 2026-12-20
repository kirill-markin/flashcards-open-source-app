import Foundation

func readReviewCards<Result>(
    scope: ReviewStudyScope, read: (LocalDatabase) throws -> Result
) throws -> Result {
    let database = try LocalDatabase(readOnlyDatabaseURL: scope.databaseURL)
    let result = try database.core.inReadTransaction {
        let settings = try database.workspaceSettingsStore.loadCloudSettings()
        guard settings.installationId == scope.installationId, settings.linkedUserId == scope.userId,
              try database.workspaceSettingsStore.loadWorkspace().workspaceId == scope.workspaceId else {
            throw LocalStoreError.validation("Review owner changed for workspace \(scope.workspaceId)")
        }
        return try read(database)
    }
    try database.close()
    return result
}

@concurrent
private func loadReviewRollbackCard(
    scope: ReviewStudyScope, cardId: String, restored: RestoredStudyCard?, restoredTagQuery: ResolvedReviewQuery?
) async throws -> (card: Card?, pin: RestoredStudyCard?) {
    try readReviewCards(scope: scope) { database in
        let now = Date()
        let query: ResolvedReviewQuery
        if let restored {
            query = try database.loadStudyQuery(workspaceId: scope.workspaceId, filter: StudyFilter(scope.filter))
            guard let card = try database.loadRestoredReviewCard(
                workspaceId: scope.workspaceId, cardId: cardId, filter: scope.filter, operationId: restored.operationId, now: now
            ) else { return (nil, nil) }
            if try StudySchedule(card: restored.snapshot).matches(StudySchedule(card: card)) {
                return (card, restored)
            }
        } else if let restoredTagQuery {
            query = restoredTagQuery
        } else {
            let eligible = try database.loadEligibleReviewCard(
                workspaceId: scope.workspaceId, cardId: cardId, reviewFilter: scope.filter, now: now
            )
            return (eligible?.card, nil)
        }
        // A new schedule must qualify without the Undo's hold or selection exemption.
        let ordinary = try database.loadEligibleReviewCards(
            workspaceId: scope.workspaceId, cardIds: [cardId], reviewQueryDefinition: query.queryDefinition, now: now
        )
        return (ordinary[cardId], nil)
    }
}

// The SQL window already checked the cards it returned. A retained card outside
// that window needs the same owner, hold, due and filter checks.
@concurrent
private func loadReviewPins(
    scope: ReviewStudyScope?, ids: Set<String>, outside window: [Card], query: ReviewQueryDefinition,
    now: Date, restored: RestoredStudyCard?
) async throws -> [Card]? {
    guard let scope, scope.installationId != nil else { return nil }
    let missing = ids.subtracting(window.lazy.map(\.cardId))
    guard !missing.isEmpty else { return [] }
    return try readReviewCards(scope: scope) { database in
        var eligible = try database.loadEligibleReviewCards(
            workspaceId: scope.workspaceId, cardIds: missing, reviewQueryDefinition: query, now: now
        )
        if let restored, missing.contains(restored.snapshot.cardId) {
            eligible[restored.snapshot.cardId] = try database.loadRestoredReviewCard(
                workspaceId: scope.workspaceId, cardId: restored.snapshot.cardId,
                filter: scope.filter, operationId: restored.operationId, now: now
            )
        }
        return Array(eligible.values)
    }
}

@MainActor
func trackReviewActionFailure(_ action: AnalyticsReviewAction, error: Error) {
    let reason: AnalyticsReviewActionFailureReason
    switch error {
    case LocalStoreError.storageFull: reason = .storageFull
    case LocalStoreError.uninitialized, LocalStoreError.notFound: reason = .unavailable
    case LocalStoreError.validation, is PendingGuestUpgradeLocalMutationError: reason = .conflict
    default: reason = .storageError
    }
    Analytics.track(.reviewActionFailed(action: action, reason: reason), screen: .review)
}

private enum ReviewStateReconcileTrigger: Equatable {
    case cloudSyncSilently
    case cloudSyncWithVisibleChangeBanner
    case localReview
    /// A saved rating from a session the user has since left; the current session did not advance.
    case staleLocalReview
}

enum ReviewRefreshOutcome: Equatable {
    case deferred
    case completed(changed: Bool)
}

private enum ReviewOperationLoadKind: String {
    case head
    case chunk
}

private func reviewOperationFilterKind(reviewFilter: ReviewFilter) -> String {
    switch reviewFilter {
    case .allCards:
        return "all_cards"
    case .deck:
        return "deck"
    case .tags:
        return "tags"
    case .catalogImport:
        return "catalog_import"
    }
}

private func reviewOperationRefreshModeName(mode: ReviewRefreshMode) -> String {
    switch mode {
    case .blockingReset:
        return "blocking_reset"
    case .backgroundReconcileSilently:
        return "background_reconcile_silently"
    case .backgroundReconcileWithVisibleChangeBanner:
        return "background_reconcile_with_visible_change_banner"
    }
}

@MainActor
private func addReviewForegroundOperationBreadcrumb(
    store: FlashcardsStore,
    action: ForegroundOperationAction,
    phase: ForegroundOperationPhase,
    startedAt: Date?,
    requestId: String?,
    reviewFilter: ReviewFilter,
    reviewRefreshMode: ReviewRefreshMode?,
    reviewLoadKind: ReviewOperationLoadKind?,
    publishedState: ReviewQueuePublishedState,
    errorSummary: String?
) {
    let durationMilliseconds = startedAt.map { startDate in
        iosObservationDurationMilliseconds(startedAt: startDate, finishedAt: Date())
    }
    let reviewQueueCount = store.reviewRuntime.effectiveReviewQueue(publishedState: publishedState).count
    let reviewPendingCount = store.reviewRuntime.pendingReviewCount(
        publishedState: publishedState,
        cards: store.cards,
        decks: store.decks
    )
    let scope = IOSObservationScope(
        feature: .storeReview,
        userId: store.cloudSettings?.linkedUserId,
        workspaceId: store.workspace?.workspaceId,
        requestId: requestId,
        clientRequestId: nil,
        sessionId: nil,
        runId: nil,
        cloudState: store.cloudSettings?.cloudState,
        configurationMode: try? store.currentCloudServiceConfiguration().mode
    )

    FlashcardsObservability.addBreadcrumb(
        .foregroundOperation(
            ForegroundOperationObservation(
                scope: scope,
                action: action,
                phase: phase,
                durationMilliseconds: durationMilliseconds,
                selectedTab: nil,
                scenePhase: nil,
                isStartupReady: nil,
                isRecoveryGateActive: nil,
                cardCount: store.cards.count,
                deckCount: store.decks.count,
                pendingOutboxOperationCount: nil,
                reviewQueueCount: reviewQueueCount,
                reviewDueCount: publishedState.reviewCounts.dueCount,
                reviewNewCount: nil,
                reviewPendingCount: reviewPendingCount,
                reviewTotalCount: publishedState.reviewCounts.totalCount,
                reviewFilterKind: reviewOperationFilterKind(reviewFilter: reviewFilter),
                reviewRefreshMode: reviewRefreshMode.map(reviewOperationRefreshModeName),
                reviewLoadKind: reviewLoadKind?.rawValue,
                progressSummaryRefreshNeeded: nil,
                progressSeriesRefreshNeeded: nil,
                progressReviewScheduleRefreshNeeded: nil,
                progressLeaderboardRefreshNeeded: nil,
                progressStreakLeaderboardRefreshNeeded: nil,
                cloudSyncBlocked: store.isCloudSyncBlocked,
                errorSummary: errorSummary
            )
        )
    )
}

@MainActor
extension FlashcardsStore {
    var reviewStudyScope: ReviewStudyScope? {
        guard let workspaceId = self.workspace?.workspaceId, let databaseURL = self.localDatabaseURL else { return nil }
        return ReviewStudyScope(
            sessionId: self.reviewRuntime.state.sessionId, serverRevision: self.cloudServerIdentityRevision,
            installationId: self.cloudSettings?.installationId, userId: self.cloudSettings?.linkedUserId,
            workspaceId: workspaceId, filter: self.selectedReviewFilter,
            resetRevision: self.reviewPresentationResetRevision, databaseURL: databaseURL
        )
    }

    var preparedReviewHead: [PreparedReviewRevealStatePreparation] {
        guard let head = self.reviewRuntime.preparedHead, head.scope == self.reviewStudyScope else { return [] }
        return head.states
    }

    func reviewActionOwner() throws -> ReviewActionOwner {
        guard let settings = self.cloudSettings, let workspaceId = self.workspace?.workspaceId else {
            throw LocalStoreError.uninitialized("Review account is unavailable")
        }
        let configuration = try self.currentCloudServiceConfiguration()
        return ReviewActionOwner(
            scope: try ReviewModeScope(workspaceId: workspaceId, cloudSettings: settings),
            configurationMode: configuration.mode, apiBaseUrl: configuration.apiBaseUrl
        )
    }

    func selectReviewFilter(reviewFilter: ReviewFilter) {
        self.extendCloudSyncFastPolling(now: Date())
        self.rebuildReviewDataReportingFailure(reason: .filterChanged(reviewFilter), now: Date())
        self.reconcileReviewNotifications(trigger: .filterChanged, now: Date())
    }

    /// Starts a new Review session for `reviewFilter`. Full rebuilds go through `rebuildReviewData(reason:now:)`.
    @discardableResult
    func startReviewLoad(reviewFilter: ReviewFilter, now: Date) -> Bool {
        self.startReviewLoad(reviewFilter: reviewFilter, shownCardIntent: .startNewSession, now: now)
    }

    /// Reloads the selected scope after its in-flight load or source was invalidated; the shown card stays.
    @discardableResult
    func restartReviewLoadKeepingShownCard(now: Date) -> Bool {
        self.startReviewLoad(reviewFilter: self.selectedReviewFilter, shownCardIntent: .keepShownCard, now: now)
    }

    func prepareReviewCardFromWidget(deepLink: WidgetDeepLink, now: Date) -> Card? {
        guard let cardId = deepLink.cardId,
              let workspaceId = self.workspace?.workspaceId,
              deepLink.workspaceId == workspaceId,
              self.isReviewPending(cardId: cardId) == false else {
            return nil
        }

        let shownCard = self.presentedReviewCard
        let isAlreadyShown = shownCard?.cardId == cardId
        if isAlreadyShown && deepLink.destination != .reviewAnswer {
            return nil
        }

        do {
            let database = try requireLocalDatabase(database: self.database)
            let reviewFilter = self.selectedReviewFilter
            guard let (card, resolvedReviewQuery) = try database.loadEligibleReviewCard(
                workspaceId: workspaceId,
                cardId: cardId,
                reviewFilter: reviewFilter,
                now: now
            ) else {
                return nil
            }

            if isAlreadyShown {
                // Keep the visible snapshot and its pending rating rollback intact during reconciliation.
                return shownCard
            }

            self.startResolvedReviewLoad(
                resolvedReviewQuery: resolvedReviewQuery,
                requestedReviewFilter: reviewFilter,
                shownCardIntent: .startNewSessionShowingCard(card),
                workspaceId: workspaceId,
                databaseURL: database.databaseURL,
                now: now
            )
            return card
        } catch {
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
            return nil
        }
    }

    @discardableResult
    private func startReviewLoad(reviewFilter: ReviewFilter, shownCardIntent: ReviewShownCardIntent, now: Date) -> Bool {
        do {
            try self.startReviewLoadOrThrow(reviewFilter: reviewFilter, shownCardIntent: shownCardIntent, now: now)
            return true
        } catch {
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
            return false
        }
    }

    func startReviewLoadOrThrow(reviewFilter: ReviewFilter, shownCardIntent: ReviewShownCardIntent, now: Date) throws {
        let database = try requireLocalDatabase(database: self.database)
        let workspaceId = try requireWorkspaceId(workspace: self.workspace)
        let resolvedReviewQuery = try self.resolveStudySelection(
            database: database, workspaceId: workspaceId, filter: reviewFilter
        )
        self.startResolvedReviewLoad(
            resolvedReviewQuery: resolvedReviewQuery,
            requestedReviewFilter: reviewFilter,
            shownCardIntent: shownCardIntent,
            workspaceId: workspaceId,
            databaseURL: database.databaseURL,
            now: now
        )
    }

    func startResolvedReviewLoad(
        resolvedReviewQuery: ResolvedReviewQuery,
        requestedReviewFilter: ReviewFilter,
        shownCardIntent: ReviewShownCardIntent,
        workspaceId: String,
        databaseURL: URL,
        now: Date
    ) {
        let currentReviewState = self.currentReviewPublishedState()
        // The shown card and the prepared next card must never change before the shown card is rated: replacing
        // either during a reload reads as a blink. Only a new scope starts empty, including the fallback when the
        // requested deck no longer exists; a widget tap starts a new session showing its card first.
        // See docs/fsrs-scheduling-logic.md#non-blocking-review.
        let startsNewSession = shownCardIntent != .keepShownCard
            || isMissingDeckReviewFilterFallback(
                requestedReviewFilter: requestedReviewFilter,
                resolvedReviewFilter: resolvedReviewQuery.reviewFilter
            )
        if startsNewSession {
            self.restoredStudyCards.removeAll()
            self.reviewRuntime.restoredTagScope = nil
            self.reviewRuntime.state.sessionId = UUID()
            self.reviewRuntime.state.lastTransitionId = nil
            self.reviewRuntime.preparedHead = nil
            self.reviewRuntime.normalizedTagScope = nil
        } else if case .tags = requestedReviewFilter, resolvedReviewQuery.reviewFilter == .allCards {
            self.reviewRuntime.normalizedTagScope = self.reviewStudyScope
        }
        let requestedFirstCard: Card?
        var requestedNextCard: Card?
        switch shownCardIntent {
        case .restoreStudyCard(let card, let next):
            requestedFirstCard = card
            requestedNextCard = next?.cardId == card.cardId ? nil : next
        case .startNewSessionShowingCard(let card): requestedFirstCard = card
        case .keepShownCard: requestedFirstCard = self.restoredReviewCard == nil ? nil : self.presentedReviewCard
        case .startNewSession: requestedFirstCard = nil
        }
        let currentEffectiveQueue = self.reviewRuntime.effectiveReviewQueue(publishedState: currentReviewState)
        let validationCards: [Card]
        if case .studyTags = resolvedReviewQuery.queryDefinition,
           requestedReviewFilter != currentReviewState.selectedReviewFilter {
            // Practice Undo only needs the prepared window. The head read rechecks its pins against SQLite.
            validationCards = currentEffectiveQueue
        } else {
            validationCards = self.cards
        }
        let validatedShownReviewCard = startsNewSession ? nil : presentedReviewCardForBackgroundRefresh(
            reviewQueue: [],
            presentedCardId: currentReviewCard(reviewQueue: currentEffectiveQueue)?.cardId,
            pendingReviewCardIds: currentReviewState.pendingReviewCardIds,
            resolvedReviewFilter: resolvedReviewQuery.reviewFilter,
            decks: self.decks,
            cards: validationCards,
            now: now
        )
        // The same still-in-review check as the shown card.
        let validatedNextReviewCard = startsNewSession ? nil : presentedReviewCardForBackgroundRefresh(
            reviewQueue: [],
            presentedCardId: nextReviewCard(reviewQueue: currentEffectiveQueue)?.cardId,
            pendingReviewCardIds: currentReviewState.pendingReviewCardIds,
            resolvedReviewFilter: resolvedReviewQuery.reviewFilter,
            decks: self.decks,
            cards: validationCards,
            now: now
        )
        // A shown card that left review advances to the prepared next card; the head load prepares a new next card.
        // See docs/fsrs-scheduling-logic.md#non-blocking-review.
        let preservedPresentedReviewCard = requestedFirstCard
            ?? validatedShownReviewCard
            ?? validatedNextReviewCard
        let preservedNextReviewCard = requestedNextCard ?? (validatedShownReviewCard == nil ? nil : validatedNextReviewCard)
        let plan = self.reviewRuntime.startReviewLoad(
            publishedState: currentReviewState,
            resolvedReviewQuery: resolvedReviewQuery,
            workspaceId: workspaceId,
            databaseURL: databaseURL,
            now: now,
            preservedPresentedReviewCard: preservedPresentedReviewCard,
            preservedNextReviewCard: preservedNextReviewCard
        )
        self.appliedReviewLoadState = .loading
        self.applyReviewPublishedState(reviewState: plan.publishedState)
        self.persistSelectedReviewFilter(reviewFilter: plan.publishedState.selectedReviewFilter)
        self.globalErrorMessage = ""

        self.startReviewCountsLoad(request: plan.countsRequest)

        let scope = self.reviewStudyScope
        let headLoadStartedAt = Date()
        addReviewForegroundOperationBreadcrumb(
            store: self,
            action: .reviewQueueLoad,
            phase: .start,
            startedAt: nil,
            requestId: plan.headRequest.requestId,
            reviewFilter: plan.headRequest.resolvedReviewFilter,
            reviewRefreshMode: nil,
            reviewLoadKind: .head,
            publishedState: plan.publishedState,
            errorSummary: nil
        )
        let headTask = Task { @MainActor in
            defer {
                let requestId = plan.headRequest.requestId
                if self.reviewStudyScope != scope, self.reviewRuntime.state.activeReviewLoadRequestId == requestId {
                    self.reviewRuntime.clearActiveReviewLoad(requestId: requestId)
                    self.isReviewHeadLoading = false
                    if self.reviewRuntime.state.activeReviewCountsRequestId == requestId {
                        self.reviewRuntime.cancelActiveReviewCountsLoad()
                        self.isReviewCountsLoading = false
                    }
                    self.appliedReviewLoadState = .incomplete
                }
            }
            do {
                let reviewHeadState = try await self.dependencies.reviewHeadLoader(
                    plan.headRequest.databaseURL,
                    plan.headRequest.workspaceId,
                    plan.headRequest.resolvedReviewFilter,
                    plan.headRequest.reviewQueryDefinition,
                    plan.headRequest.now,
                    plan.headRequest.seedQueueSize
                )
                let seed = reviewHeadState.seedReviewQueue
                let ids = Set([preservedPresentedReviewCard?.cardId, preservedNextReviewCard?.cardId].compactMap { $0 })
                let restored = self.restoredReviewCard
                let pins = try await loadReviewPins(
                    scope: scope, ids: ids, outside: seed, query: plan.headRequest.reviewQueryDefinition, now: now,
                    restored: restored
                )
                let prepared = await prepareReviewReveals(
                    cards: ids.isEmpty ? Array(seed.prefix(2)) : [], policy: .review(self.schedulerSettings), now: now
                )
                guard !Task.isCancelled, self.reviewStudyScope == scope else { return }
                // A card rated or changed during the load may have left review since the load started.
                let preparedNextReviewCard = presentedReviewCardForBackgroundRefresh(
                    reviewQueue: reviewHeadState.seedReviewQueue,
                    presentedCardId: plan.headRequest.preservedNextReviewCard?.cardId,
                    pendingReviewCardIds: self.pendingReviewCardIds,
                    resolvedReviewFilter: reviewHeadState.resolvedReviewFilter,
                    decks: self.decks,
                    cards: pins ?? self.cards,
                    now: plan.headRequest.now
                )
                var ineligiblePins = pins.map { ids.subtracting(($0 + seed).map(\.cardId)) } ?? []
                // A failed submission may have revalidated and restored the pin while this read was in flight.
                if let current = self.restoredReviewCard, current.operationId != restored?.operationId {
                    ineligiblePins.remove(current.snapshot.cardId)
                }
                guard let nextReviewState = self.reviewRuntime.applyReviewHeadLoadSuccess(
                    publishedState: self.currentReviewPublishedState(),
                    reviewHeadState: reviewHeadState,
                    preparedNextReviewCard: preparedNextReviewCard,
                    ineligiblePins: ineligiblePins,
                    requestId: plan.headRequest.requestId,
                    sourceVersion: plan.headRequest.sourceVersion
                ) else {
                    return
                }

                addReviewForegroundOperationBreadcrumb(
                    store: self,
                    action: .reviewQueueLoad,
                    phase: .success,
                    startedAt: headLoadStartedAt,
                    requestId: plan.headRequest.requestId,
                    reviewFilter: nextReviewState.selectedReviewFilter,
                    reviewRefreshMode: nil,
                    reviewLoadKind: .head,
                    publishedState: nextReviewState,
                    errorSummary: nil
                )
                if let scope, !prepared.isEmpty {
                    self.reviewRuntime.preparedHead = (scope, prepared)
                }
                if let current = self.restoredReviewCard, ineligiblePins.contains(current.snapshot.cardId) {
                    self.restoredStudyCards[.review] = nil
                }
                self.applyReviewPublishedState(reviewState: nextReviewState)
                self.publishAppliedReviewLoadCutoffIfReady(now: plan.headRequest.now)
                self.persistSelectedReviewFilter(reviewFilter: nextReviewState.selectedReviewFilter)
                self.startReviewQueueChunkLoadIfNeeded(now: plan.headRequest.now, preparedQuery: resolvedReviewQuery)
            } catch is CancellationError {
                return
            } catch {
                guard self.reviewStudyScope == scope,
                      let nextReviewState = self.reviewRuntime.applyReviewHeadLoadFailure(
                    publishedState: self.currentReviewPublishedState(),
                    requestId: plan.headRequest.requestId,
                    sourceVersion: plan.headRequest.sourceVersion
                ) else {
                    return
                }

                addReviewForegroundOperationBreadcrumb(
                    store: self,
                    action: .reviewQueueLoad,
                    phase: .failure,
                    startedAt: headLoadStartedAt,
                    requestId: plan.headRequest.requestId,
                    reviewFilter: nextReviewState.selectedReviewFilter,
                    reviewRefreshMode: nil,
                    reviewLoadKind: .head,
                    publishedState: nextReviewState,
                    errorSummary: Flashcards.errorMessage(error: error)
                )
                self.appliedReviewLoadState = .incomplete
                self.applyReviewPublishedState(reviewState: nextReviewState)
                self.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
        }
        self.reviewRuntime.setActiveReviewLoadTask(
            task: headTask,
            requestId: plan.headRequest.requestId
        )
    }

    func refreshReviewState(now: Date, mode: ReviewRefreshMode) async throws -> Bool {
        try await self.refreshReviewState(now: now, mode: mode, validateContext: {}) == .completed(changed: true)
    }

    func refreshReviewState(
        now: Date,
        mode: ReviewRefreshMode,
        validateContext: () throws -> Void
    ) async throws -> ReviewRefreshOutcome {
        let startedAt = Date()
        let startState = self.currentReviewPublishedState()
        addReviewForegroundOperationBreadcrumb(
            store: self,
            action: .reviewStateRefresh,
            phase: .start,
            startedAt: nil,
            requestId: nil,
            reviewFilter: startState.selectedReviewFilter,
            reviewRefreshMode: mode,
            reviewLoadKind: nil,
            publishedState: startState,
            errorSummary: nil
        )
        do {
            let outcome: ReviewRefreshOutcome
            switch mode {
            case .blockingReset:
                try self.startReviewLoadOrThrow(
                    reviewFilter: self.selectedReviewFilter,
                    shownCardIntent: .keepShownCard,
                    now: now
                )
                addReviewForegroundOperationBreadcrumb(
                    store: self,
                    action: .reviewStateRefresh,
                    phase: .success,
                    startedAt: startedAt,
                    requestId: nil,
                    reviewFilter: self.selectedReviewFilter,
                    reviewRefreshMode: mode,
                    reviewLoadKind: nil,
                    publishedState: self.currentReviewPublishedState(),
                    errorSummary: nil
                )
                return .deferred
            case .backgroundReconcileSilently:
                outcome = try await self.reconcileReviewState(
                    now: now,
                    trigger: .cloudSyncSilently,
                    validateContext: validateContext
                )
            case .backgroundReconcileWithVisibleChangeBanner:
                outcome = try await self.reconcileReviewState(
                    now: now,
                    trigger: .cloudSyncWithVisibleChangeBanner,
                    validateContext: validateContext
                )
            }
            addReviewForegroundOperationBreadcrumb(
                store: self,
                action: .reviewStateRefresh,
                phase: .success,
                startedAt: startedAt,
                requestId: nil,
                reviewFilter: self.selectedReviewFilter,
                reviewRefreshMode: mode,
                reviewLoadKind: nil,
                publishedState: self.currentReviewPublishedState(),
                errorSummary: nil
            )
            return outcome
        } catch {
            addReviewForegroundOperationBreadcrumb(
                store: self,
                action: .reviewStateRefresh,
                phase: .failure,
                startedAt: startedAt,
                requestId: nil,
                reviewFilter: self.selectedReviewFilter,
                reviewRefreshMode: mode,
                reviewLoadKind: nil,
                publishedState: self.currentReviewPublishedState(),
                errorSummary: Flashcards.errorMessage(error: error)
            )
            throw error
        }
    }

    func startReviewCountsLoad(request: ReviewCountsLoadRequest) {
        self.reviewRuntime.startReviewCountsLoad(request: request)
        let countsLoadStartedAt = Date()
        let startState = self.currentReviewPublishedState()
        addReviewForegroundOperationBreadcrumb(
            store: self,
            action: .reviewCountsLoad,
            phase: .start,
            startedAt: nil,
            requestId: request.requestId,
            reviewFilter: startState.selectedReviewFilter,
            reviewRefreshMode: nil,
            reviewLoadKind: nil,
            publishedState: startState,
            errorSummary: nil
        )
        let countsTask = Task { @MainActor in
            do {
                let reviewCounts = try await self.dependencies.reviewCountsLoader(
                    request.databaseURL,
                    request.workspaceId,
                    request.reviewQueryDefinition,
                    request.now
                )
                guard let nextReviewState = self.reviewRuntime.applyReviewCountsLoadSuccess(
                    publishedState: self.currentReviewPublishedState(),
                    reviewCounts: reviewCounts,
                    requestId: request.requestId,
                    sourceVersion: request.sourceVersion
                ) else {
                    return
                }

                addReviewForegroundOperationBreadcrumb(
                    store: self,
                    action: .reviewCountsLoad,
                    phase: .success,
                    startedAt: countsLoadStartedAt,
                    requestId: request.requestId,
                    reviewFilter: nextReviewState.selectedReviewFilter,
                    reviewRefreshMode: nil,
                    reviewLoadKind: nil,
                    publishedState: nextReviewState,
                    errorSummary: nil
                )
                self.reviewRuntime.state.reviewCountsSourceVersion = request.sourceVersion
                self.applyReviewPublishedState(reviewState: nextReviewState)
                self.publishAppliedReviewLoadCutoffIfReady(now: request.now)
            } catch is CancellationError {
                return
            } catch {
                guard let nextReviewState = self.reviewRuntime.applyReviewCountsLoadFailure(
                    publishedState: self.currentReviewPublishedState(),
                    requestId: request.requestId,
                    sourceVersion: request.sourceVersion
                ) else {
                    return
                }

                addReviewForegroundOperationBreadcrumb(
                    store: self,
                    action: .reviewCountsLoad,
                    phase: .failure,
                    startedAt: countsLoadStartedAt,
                    requestId: request.requestId,
                    reviewFilter: nextReviewState.selectedReviewFilter,
                    reviewRefreshMode: nil,
                    reviewLoadKind: nil,
                    publishedState: nextReviewState,
                    errorSummary: Flashcards.errorMessage(error: error)
                )
                self.appliedReviewLoadState = .incomplete
                self.applyReviewPublishedState(reviewState: nextReviewState)
                self.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
        }
        self.reviewRuntime.setActiveReviewCountsTask(task: countsTask, requestId: request.requestId)
    }

    func startReviewQueueChunkLoadIfNeeded(now: Date, preparedQuery: ResolvedReviewQuery? = nil) {
        guard let databaseURL = self.localDatabaseURL else {
            return
        }
        guard let workspaceId = self.workspace?.workspaceId else {
            return
        }

        let requestedReviewFilter = self.selectedReviewFilter
        let resolvedReviewQuery: ResolvedReviewQuery
        do {
            resolvedReviewQuery = try preparedQuery ?? self.resolveStudySelection(
                database: requireLocalDatabase(database: self.database), workspaceId: workspaceId, filter: requestedReviewFilter
            )
        } catch {
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
            return
        }
        guard resolvedReviewQuery.reviewFilter == requestedReviewFilter else {
            self.rebuildReviewDataReportingFailure(reason: .filterChanged(requestedReviewFilter), now: now)
            return
        }

        guard let request = self.reviewRuntime.makeReviewQueueChunkLoadRequestIfNeeded(
            publishedState: self.currentReviewPublishedState(),
            databaseURL: databaseURL,
            workspaceId: workspaceId,
            reviewQueryDefinition: resolvedReviewQuery.queryDefinition,
            now: now
        ) else {
            return
        }

        let loadingReviewState = self.reviewRuntime.markReviewQueueChunkLoading(
            publishedState: self.currentReviewPublishedState(),
            requestId: request.requestId
        )
        self.applyReviewPublishedState(reviewState: loadingReviewState)
        let queueChunkLoadStartedAt = Date()
        addReviewForegroundOperationBreadcrumb(
            store: self,
            action: .reviewQueueLoad,
            phase: .start,
            startedAt: nil,
            requestId: request.requestId,
            reviewFilter: loadingReviewState.selectedReviewFilter,
            reviewRefreshMode: nil,
            reviewLoadKind: .chunk,
            publishedState: loadingReviewState,
            errorSummary: nil
        )
        let queueChunkTask = Task { @MainActor in
            do {
                let queueChunkLoadState = try await self.dependencies.reviewQueueChunkLoader(
                    request.databaseURL,
                    request.workspaceId,
                    request.reviewQueryDefinition,
                    request.excludedCardIds,
                    request.now,
                    request.chunkSize
                )
                guard let nextReviewState = self.reviewRuntime.applyReviewQueueChunkLoadSuccess(
                    publishedState: self.currentReviewPublishedState(),
                    queueChunkLoadState: queueChunkLoadState,
                    requestId: request.requestId,
                    sourceVersion: request.sourceVersion
                ) else {
                    return
                }

                addReviewForegroundOperationBreadcrumb(
                    store: self,
                    action: .reviewQueueLoad,
                    phase: .success,
                    startedAt: queueChunkLoadStartedAt,
                    requestId: request.requestId,
                    reviewFilter: nextReviewState.selectedReviewFilter,
                    reviewRefreshMode: nil,
                    reviewLoadKind: .chunk,
                    publishedState: nextReviewState,
                    errorSummary: nil
                )
                self.applyReviewPublishedState(reviewState: nextReviewState)
                self.startReviewQueueChunkLoadIfNeeded(now: request.now)
            } catch is CancellationError {
                return
            } catch {
                guard let nextReviewState = self.reviewRuntime.applyReviewQueueChunkLoadFailure(
                    publishedState: self.currentReviewPublishedState(),
                    requestId: request.requestId,
                    sourceVersion: request.sourceVersion
                ) else {
                    return
                }

                addReviewForegroundOperationBreadcrumb(
                    store: self,
                    action: .reviewQueueLoad,
                    phase: .failure,
                    startedAt: queueChunkLoadStartedAt,
                    requestId: request.requestId,
                    reviewFilter: nextReviewState.selectedReviewFilter,
                    reviewRefreshMode: nil,
                    reviewLoadKind: .chunk,
                    publishedState: nextReviewState,
                    errorSummary: Flashcards.errorMessage(error: error)
                )
                self.applyReviewPublishedState(reviewState: nextReviewState)
                self.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
        }
        self.reviewRuntime.setActiveReviewQueueChunkTask(
            task: queueChunkTask,
            requestId: request.requestId
        )
    }

    func persistSelectedReviewFilter(reviewFilter: ReviewFilter) {
        guard let workspaceId = self.workspace?.workspaceId else {
            return
        }

        do {
            let persistedReviewFilter = makePersistedReviewFilter(reviewFilter: reviewFilter)
            let data = try self.encoder.encode(persistedReviewFilter)
            self.userDefaults.set(data, forKey: makeSelectedReviewFilterUserDefaultsKey(workspaceId: workspaceId))
        } catch {
            captureReviewFilterPersistenceSilentFailure(
                error: error,
                action: "review_filter_save",
                stage: "encode",
                cloudSettings: self.cloudSettings,
                workspaceId: workspaceId,
                configurationMode: try? self.currentCloudServiceConfiguration().mode
            )
            self.userDefaults.removeObject(forKey: makeSelectedReviewFilterUserDefaultsKey(workspaceId: workspaceId))
        }
    }

    func enqueueStudySubmission(
        id: String, cardId: String, scope: ReviewStudyScope, save: @escaping @MainActor () async -> Void
    ) {
        let target = StudyUndoTarget(scope: scope, actionId: id)
        self.pendingStudyTarget = target
        self.reviewRuntime.studyTasks.append {
            defer {
                if self.pendingStudyTarget == target {
                    self.pendingStudyTarget = nil
                    self.studyHistoryVersion += 1
                }
            }
            guard self.reviewStudyScope?.sharesWorkspace(with: scope) == true else {
                if self.reviewRuntime.state.pendingReviewTransitions[cardId]?.id == id {
                    self.reviewRuntime.state.pendingReviewTransitions[cardId] = nil
                    self.pendingReviewCardIds.remove(cardId)
                }
                return
            }
            await save()
        }
        guard self.reviewRuntime.startReviewProcessorIfNeeded() else { return }
        let processorTask = Task { @MainActor in
            while !Task.isCancelled, !self.reviewRuntime.studyTasks.isEmpty {
                let work = self.reviewRuntime.studyTasks.removeFirst()
                await work()
            }
            if !Task.isCancelled { _ = self.reviewRuntime.finishReviewProcessor() }
        }
        self.reviewRuntime.setActiveReviewProcessorTask(task: processorTask)
    }

    func processReviewSubmissionRequest(request: ReviewSubmissionRequest) async {
        await self.processReviewSubmissionRequest(request: request, study: nil)
    }

    func processReviewSubmissionRequest(request: ReviewSubmissionRequest, study: StudySubmission?) async {
        // Rating until this submission's follow-up work settles; non-blocking review plans read it
        // as their before/after number.
        let afterRatingWorkSpan = FlashcardsObservability.startReviewAfterRatingWorkSpan(
            ratedAt: parseIsoTimestamp(value: request.reviewedAtClient) ?? Date()
        )
        defer {
            FlashcardsObservability.finishReviewAfterRatingWorkSpan(afterRatingWorkSpan)
        }

        guard let reviewSubmissionExecutor = self.dependencies.reviewSubmissionExecutor else {
            await self.handleReviewSubmissionFailure(
                request: request,
                submissionError: self.reviewRuntime.reviewSubmissionExecutorUnavailableError(), restored: study?.restoredCard
            )
            return
        }

        let submissionScope = self.reviewStudyScope
        let onboardingOwnerUserId = self.cloudSettings?.linkedUserId
        let onboardingInstallationId = self.cloudSettings?.installationId
        do {
            try self.assertLocalOutboxMutationAllowedDuringPendingGuestUpgrade()
            let reviewDueSourceVersion = self.reviewDueSourceVersion
            self.workspaceReviewDueRatingSavesInFlight += 1
            defer {
                self.workspaceReviewDueRatingSavesInFlight -= 1
                self.workspaceReviewDueRatingVersion += 1
            }
            let reviewChange: ReviewSubmissionChange
            if let executor = reviewSubmissionExecutor as? any ReviewModeSubmissionExecuting {
                guard let study else {
                    throw LocalStoreError.validation("Missing study context for Review submission \(request.id)")
                }
                let saved = try await executor.recordStudy(study)
                reviewChange = ReviewSubmissionChange(previousCard: saved.previousCard, ratedCard: saved.card)
            } else {
                reviewChange = try await reviewSubmissionExecutor.submitReview(
                    workspaceId: request.workspaceId,
                    submission: ReviewSubmission(
                        cardId: request.cardId, rating: request.rating, reviewedAtClient: request.reviewedAtClient,
                        reviewedTimeZone: request.reviewedTimeZone
                    )
                )
            }
            guard !Task.isCancelled, self.reviewRuntime.ownsReviewSubmission(request) else { return }
            self.applyWorkspaceReviewDueRating(
                previousCard: reviewChange.previousCard,
                ratedCard: reviewChange.ratedCard,
                reviewDueSourceVersion: reviewDueSourceVersion
            )
        } catch {
            if let submissionScope, self.reviewStudyScope?.hasSameWorkspaceOwner(as: submissionScope) != true {
                self.applyStaleReviewSubmissionCompletion(request: request)
                return
            }
            await self.handleReviewSubmissionFailure(
                request: request, submissionError: error, restored: study?.restoredCard
            )
            return
        }

        let retainsOnboardingOwner = self.cloudSettings?.linkedUserId == onboardingOwnerUserId
            || (onboardingOwnerUserId == nil && self.cloudSettings?.cloudState == .guest)
        if self.cloudSettings?.installationId == onboardingInstallationId, retainsOnboardingOwner {
            self.applySavedFirstReviewOnboarding(reviewToken: "\(request.cardId)|\(request.reviewedAtClient)")
        }

        let now = Date()
        self.reviewRuntime.invalidateReviewSource()
        let sourceVersion = self.reviewRuntime.currentReviewSourceVersion()
        let reviewedAt = parseIsoTimestamp(value: request.reviewedAtClient) ?? now
        defer { self.triggerReviewActionSync(now: now) }
        self.recordSuccessfulReviewNotificationEffects(
            reviewedAt: reviewedAt,
            workspaceId: request.workspaceId,
            now: now
        )
        guard self.reviewSubmissionRequestMatchesCurrentContext(request: request, now: now) else {
            await self.applyStaleSuccessfulReviewSubmissionCompletion(request: request, now: now, sourceVersion: sourceVersion)
            return
        }

        self.reviewRuntime.state.pendingReviewTransitions[request.cardId]?.committedSourceVersion = sourceVersion
        // A rating never reads the whole workspace. See docs/fsrs-scheduling-logic.md#non-blocking-review.
        do {
            try await self.applyRatedCardLocally(workspaceId: request.workspaceId, cardId: request.cardId, now: now)
            try await self.reconcileSavedReviewAction(now: now, trigger: .localReview, sourceVersion: sourceVersion)
        } catch {
            guard !Task.isCancelled, self.reviewRuntime.ownsReviewSubmission(request) else { return }
            self.retireCommittedReviewSnapshot(request.cardSnapshot)
            self.applyStaleReviewSubmissionCompletion(request: request)
            self.settleReviewSourceRefreshFailure(error: error)
            return
        }
        guard !Task.isCancelled, self.reviewRuntime.ownsReviewSubmission(request) else { return }
        self.retireCommittedReviewSnapshot(request.cardSnapshot)
        let completionValidationContext = self.makeReviewSubmissionRollbackValidationContext(now: now)
        // The shown card must never change before it is rated, so a queue that only reordered or gained
        // cards (an `Again` card becoming due) completes normally; a reload would replace the card (a blink).
        // See docs/fsrs-scheduling-logic.md#non-blocking-review.
        guard self.reviewSubmissionRequestMatchesCurrentContext(
            request: request,
            validationContext: completionValidationContext
        ) else {
            self.applyStaleReviewSubmissionCompletion(request: request)
            return
        }

        self.reviewHardReminderRecentRatings = appendReviewHardReminderRating(
            recentRatings: self.reviewHardReminderRecentRatings,
            nextRating: request.rating
        )
        self.applyReviewPublishedState(
            reviewState: self.reviewRuntime.completeReviewSubmission(
                publishedState: self.currentReviewPublishedState(),
                request: request,
                validationContext: completionValidationContext
            )
        )
        self.handleProgressLocalMutation(
            now: Date(),
            reviewedAtClient: request.reviewedAtClient,
            reviewedTimeZone: request.reviewedTimeZone,
            rating: request.rating
        )

        self.pendingStoreReviewRequestAttempt = nil
        self.savedReviewPromptOpportunity = SavedReviewPromptOpportunity(
            id: UUID(), workspaceId: request.workspaceId,
            rating: request.rating,
            reviewFilter: request.reviewContext.selectedReviewFilter
        )
    }

    private func retireCommittedReviewSnapshot(_ snapshot: Card) {
        // A newer window may already contain the same card on its next schedule.
        let previousCount = self.reviewQueue.count
        self.reviewQueue.removeAll { card in
            card.cardId == snapshot.cardId && card.workspaceId == snapshot.workspaceId
                && card.fsrsLastReviewedAt == snapshot.fsrsLastReviewedAt
        }
        if self.reviewQueue.count != previousCount {
            self.reviewCounts = ReviewCounts(
                dueCount: max(0, self.reviewCounts.dueCount - 1), totalCount: self.reviewCounts.totalCount
            )
        }
    }

    private func reconcileSavedReviewAction(
        now: Date, trigger: ReviewStateReconcileTrigger, sourceVersion: Int
    ) async throws {
        guard self.reviewRuntime.reviewSourceVersionMatches(sourceVersion: sourceVersion) else { return }
        guard self.dependencies.reviewSubmissionExecutor is any ReviewModeSubmissionExecuting else {
            try await self.refreshSavedReview(now: now, trigger: trigger, sourceVersion: sourceVersion)
            return
        }
        self.scheduleSavedReviewRefresh(now: now, trigger: trigger, sourceVersion: sourceVersion)
    }

    func refreshReviewAfterTagRestore(now: Date) {
        self.reviewRuntime.state.reviewCountsSourceVersion = nil
        self.scheduleSavedReviewRefresh(
            now: now, trigger: .cloudSyncSilently, sourceVersion: self.reviewRuntime.currentReviewSourceVersion()
        )
    }

    private func scheduleSavedReviewRefresh(now: Date, trigger: ReviewStateReconcileTrigger, sourceVersion: Int) {
        // The ordered study writer must be free for Undo while the count and window are reading.
        let scope = self.reviewStudyScope
        let writer = self.reviewRuntime.state.activeReviewProcessorTask
        self.reviewRuntime.savedReviewRefresh?.cancel()
        self.reviewRuntime.savedReviewRefresh = Task { @MainActor in
            await writer?.value
            guard !Task.isCancelled, self.reviewStudyScope == scope else { return }
            do {
                try await self.refreshSavedReview(now: now, trigger: trigger, sourceVersion: sourceVersion)
            } catch {
                guard !Task.isCancelled, self.reviewStudyScope == scope,
                      self.reviewRuntime.reviewSourceVersionMatches(sourceVersion: sourceVersion) else { return }
                self.settleReviewSourceRefreshFailure(error: error)
            }
        }
    }

    private func refreshSavedReview(
        now: Date, trigger: ReviewStateReconcileTrigger, sourceVersion: Int
    ) async throws {
        let scope = self.reviewStudyScope
        var needsRefresh: Bool {
            !Task.isCancelled && !self.isReviewHeadLoading && self.reviewStudyScope == scope
                && self.reviewRuntime.state.reviewCountsSourceVersion != sourceVersion
                && self.reviewRuntime.reviewSourceVersionMatches(sourceVersion: sourceVersion)
        }
        // An older save can release its suppression during these reads. Retry once for the latest save.
        do {
            guard needsRefresh else { return }
            let outcome = try await self.reconcileReviewState(now: now, trigger: trigger)
            if outcome == .deferred && needsRefresh {
                _ = try await self.reconcileReviewState(now: Date(), trigger: trigger)
            }
        } catch where !needsRefresh {
            // A stale read failure must not cancel the replacement load.
            return
        }
    }

    func triggerReviewActionSync(now: Date) {
        self.triggerCloudSyncIfLinked(
            trigger: CloudSyncTrigger(
                source: .localMutation, now: now, extendsFastPolling: true,
                allowsVisibleChangeBanner: false, surfacesGlobalErrorMessage: false, capturesTechnicalFailures: false
            )
        )
    }

    func enqueueReviewModeAction(
        card: Card, actionId: UUID, tap: StudyTap, occurredAt: Date,
        query: ResolvedReviewQuery, didSavePractice: @escaping @MainActor (String) -> Void,
        rollbackPractice: @escaping @MainActor (RestoredStudyCard?) async throws -> Void
    ) throws {
        guard let executor = self.dependencies.reviewSubmissionExecutor as? any ReviewModeSubmissionExecuting else {
            throw self.reviewRuntime.reviewSubmissionExecutorUnavailableError()
        }
        try self.assertLocalOutboxMutationAllowedDuringPendingGuestUpgrade()
        let owner = try self.reviewActionOwner()
        guard let scope = self.reviewStudyScope, scope.filter == query.reviewFilter else {
            throw LocalStoreError.validation("Review selection changed before saving the action")
        }
        let reviewDelay: Int?
        switch tap {
        case .reviewRating:
            throw LocalStoreError.validation("Missing rating request for card \(card.cardId)")
        case .reviewLater(let delay):
            guard self.presentedReviewCard?.cardId == card.cardId, !self.isReviewPending(cardId: card.cardId) else {
                throw LocalStoreError.validation("Card \(card.cardId) is no longer the current Review question")
            }
            reviewDelay = delay
        case .practiceLater, .practiceRating:
            reviewDelay = nil
        }
        let request = self.studySubmission(
            owner: owner, actionId: actionId, card: card, scope: scope, occurredAt: occurredAt, tap: tap
        )
        if reviewDelay != nil {
            self.applyReviewPublishedState(
                reviewState: self.reviewRuntime.advanceReview(
                    publishedState: self.currentReviewPublishedState(), cardId: card.cardId,
                    transitionId: request.operationId
                )
            )
            self.startReviewQueueChunkLoadIfNeeded(now: occurredAt, preparedQuery: query)
        }
        let promotedCardId = self.presentedReviewCard?.cardId
        self.enqueueStudySubmission(id: request.operationId, cardId: card.cardId, scope: scope) {
            defer {
                // Switching servers can keep the local workspace and its pending IDs.
                if case .reviewLater = request.tap,
                   self.reviewStudyScope?.hasSameWorkspaceOwner(as: scope) != true,
                   self.reviewRuntime.state.pendingReviewTransitions[card.cardId]?.id == request.operationId {
                    self.reviewRuntime.state.pendingReviewTransitions[card.cardId] = nil
                    self.pendingReviewCardIds.remove(card.cardId)
                }
            }
            do {
                try self.assertLocalOutboxMutationAllowedDuringPendingGuestUpgrade()
                _ = try await executor.recordStudy(request)
            } catch {
                guard self.reviewStudyScope?.hasSameWorkspaceOwner(as: scope) == true else { return }
                if reviewDelay != nil {
                    guard self.reviewRuntime.state.pendingReviewTransitions[card.cardId]?.id == request.operationId else { return }
                    trackReviewActionFailure(.deferCard(mode: .review), error: error)
                    await self.restoreFailedReviewAction(
                        cardId: card.cardId, transitionId: request.operationId, error: error, scope: scope,
                        restored: request.restoredCard
                    ) {
                        self.reviewRuntime.state.lastTransitionId == request.operationId
                            && (request.restoredCard != nil || self.presentedReviewCard?.cardId == promotedCardId)
                    }
                } else {
                    guard self.reviewStudyScope?.sharesWorkspace(with: scope) == true else { return }
                    if case .practiceLater = request.tap {
                        trackReviewActionFailure(.deferCard(mode: .practice), error: error)
                    } else {
                        trackReviewActionFailure(.practiceAnswer, error: error)
                    }
                    var message = Flashcards.errorMessage(error: error)
                    if self.reviewStudyScope?.sessionId == scope.sessionId {
                        do {
                            try await rollbackPractice(request.restoredCard)
                        } catch {
                            message += "\n\nReload failed: \(Flashcards.errorMessage(error: error))"
                        }
                    }
                    guard self.reviewStudyScope?.sharesWorkspace(with: scope) == true else { return }
                    self.reviewSubmissionFailure = ReviewSubmissionFailure(id: request.operationId, message: message)
                }
                return
            }

            guard self.reviewStudyScope?.hasSameWorkspaceOwner(as: scope) == true else { return }
            let now = Date()
            guard let delaySeconds = reviewDelay else {
                guard self.reviewStudyScope?.sharesWorkspace(with: scope) == true else { return }
                didSavePractice(request.operationId)
                self.triggerReviewActionSync(now: now)
                if case .practiceLater(_, let delay) = request.tap {
                    Analytics.track(.reviewDeferred(mode: .practice, delaySeconds: delay), screen: .review)
                } else if case .practiceRating(let attempt) = request.tap {
                    NotificationCenter.default.post(
                        name: PracticeHistoryInvalidation.notificationName,
                        object: PracticeHistoryInvalidation(
                            scope: owner.scope, configurationMode: owner.configurationMode, apiBaseUrl: owner.apiBaseUrl,
                            localAttempt: attempt
                        )
                    )
                }
                return
            }
            guard self.reviewRuntime.state.pendingReviewTransitions[card.cardId]?.id == request.operationId else { return }
            self.reviewRuntime.state.pendingReviewTransitions[card.cardId] = nil
            self.retireCommittedReviewSnapshot(card)
            self.pendingReviewCardIds.remove(card.cardId)
            self.triggerReviewActionSync(now: now)
            Analytics.track(.reviewDeferred(mode: .review, delaySeconds: delaySeconds), screen: .review)
            self.reviewRuntime.invalidateReviewSource(.deferralsOnly)
            self.reviewDueSourceVersion += 1
            self.reviewScheduleVersion += 1
            self.resumeReviewLoadsInvalidatedBySourceChange(now: now)
            do {
                try await self.reconcileSavedReviewAction(
                    now: now, trigger: .staleLocalReview, sourceVersion: self.reviewRuntime.currentReviewSourceVersion()
                )
            } catch {
                self.settleReviewSourceRefreshFailure(error: error)
            }
        }
    }

    private func reviewSubmissionRequestMatchesCurrentContext(
        request: ReviewSubmissionRequest,
        now: Date
    ) -> Bool {
        self.reviewSubmissionRequestMatchesCurrentContext(
            request: request,
            validationContext: self.makeReviewSubmissionRollbackValidationContext(now: now)
        )
    }

    private func reviewSubmissionRequestMatchesCurrentContext(
        request: ReviewSubmissionRequest,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> Bool {
        guard let validationContext else {
            return false
        }
        return self.reviewRuntime.reviewSubmissionRequestMatchesCurrentContext(
            publishedState: self.currentReviewPublishedState(),
            request: request,
            validationContext: validationContext
        )
    }

    private func reviewSubmissionRequestMatchesCurrentSession(
        request: ReviewSubmissionRequest,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> Bool {
        guard let validationContext else {
            return false
        }
        return self.reviewRuntime.reviewSubmissionRequestMatchesCurrentSession(
            publishedState: self.currentReviewPublishedState(),
            request: request,
            validationContext: validationContext
        )
    }

    private func applyStaleReviewSubmissionCompletion(request: ReviewSubmissionRequest) {
        self.applyReviewPublishedState(
            reviewState: self.reviewRuntime.completeStaleReviewSubmission(
                publishedState: self.currentReviewPublishedState(),
                request: request
            )
        )
    }

    private func applyStaleSuccessfulReviewSubmissionCompletion(
        request: ReviewSubmissionRequest,
        now: Date,
        sourceVersion: Int
    ) async {
        self.retireCommittedReviewSnapshot(request.cardSnapshot)
        self.applyStaleReviewSubmissionCompletion(request: request)
        do {
            try await self.applyRatedCardLocally(workspaceId: request.workspaceId, cardId: request.cardId, now: now)
            // This rating did not advance the current session, so its prepared next card stays.
            // See docs/fsrs-scheduling-logic.md#non-blocking-review.
            try await self.reconcileSavedReviewAction(now: now, trigger: .staleLocalReview, sourceVersion: sourceVersion)
        } catch {
            self.settleReviewSourceRefreshFailure(error: error)
        }
    }

    func handleReviewSubmissionFailure(request: ReviewSubmissionRequest, submissionError: Error) async {
        await self.handleReviewSubmissionFailure(request: request, submissionError: submissionError, restored: nil)
    }

    private func handleReviewSubmissionFailure(
        request: ReviewSubmissionRequest, submissionError: Error, restored: RestoredStudyCard?
    ) async {
        guard !Task.isCancelled, self.reviewRuntime.ownsReviewSubmission(request) else { return }
        Analytics.track(
            .reviewAnswerFailed(reason: analyticsReviewAnswerFailureReason(error: submissionError)),
            screen: .review
        )
        guard self.reviewSubmissionRequestMatchesCurrentContext(request: request, now: Date()) else {
            self.applyStaleReviewSubmissionCompletion(request: request)
            let sessionChanged = request.sessionId.map { $0 != self.reviewRuntime.state.sessionId } ?? false
            if self.workspace?.workspaceId == request.workspaceId,
               sessionChanged || self.selectedReviewFilter != request.reviewContext.selectedReviewFilter {
                self.reportReviewFailureInCurrentFilter(id: request.id, message: Flashcards.errorMessage(error: submissionError))
            }
            return
        }

        await self.restoreFailedReviewAction(
            cardId: request.cardId, transitionId: request.id, error: submissionError, scope: self.reviewStudyScope,
            restored: restored
        ) {
            guard request.sessionId == nil || self.reviewRuntime.state.lastTransitionId == request.id else { return false }
            // The new head may have filled while saving the restored front, before any subsequent input.
            if restored != nil { return self.reviewSubmissionRequestMatchesCurrentContext(request: request, now: Date()) }
            return self.reviewSubmissionRequestMatchesCurrentSession(
                request: request,
                validationContext: self.makeReviewSubmissionRollbackValidationContext(now: Date())
            )
        }
    }

    private func restoreFailedReviewAction(
        cardId: String, transitionId: String, error: Error, scope: ReviewStudyScope?,
        restored: RestoredStudyCard?, stillCurrent: () -> Bool
    ) async {
        var message = Flashcards.errorMessage(error: error)
        var candidate: Card?
        var retryPin: RestoredStudyCard?
        do {
            guard let scope else { throw LocalStoreError.uninitialized("Local database is unavailable") }
            // A sync can prune the pending card without changing the visible seed or the raw card cache.
            while self.reviewStudyScope == scope && !Task.isCancelled {
                let version = self.reviewRuntime.currentReviewSourceVersion()
                let restorePin = stillCurrent() && restored?.scope == scope ? restored : nil
                let restoredTagQuery = self.restoredTagScope?.filter.studyTagQuery
                let eligible = try await loadReviewRollbackCard(
                    scope: scope, cardId: cardId, restored: restorePin, restoredTagQuery: restoredTagQuery
                )
                guard self.restoredTagScope?.filter.studyTagQuery == restoredTagQuery else { continue }
                if restored?.scope == scope && stillCurrent() != (restorePin != nil) { continue }
                guard self.reviewRuntime.reviewSourceVersionMatches(sourceVersion: version) else { continue }
                (candidate, retryPin) = eligible
                break
            }
        } catch {
            message += "\n\nReload failed: \(Flashcards.errorMessage(error: error))"
        }
        guard self.reviewStudyScope == scope else {
            guard self.reviewRuntime.state.pendingReviewTransitions[cardId]?.id == transitionId else { return }
            self.reviewRuntime.state.pendingReviewTransitions[cardId] = nil
            self.pendingReviewCardIds.remove(cardId)
            if let scope, self.reviewStudyScope?.sharesWorkspace(with: scope) == true {
                self.reportReviewFailureInCurrentFilter(id: transitionId, message: message)
            }
            return
        }
        guard !Task.isCancelled, self.pendingReviewCardIds.contains(cardId) else { return }
        let restorePresentation = stillCurrent()
        if let retryPin, restorePresentation,
           self.reviewRuntime.state.pendingReviewTransitions[cardId]?.id == transitionId {
            self.restoredStudyCards[.review] = retryPin
        }
        self.applyReviewPublishedState(
            reviewState: self.reviewRuntime.failReviewSubmission(
                publishedState: self.currentReviewPublishedState(), cardId: cardId, transitionId: transitionId,
                message: message, eligibleRollbackCard: candidate, restorePresentation: restorePresentation
            )
        )
    }

    private func reportReviewFailureInCurrentFilter(id: String, message: String) {
        if self.presentedReviewCard == nil {
            self.presentedReviewCard = self.reviewRuntime.visibleReviewQueue(publishedState: self.currentReviewPublishedState()).first
        }
        self.reviewSubmissionFailure = ReviewSubmissionFailure(id: id, message: message)
    }

    private func makeReviewSubmissionRollbackValidationContext(
        now: Date
    ) -> ReviewSubmissionRollbackValidationContext? {
        guard let workspaceId = self.workspace?.workspaceId else {
            return nil
        }

        return ReviewSubmissionRollbackValidationContext(
            currentWorkspaceId: workspaceId,
            cards: self.cards,
            decks: self.decks,
            schedulerSettings: self.schedulerSettings,
            now: now,
            resolvedQuery: self.reviewRuntime.state.resolvedReviewQuery
        )
    }

    private func reconcileReviewState(
        now: Date,
        trigger: ReviewStateReconcileTrigger
    ) async throws -> ReviewRefreshOutcome {
        try await self.reconcileReviewState(now: now, trigger: trigger, validateContext: {})
    }

    private func reconcileReviewState(
        now: Date,
        trigger: ReviewStateReconcileTrigger,
        validateContext: () throws -> Void
    ) async throws -> ReviewRefreshOutcome {
        guard self.isReviewHeadLoading == false else {
            return .deferred
        }
        guard let database = self.database else {
            throw LocalStoreError.uninitialized("Local database is unavailable")
        }
        guard let workspaceId = self.workspace?.workspaceId else {
            throw LocalStoreError.uninitialized("Workspace is unavailable")
        }

        let requestedReviewFilter = self.selectedReviewFilter
        let resolvedReviewQuery = try self.resolveStudySelection(
            database: database, workspaceId: workspaceId, filter: requestedReviewFilter
        )
        // A missing deck is a new scope, so it starts a new session instead of keeping the shown card.
        if isMissingDeckReviewFilterFallback(
            requestedReviewFilter: requestedReviewFilter,
            resolvedReviewFilter: resolvedReviewQuery.reviewFilter
        ) {
            try self.rebuildReviewData(reason: .filterChanged(requestedReviewFilter), now: now)
            return .deferred
        }
        let currentReviewState = self.currentReviewPublishedState()
        let reviewSourceVersion = self.reviewRuntime.currentReviewSourceVersion()
        let scope = self.reviewStudyScope
        self.reviewRuntime.state.resolvedReviewQuery = resolvedReviewQuery
        let reconciliationGeneration = self.reviewRuntime.beginReviewReconciliation()
        let currentEffectiveQueue = self.reviewRuntime.effectiveReviewQueue(publishedState: currentReviewState)
        let currentCardId = currentReviewCard(reviewQueue: currentEffectiveQueue)?.cardId
        // Only a rating moves the shown card off position 0, so only its reconcile may choose a new prepared next
        // card; every other refresh keeps it. See docs/fsrs-scheduling-logic.md#non-blocking-review.
        let currentPreparedNextCardId = trigger == .localReview
            ? nil
            : nextReviewCard(reviewQueue: currentEffectiveQueue)?.cardId
        let currentSignature = makeReviewSessionSignature(
            selectedReviewFilter: currentReviewState.selectedReviewFilter,
            reviewQueue: currentEffectiveQueue,
            schedulerSettings: self.schedulerSettings,
            seedQueueSize: reviewSeedQueueSize
        )
        let databaseURL = database.databaseURL
        let reviewCountsLoader = self.dependencies.reviewCountsLoader
        let reviewQueueWindowLoader = self.dependencies.reviewQueueWindowLoader
        let reviewQueueWindowLimit = max(currentReviewState.reviewQueue.count, reviewSeedQueueSize)

        async let reviewCountsTask = reviewCountsLoader(
            databaseURL,
            workspaceId,
            resolvedReviewQuery.queryDefinition,
            now
        )
        async let reviewQueueWindowTask = reviewQueueWindowLoader(
            databaseURL,
            workspaceId,
            resolvedReviewQuery.queryDefinition,
            now,
            reviewQueueWindowLimit
        )

        let reviewCounts = try await reviewCountsTask
        let reviewQueueWindowState = try await reviewQueueWindowTask
        let pins = try await loadReviewPins(
            scope: scope, ids: Set([currentCardId, currentPreparedNextCardId].compactMap { $0 }),
            outside: reviewQueueWindowState.reviewQueue, query: resolvedReviewQuery.queryDefinition, now: now,
            restored: self.restoredReviewCard
        )
        try Task.checkCancellation()
        try validateContext()

        guard self.database === database, workspaceId == self.workspace?.workspaceId, self.reviewStudyScope == scope else {
            return .deferred
        }
        guard currentReviewState == self.currentReviewPublishedState() else {
            return .deferred
        }
        guard self.reviewRuntime.reviewSourceVersionMatches(sourceVersion: reviewSourceVersion) else {
            self.restartReviewLoadKeepingShownCard(now: now)
            return .deferred
        }
        guard self.reviewRuntime.shouldApplyReviewReconciliation(generation: reconciliationGeneration) else {
            return .deferred
        }
        // The same still-in-review check as the shown card.
        let preparedNextReviewCard = presentedReviewCardForBackgroundRefresh(
            reviewQueue: reviewQueueWindowState.reviewQueue,
            presentedCardId: currentPreparedNextCardId,
            pendingReviewCardIds: currentReviewState.pendingReviewCardIds,
            resolvedReviewFilter: resolvedReviewQuery.reviewFilter,
            decks: self.decks,
            cards: pins ?? self.cards,
            now: now
        )
        // If the shown card left review, the prepared next card is first here and becomes the shown card.
        let refreshedReviewQueue = reviewQueueKeepingPreparedNextCard(
            reviewQueue: reviewQueueWindowState.reviewQueue,
            preparedNextCard: preparedNextReviewCard
        )
        let restored = pins?.first { $0.cardId == self.restoredReviewCard?.snapshot.cardId && $0.cardId == currentCardId }
        let preservedPresentedReviewCard = restored ?? presentedReviewCardForBackgroundRefresh(
            reviewQueue: reviewQueueWindowState.reviewQueue,
            presentedCardId: currentCardId,
            pendingReviewCardIds: currentReviewState.pendingReviewCardIds,
            resolvedReviewFilter: resolvedReviewQuery.reviewFilter,
            decks: self.decks,
            cards: pins ?? self.cards,
            now: now
        )
        if preservedPresentedReviewCard == nil, self.restoredReviewCard != nil { self.restoredStudyCards[.review] = nil }
        let nextPresentedReviewCard = preservedPresentedReviewCard ?? refreshedReviewQueue.first { card in
            currentReviewState.pendingReviewCardIds.contains(card.cardId) == false
        }
        let nextReviewStateForComparison = ReviewQueuePublishedState(
            selectedReviewFilter: resolvedReviewQuery.reviewFilter,
            reviewQueue: refreshedReviewQueue,
            presentedReviewCard: nextPresentedReviewCard,
            reviewCounts: reviewCounts,
            isReviewHeadLoading: false,
            isReviewCountsLoading: false,
            isReviewQueueChunkLoading: false,
            pendingReviewCardIds: currentReviewState.pendingReviewCardIds,
            reviewSubmissionFailure: currentReviewState.reviewSubmissionFailure
        )
        let nextEffectiveQueueForComparison = self.reviewRuntime.effectiveReviewQueue(
            publishedState: nextReviewStateForComparison
        )

        let nextSignature = makeReviewSessionSignature(
            selectedReviewFilter: resolvedReviewQuery.reviewFilter,
            reviewQueue: nextEffectiveQueueForComparison,
            schedulerSettings: self.schedulerSettings,
            seedQueueSize: reviewSeedQueueSize
        )
        let didChangeReviewSession = currentSignature != nextSignature
        let didChangeReviewCounts = currentReviewState.reviewCounts != reviewCounts
        let didChangeLoadedReviewQueue = currentReviewState.reviewQueue != refreshedReviewQueue
        let didChangePresentedReviewCard = currentReviewState.presentedReviewCard != nextPresentedReviewCard

        let didChange = didChangeReviewSession || didChangeReviewCounts || didChangeLoadedReviewQueue
            || didChangePresentedReviewCard
        self.reviewRuntime.state.reviewCountsSourceVersion = reviewSourceVersion
        let replacesCountsLoad = currentReviewState.isReviewCountsLoading
        if didChange || replacesCountsLoad {
            if replacesCountsLoad {
                self.reviewRuntime.cancelActiveReviewCountsLoad()
            }
            let nextReviewState = self.reviewRuntime.applyBackgroundReviewRefresh(
                publishedState: currentReviewState,
                selectedReviewFilter: resolvedReviewQuery.reviewFilter,
                reviewCounts: reviewCounts,
                reviewQueue: refreshedReviewQueue,
                presentedReviewCard: nextPresentedReviewCard,
                hasMoreCards: reviewQueueWindowState.hasMoreCards
            )
            if case .tags = requestedReviewFilter, resolvedReviewQuery.reviewFilter == .allCards {
                self.reviewRuntime.normalizedTagScope = scope
            }
            self.applyReviewPublishedState(reviewState: nextReviewState)
            self.persistSelectedReviewFilter(reviewFilter: nextReviewState.selectedReviewFilter)
        }

        switch trigger {
        case .cloudSyncSilently, .cloudSyncWithVisibleChangeBanner:
            self.appliedReviewDueCutoff = now
        case .localReview, .staleLocalReview:
            if self.appliedReviewLoadState != .settled
                || resolvedReviewQuery.reviewFilter != currentReviewState.selectedReviewFilter {
                self.appliedReviewDueCutoff = now
            }
        }
        self.appliedReviewLoadState = .settled
        let nextReviewState = self.currentReviewPublishedState()
        if didChange || replacesCountsLoad {
            self.startReviewQueueChunkLoadIfNeeded(now: now, preparedQuery: resolvedReviewQuery)
        }

        guard didChange else {
            return .completed(changed: false)
        }

        let nextEffectiveQueue = self.reviewRuntime.effectiveReviewQueue(publishedState: nextReviewState)
        let nextCardId = currentReviewCard(reviewQueue: nextEffectiveQueue)?.cardId
        if case .cloudSyncWithVisibleChangeBanner = trigger, let currentCardId, currentCardId != nextCardId {
            self.enqueueTransientBanner(banner: makeReviewUpdatedOnAnotherDeviceBanner())
        }

        return .completed(changed: true)
    }
}

extension FlashcardsStore {
    static func loadSelectedReviewFilter(
        userDefaults: UserDefaults,
        decoder: JSONDecoder,
        workspaceId: String?
    ) -> ReviewFilter {
        guard
            let workspaceId,
            let data = userDefaults.data(forKey: makeSelectedReviewFilterUserDefaultsKey(workspaceId: workspaceId))
        else {
            return .allCards
        }

        do {
            let persistedReviewFilter = try decoder.decode(PersistedReviewFilter.self, from: data)
            return try makeReviewFilter(persistedReviewFilter: persistedReviewFilter)
        } catch {
            captureReviewFilterPersistenceSilentFailure(
                error: error,
                action: "review_filter_load",
                stage: "decode",
                cloudSettings: nil,
                workspaceId: workspaceId,
                configurationMode: nil
            )
            userDefaults.removeObject(forKey: makeSelectedReviewFilterUserDefaultsKey(workspaceId: workspaceId))
            return .allCards
        }
    }
}
