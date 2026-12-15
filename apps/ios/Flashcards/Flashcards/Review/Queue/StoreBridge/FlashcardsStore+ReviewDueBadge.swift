import Foundation

func makeReviewDueBadgeLabel(dueCount: Int) -> String? {
    guard dueCount > 0 else {
        return nil
    }

    return dueCount.formatted()
}

struct WorkspaceReviewDueState: Equatable, Sendable {
    let workspaceId: String
    let reviewDueSourceVersion: Int
    let count: Int
    let countedThrough: Date
    let nextRefreshAt: Date?
    var remindersRequestedForVersion: Int?
}

enum AppliedReviewLoadState: Hashable {
    case loading
    case incomplete
    case settled
}

enum AppliedReviewDueReconcileState: Equatable {
    case idle
    case active(cutoff: Date?)
}

@MainActor
extension FlashcardsStore {
    func publishAppliedReviewLoadCutoffIfReady(now: Date) {
        guard self.appliedReviewLoadState == .loading,
              self.isReviewHeadLoading == false, self.isReviewCountsLoading == false else {
            return
        }
        self.appliedReviewLoadState = .settled
        self.appliedReviewDueCutoff = now
    }

    var workspaceReviewDueCount: Int {
        guard let workspaceReviewDue = self.workspaceReviewDue,
              workspaceReviewDue.workspaceId == self.workspace?.workspaceId else {
            return 0
        }
        return workspaceReviewDue.count
    }

    func refreshAppliedReviewDueTimer() async {
        guard let database = self.database, let workspaceId = self.workspace?.workspaceId,
              self.isReviewHeadLoading == false, self.isReviewCountsLoading == false,
              Task.isCancelled == false else {
            return
        }
        if self.appliedReviewLoadState != .settled {
            if self.appliedReviewDueReconcileState != .active(cutoff: self.appliedReviewDueCutoff) {
                self.scheduleNextDueRefresh(nextDueAt: Date())
            }
            return
        }
        guard let cutoff = self.appliedReviewDueCutoff,
              self.wakeOverdueAppliedReviewTimerIfNeeded(cutoff: cutoff) == false else {
            return
        }
        do {
            let filter = self.selectedReviewFilter
            let reviewDueSourceVersion = self.reviewDueSourceVersion
            let reviewScheduleVersion = self.reviewScheduleVersion
            let resolvedReviewQuery = try database.loadResolvedReviewQuery(
                workspaceId: workspaceId,
                reviewFilter: filter
            )
            guard isMissingDeckReviewFilterFallback(
                requestedReviewFilter: filter,
                resolvedReviewFilter: resolvedReviewQuery.reviewFilter
            ) == false else {
                return
            }
            let nextDueAt = try await loadNextReviewDueAtInBackground(
                databaseURL: database.databaseURL,
                workspaceId: workspaceId,
                reviewQueryDefinition: resolvedReviewQuery.queryDefinition,
                now: cutoff
            )
            try Task.checkCancellation()
            guard self.workspace?.workspaceId == workspaceId,
                  self.selectedReviewFilter == filter,
                  self.reviewDueSourceVersion == reviewDueSourceVersion,
                  self.appliedReviewDueCutoff == cutoff,
                  self.appliedReviewLoadState == .settled,
                  self.isReviewHeadLoading == false, self.isReviewCountsLoading == false,
                  self.wakeOverdueAppliedReviewTimerIfNeeded(cutoff: cutoff) == false else {
                return
            }
            if self.reviewScheduleVersion != reviewScheduleVersion,
               let currentNextDueAt = self.armedNextDueRefreshAt(),
               nextDueAt.map({ currentNextDueAt < $0 }) ?? true {
                return
            }
            self.scheduleNextDueRefresh(nextDueAt: nextDueAt)
        } catch is CancellationError {
            return
        } catch {
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
        }
    }

    private func wakeOverdueAppliedReviewTimerIfNeeded(cutoff: Date) -> Bool {
        guard let dueAt = self.armedNextDueRefreshAt(), dueAt > cutoff, dueAt <= Date() else {
            return false
        }
        // A wall-clock jump can make a timer due before its elapsed-time sleep ends.
        if self.appliedReviewDueReconcileState != .active(cutoff: cutoff) {
            self.scheduleNextDueRefresh(nextDueAt: dueAt)
        }
        return true
    }

    func applyWorkspaceReviewDueRating(previousCard: Card, ratedCard: Card, reviewDueSourceVersion: Int) {
        guard let cached = self.workspaceReviewDue,
              cached.workspaceId == self.workspace?.workspaceId,
              cached.workspaceId == ratedCard.workspaceId,
              cached.reviewDueSourceVersion == reviewDueSourceVersion,
              self.reviewDueSourceVersion == reviewDueSourceVersion else {
            return
        }
        // A rating can land before the badge catches up after sleep. The previous count
        // may still exclude this card, and the rating has already changed its hold basis.
        if let deadline = cached.nextRefreshAt, deadline <= Date() {
            self.workspaceReviewDue = nil
            return
        }

        let countedThroughMillis = epochMillis(date: cached.countedThrough)
        let previousEligibility = workspaceReviewDueEligibility(card: previousCard, countedThroughMillis: countedThroughMillis)
        let ratedEligibility = workspaceReviewDueEligibility(card: ratedCard, countedThroughMillis: countedThroughMillis)
        let nextRefreshAt = ratedEligibility.futureDueAt.map { dueAt in
            min(dueAt, cached.nextRefreshAt ?? dueAt)
        } ?? cached.nextRefreshAt
        self.workspaceReviewDue = WorkspaceReviewDueState(
            workspaceId: cached.workspaceId,
            reviewDueSourceVersion: cached.reviewDueSourceVersion,
            count: cached.count + (ratedEligibility.isCounted ? 1 : 0) - (previousEligibility.isCounted ? 1 : 0),
            countedThrough: cached.countedThrough,
            nextRefreshAt: nextRefreshAt
        )
    }

    func runWorkspaceReviewDueUpdates() async {
        guard let databaseURL = self.localDatabaseURL, let workspaceId = self.workspace?.workspaceId else {
            return
        }
        let reviewDueSourceVersion = self.reviewDueSourceVersion
        let ratingVersion = self.workspaceReviewDueRatingVersion
        do {
            while self.workspace?.workspaceId == workspaceId,
                  self.reviewDueSourceVersion == reviewDueSourceVersion,
                  self.workspaceReviewDueRatingVersion == ratingVersion,
                  self.workspaceReviewDueRatingSavesInFlight == 0 {
                try Task.checkCancellation()
                let now = Date()
                let cached = self.workspaceReviewDue
                let previous = cached.flatMap { state in
                    state.workspaceId == workspaceId && state.reviewDueSourceVersion == reviewDueSourceVersion
                        && state.countedThrough <= now ? state : nil
                }
                let calendar = Calendar.current
                if let previous, calendar.isDate(previous.countedThrough, inSameDayAs: now) {
                    guard let nextRefreshAt = previous.nextRefreshAt else {
                        return
                    }
                    if nextRefreshAt > now {
                        let dayEnd = calendar.dateInterval(of: .day, for: now)?.end ?? nextRefreshAt
                        try await Task.sleep(for: .seconds(min(nextRefreshAt, dayEnd).timeIntervalSince(now)))
                        continue
                    }
                }
                let snapshot = try await loadWorkspaceReviewDueInBackground(
                    databaseURL: databaseURL,
                    workspaceId: workspaceId,
                    previous: previous,
                    now: now
                )
                // SQLite can see a rating before the store patches its cached count.
                try Task.checkCancellation()
                guard self.workspace?.workspaceId == workspaceId,
                      self.reviewDueSourceVersion == reviewDueSourceVersion,
                      self.workspaceReviewDueRatingVersion == ratingVersion,
                      self.workspaceReviewDueRatingSavesInFlight == 0 else {
                    return
                }
                guard self.workspaceReviewDue == cached else {
                    continue
                }
                self.workspaceReviewDue = WorkspaceReviewDueState(
                    workspaceId: workspaceId,
                    reviewDueSourceVersion: reviewDueSourceVersion,
                    count: snapshot.dueCount,
                    countedThrough: now,
                    nextRefreshAt: snapshot.nextRefreshAt
                )
                // Local and synced holds already invalidate the schedule on commit. Elapsed
                // time has no write, so publish it once for the lazy library and widget reads.
                if let cached, cached.workspaceId == workspaceId {
                    if cached.reviewDueSourceVersion == reviewDueSourceVersion {
                        self.reviewScheduleVersion += 1
                    }
                    if self.reviewNotificationsSettings.isEnabled, cached.remindersRequestedForVersion != reviewDueSourceVersion {
                        self.reconcileReviewNotifications(trigger: .filterChanged, now: now)
                    }
                }
            }
        } catch is CancellationError {
            return
        } catch {
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
        }
    }
}

private func workspaceReviewDueEligibility(card: Card, countedThroughMillis: Int64) -> (isCounted: Bool, futureDueAt: Date?) {
    guard card.isReviewable else {
        return (false, nil)
    }
    guard let dueAt = card.dueAt else {
        return (true, nil)
    }
    guard let date = parseIsoTimestamp(value: dueAt) else {
        return (false, nil)
    }
    let dueMillis = epochMillis(date: date)
    if dueMillis <= countedThroughMillis {
        return (true, nil)
    }
    return (false, Date(timeIntervalSince1970: TimeInterval(dueMillis) / 1_000))
}
