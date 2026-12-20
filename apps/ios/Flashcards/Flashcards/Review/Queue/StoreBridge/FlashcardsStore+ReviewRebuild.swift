import Foundation

/*
 A rating updates only the rated card, the queue, counts and badge in memory (`applyRatedCardLocally`).
 A full rebuild rereads Review data for one `ReviewDataRebuildReason` and records it with
 `addReviewDataRebuildBreadcrumb`. Every reason but one starts in `rebuildReviewData(reason:now:)`; a sync that
 applied remote changes rebuilds awaited in `applySyncResultWithoutBlockingReset`. A rebuild never swaps the
 shown card or the prepared next card except for a new scope.
 See docs/fsrs-scheduling-logic.md#non-blocking-review.
 */

let reviewSafetyRebuildInterval: TimeInterval = 10 * 60
let reviewLongAbsenceThreshold: TimeInterval = 30 * 60

struct ScheduledReviewDueRefresh: Equatable {
    let workspaceId: String
    let reviewFilter: ReviewFilter
    let reviewDueSourceVersion: Int
    let dueAt: Date
}

enum ReviewDataRebuildReason: Hashable {
    case initialLoad
    /// A chosen filter, or the fallback when the selected deck no longer exists.
    case filterChanged(ReviewFilter)
    /// A workspace switch or another identity transition that reloads the whole workspace. Only a different
    /// workspace id starts a new session; a rename, relink, or server reset keeps the shown card.
    case workspaceChanged
    /// A local create, edit, delete, or import of cards or decks, or a scheduler settings change.
    case localCardsChanged
    case syncAppliedRemoteChanges
    case returnedAfterLongAbsence
    case dateChanged
    case safetyInterval

    var diagnosticValue: String {
        switch self {
        case .initialLoad:
            return "initial_load"
        case .filterChanged:
            return "filter_changed"
        case .workspaceChanged:
            return "workspace_changed"
        case .localCardsChanged:
            return "local_cards_changed"
        case .syncAppliedRemoteChanges:
            return "sync_applied_remote_changes"
        case .returnedAfterLongAbsence:
            return "returned_after_long_absence"
        case .dateChanged:
            return "date_changed"
        case .safetyInterval:
            return "safety_interval"
        }
    }
}

/// What a review load does with the card on screen.
enum ReviewShownCardIntent: Equatable {
    /// A new scope starts a new session without the shown card.
    case startNewSession
    /// A widget tap starts a new session on a card validated in the resolved scope.
    case startNewSessionShowingCard(Card)
    case restoreStudyCard(Card, Card?)
    /// The shown card stays while it still belongs to the resolved scope.
    case keepShownCard
}

/// Returns the rebuild a return to the foreground needs, or nil when the app was away briefly on the same day.
func reviewDataRebuildReasonAfterReturning(
    leftForegroundAt: Date,
    now: Date,
    calendar: Calendar
) -> ReviewDataRebuildReason? {
    if now.timeIntervalSince(leftForegroundAt) >= reviewLongAbsenceThreshold {
        return .returnedAfterLongAbsence
    }
    if calendar.isDate(leftForegroundAt, inSameDayAs: now) == false {
        return .dateChanged
    }
    return nil
}

@MainActor
extension FlashcardsStore {
    /**
     Starts the full rebuild for every reason except `.syncAppliedRemoteChanges`. Initial load and workspace
     transitions read on the main actor and publish before returning because their callers read the new workspace
     at once; a filter change only resolves the filter there. The remaining reasons read off the main actor while
     Review stays usable.
     */
    func rebuildReviewData(reason: ReviewDataRebuildReason, now: Date) throws {
        self.addReviewDataRebuildBreadcrumb(reason: reason)
        switch reason {
        case .initialLoad:
            try self.reload(now: now, refreshVisibleProgress: false, shownCardIntent: .keepShownCard)
        case .filterChanged(let reviewFilter):
            // Picking the filter already shown (a deck's Review button, a tag, a filtered reminder) keeps the card;
            // a missing deck still starts a new session in `startResolvedReviewLoad`.
            let shownCardIntent: ReviewShownCardIntent = reviewFilter == self.selectedReviewFilter
                ? .keepShownCard
                : .startNewSession
            try self.startReviewLoadOrThrow(reviewFilter: reviewFilter, shownCardIntent: shownCardIntent, now: now)
        case .workspaceChanged:
            // A different workspace id resets the session in `applyLoadedBootstrapSnapshot`.
            try self.reload(now: now, refreshVisibleProgress: true, shownCardIntent: .keepShownCard)
        case .localCardsChanged, .returnedAfterLongAbsence, .dateChanged, .safetyInterval:
            self.startBackgroundReviewDataRebuild(reason: reason, now: now)
        case .syncAppliedRemoteChanges:
            // The sync awaits this rebuild so it fails with it; see `applySyncResultWithoutBlockingReset`.
            throw LocalStoreError.validation(
                "The sync_applied_remote_changes rebuild runs only in applySyncResultWithoutBlockingReset."
            )
        }
    }

    /// Loads the rated card by id and replaces it in `cards`; the queue window and counts reconcile after it.
    func applyRatedCardLocally(workspaceId: String, cardId: String, now: Date) async throws {
        guard workspaceId == self.workspace?.workspaceId else {
            return
        }
        guard let databaseURL = self.localDatabaseURL else {
            throw LocalStoreError.uninitialized("Local database is unavailable")
        }

        let ratedCard: Card?
        do {
            ratedCard = try await loadActiveCardInBackground(
                databaseURL: databaseURL,
                workspaceId: workspaceId,
                cardId: cardId
            )
        } catch LocalStoreError.notFound {
            // A sync deleted the card after the rating; it leaves review like any deleted card.
            // See docs/fsrs-scheduling-logic.md#non-blocking-review.
            ratedCard = nil
        }
        guard workspaceId == self.workspace?.workspaceId else {
            return
        }
        if let ratedCard {
            self.replaceStudyCard(ratedCard)
        } else {
            self.reviewDueSourceVersion += 1
            self.cards = self.cards.filter { card in
                card.cardId != cardId
            }
            // Screens keyed on this version drop the deleted card. See docs/fsrs-scheduling-logic.md#non-blocking-review.
            self.localReadVersion += 1
        }
        self.resumeReviewLoadsInvalidatedBySourceChange(now: now)
        self.reviewScheduleVersion += 1
        // "Again in 1 minute" can come due before the armed timer; only the timer moves, nothing is reread.
        if let ratedCard,
           cardMatchesResolvedReviewFilter(reviewFilter: self.selectedReviewFilter, decks: self.decks, card: ratedCard),
           let dueAt = ratedCard.dueAt,
           let ratedDueAt = parseIsoTimestamp(value: dueAt),
           ratedDueAt > now,
           self.armedNextDueRefreshAt().map({ nextDueRefreshAt in ratedDueAt < nextDueRefreshAt }) ?? true {
            self.scheduleNextDueRefresh(nextDueAt: ratedDueAt)
        }
    }

    func armedNextDueRefreshAt() -> Date? {
        guard let nextDueRefreshTask = self.nextDueRefreshTask, nextDueRefreshTask.isCancelled == false else {
            return nil
        }
        return self.nextDueAtForSelectedReviewFilter
    }

    var nextDueAtForSelectedReviewFilter: Date? {
        guard let refresh = self.scheduledReviewDueRefresh,
              refresh.workspaceId == self.workspace?.workspaceId,
              refresh.reviewFilter == self.selectedReviewFilter,
              refresh.reviewDueSourceVersion == self.reviewDueSourceVersion else {
            return nil
        }
        return refresh.dueAt
    }

    /**
     One timer at the earliest future due time refreshes only the bounded queue window and counts, never a full
     rebuild, and keeps the shown card and the prepared next card.
     */
    func scheduleNextDueRefresh(nextDueAt: Date?) {
        let refresh: ScheduledReviewDueRefresh?
        if let nextDueAt, let workspaceId = self.workspace?.workspaceId {
            refresh = ScheduledReviewDueRefresh(
                workspaceId: workspaceId,
                reviewFilter: self.selectedReviewFilter,
                reviewDueSourceVersion: self.reviewDueSourceVersion,
                dueAt: nextDueAt
            )
        } else {
            refresh = nil
        }

        if self.scheduledReviewDueRefresh != refresh {
            self.scheduledReviewDueRefresh = refresh
        }

        self.nextDueRefreshTask?.cancel()
        self.nextDueRefreshTask = nil
        self.appliedReviewDueReconcileState = .idle
        guard let refresh else {
            return
        }
        let nextDueAt = refresh.dueAt
        let workspaceId = refresh.workspaceId
        let reviewFilter = refresh.reviewFilter
        self.nextDueRefreshTask = Task { @MainActor in
            do {
                try await Task.sleep(for: .seconds(max(0, nextDueAt.timeIntervalSinceNow)))
                try Task.checkCancellation()
            } catch {
                return
            }
            let cutoff = self.appliedReviewDueCutoff
            self.appliedReviewDueReconcileState = .active(cutoff: cutoff)
            defer {
                if Task.isCancelled == false {
                    self.nextDueRefreshTask = nil
                    self.scheduledReviewDueRefresh = nil
                    self.appliedReviewDueReconcileState = .idle
                }
            }
            for attempt in 0..<2 {
                guard self.workspace?.workspaceId == workspaceId, self.selectedReviewFilter == reviewFilter,
                      self.nextDueAtForSelectedReviewFilter == nextDueAt,
                      self.appliedReviewDueCutoff == cutoff,
                      self.isReviewHeadLoading == false, self.isReviewCountsLoading == false else {
                    return
                }
                do {
                    _ = try await self.refreshReviewState(now: Date(), mode: .backgroundReconcileSilently) {
                        try Task.checkCancellation()
                        guard self.workspace?.workspaceId == workspaceId, self.selectedReviewFilter == reviewFilter,
                              self.nextDueAtForSelectedReviewFilter == nextDueAt,
                              self.appliedReviewDueCutoff == cutoff else {
                            throw CancellationError()
                        }
                    }
                    // The root re-arms from the new cutoff. A discarded reconcile leaves the cutoff unchanged.
                    guard self.appliedReviewDueCutoff == cutoff else {
                        return
                    }
                } catch is CancellationError {
                    return
                } catch {
                    guard Task.isCancelled == false else {
                        return
                    }
                    self.globalErrorMessage = Flashcards.errorMessage(error: error)
                }
                if attempt == 0 {
                    do {
                        try await Task.sleep(for: .seconds(2))
                    } catch {
                        return
                    }
                }
            }
        }
    }

    /// Runs while the app is active; the caller's task cancels it when the scene leaves the foreground.
    func runReviewDataSafetyRebuilds() async {
        while true {
            do {
                try await Task.sleep(for: .seconds(reviewSafetyRebuildInterval))
            } catch {
                return
            }
            self.rebuildReviewDataReportingFailure(reason: .safetyInterval, now: Date())
        }
    }

    func recordReviewDataLeftForeground(now: Date) {
        self.reviewDataLeftForegroundAt = now
    }

    func rebuildReviewDataAfterReturningIfNeeded(now: Date) {
        guard let leftForegroundAt = self.reviewDataLeftForegroundAt else {
            return
        }
        self.reviewDataLeftForegroundAt = nil
        guard let reason = reviewDataRebuildReasonAfterReturning(
            leftForegroundAt: leftForegroundAt,
            now: now,
            calendar: Calendar.current
        ) else {
            return
        }
        self.rebuildReviewDataReportingFailure(reason: reason, now: now)
    }

    /// For callers with no error surface of their own: the failure shows as the global error.
    func rebuildReviewDataReportingFailure(reason: ReviewDataRebuildReason, now: Date) {
        do {
            try self.rebuildReviewData(reason: reason, now: now)
        } catch {
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
        }
    }

    /**
     A local write invalidates in-flight review loads, so each restarts or settles instead of staying loading.
     A head load keeps the shown card on an empty queue, so it restarts instead of settling.
     */
    func resumeReviewLoadsInvalidatedBySourceChange(now: Date) {
        guard self.isReviewHeadLoading || self.isReviewCountsLoading || self.isReviewQueueChunkLoading else {
            return
        }
        if self.isReviewHeadLoading || (self.reviewQueue.isEmpty && self.presentedReviewCard == nil) {
            self.restartReviewLoadKeepingShownCard(now: now)
            return
        }
        // The seed can drain before the saved rating's background window arrives.
        let hasMore = self.reviewRuntime.state.hasMoreReviewQueueCards
        let settledReviewState = self.reviewRuntime.settleInvalidatedReviewLoads(
            publishedState: self.currentReviewPublishedState()
        )
        self.reviewRuntime.state.hasMoreReviewQueueCards = hasMore
        self.applyReviewPublishedState(reviewState: settledReviewState)
        if hasMore, self.presentedReviewCard == nil {
            self.startReviewQueueChunkLoadIfNeeded(now: now, preparedQuery: self.reviewRuntime.state.resolvedReviewQuery)
        }
    }

    private func startBackgroundReviewDataRebuild(reason: ReviewDataRebuildReason, now: Date) {
        self.activeReviewDataRebuildTask?.cancel()
        self.activeReviewDataRebuildTask = Task { @MainActor in
            do {
                let bootstrapRefreshOutcome = try await self.refreshBootstrapSnapshotWithoutReset(now: now)
                if bootstrapRefreshOutcome.didChange {
                    self.localReadVersion += 1
                }
                _ = try await self.refreshReviewState(now: now, mode: .backgroundReconcileSilently)
                // Due data shown on other screens moves with time even when nothing was written.
                self.reviewScheduleVersion += 1
            } catch is CancellationError {
                return
            } catch {
                self.settleReviewSourceRefreshFailure(error: error)
                // The user's own save already succeeded, so its failed rebuild is shown like a failed save was.
                if reason == .localCardsChanged {
                    self.presentTechnicalError(error)
                }
            }
        }
    }

    func addReviewDataRebuildBreadcrumb(reason: ReviewDataRebuildReason) {
        let scope = IOSObservationScope(
            feature: .storeReview,
            userId: self.cloudSettings?.linkedUserId,
            workspaceId: self.workspace?.workspaceId,
            requestId: nil,
            clientRequestId: nil,
            sessionId: nil,
            runId: nil,
            cloudState: self.cloudSettings?.cloudState,
            configurationMode: try? self.currentCloudServiceConfiguration().mode
        )
        FlashcardsObservability.addBreadcrumb(
            .foregroundOperation(
                ForegroundOperationObservation(
                    scope: scope,
                    action: .reviewDataRebuild,
                    phase: .start,
                    durationMilliseconds: nil,
                    operationStage: nil,
                    operationTrigger: reason.diagnosticValue,
                    selectedTab: nil,
                    scenePhase: nil,
                    isStartupReady: nil,
                    isRecoveryGateActive: nil,
                    cardCount: self.cards.count,
                    deckCount: self.decks.count,
                    pendingOutboxOperationCount: nil,
                    reviewQueueCount: self.reviewQueue.count,
                    reviewDueCount: self.reviewCounts.dueCount,
                    reviewNewCount: nil,
                    reviewPendingCount: self.pendingReviewCardIds.count,
                    reviewTotalCount: self.reviewCounts.totalCount,
                    reviewFilterKind: nil,
                    reviewRefreshMode: nil,
                    reviewLoadKind: nil,
                    progressSummaryRefreshNeeded: nil,
                    progressSeriesRefreshNeeded: nil,
                    progressReviewScheduleRefreshNeeded: nil,
                    progressLeaderboardRefreshNeeded: nil,
                    progressStreakLeaderboardRefreshNeeded: nil,
                    cloudSyncBlocked: self.isCloudSyncBlocked,
                    cloudSyncExtendsFastPolling: nil,
                    cloudSyncUsesImmediateStartDebounce: nil,
                    cloudSyncImmediateStartSkipped: nil,
                    cloudSyncSkipReason: nil,
                    cloudSyncHadActiveTask: nil,
                    cloudSyncPendingResync: nil,
                    cloudSyncWaitOutcome: nil,
                    cloudSyncAcknowledgedOperationCount: nil,
                    cloudSyncAppliedPullChangeCount: nil,
                    cloudSyncChangedEntityTypeCount: nil,
                    cloudSyncLocalIdRepairEntityTypeCount: nil,
                    cloudSyncReviewScheduleImpactingPullChangeCount: nil,
                    cloudSyncAcknowledgedReviewEventOperationCount: nil,
                    cloudSyncAcknowledgedReviewScheduleImpactingOperationCount: nil,
                    cloudSyncCleanedUpOperationCount: nil,
                    cloudSyncCleanedUpReviewScheduleImpactingOperationCount: nil,
                    cloudSyncCleanedUpReviewEventOperationCount: nil,
                    notificationKind: nil,
                    notificationAuthorizationStatus: nil,
                    notificationPendingBeforeTotalCount: nil,
                    notificationPendingBeforeReviewCount: nil,
                    notificationPendingBeforeStrictCount: nil,
                    notificationPendingBeforeOtherCount: nil,
                    notificationPendingAfterTotalCount: nil,
                    notificationPendingAfterReviewCount: nil,
                    notificationPendingAfterStrictCount: nil,
                    notificationPendingAfterOtherCount: nil,
                    notificationDeliveredBeforeCount: nil,
                    notificationDeliveredRemovedCount: nil,
                    notificationPlannedCount: nil,
                    notificationAttemptedCount: nil,
                    notificationAcceptedCount: nil,
                    notificationReadbackCompleted: nil,
                    notificationReadbackAttemptCount: nil,
                    errorSummary: nil
                )
            )
        )
    }
}
