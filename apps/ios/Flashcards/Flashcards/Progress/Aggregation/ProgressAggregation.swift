import Foundation

struct ProgressReviewedAtClientSources: Hashable, Sendable {
    let canonicalReviewEvents: [ProgressReviewEventSource]
    let pendingReviewEvents: [ProgressReviewEventSource]
    let canonicalQualifiedReviewEvents: [ProgressQualifiedReviewEventSource]
    let undos: [ProgressPendingUndo]
    let undispatchedStudyOperations: Set<String>
    let staleWorkspaces: Set<String>
    let studyWorkspaces: [String: String]
    let reviewEvidence: [String: ProgressReviewEvidence]
    let absentThrough: [String: Int64]
    let practiceDays: [String: [ProgressPracticeDay]]
    let practiceCursors: [String: Int64]
    let confirmedPractice: [String: [StudyStackEntry]]
    let settledUndoEvents: [ProgressQualifiedReviewEventSource]

    var pendingLocalOverlayState: ProgressPendingLocalOverlayState {
        self.pendingReviewEvents.isEmpty && self.undos.isEmpty ? .empty : .present
    }

    func personalReviewDates(timeZone: String) throws -> Set<String> {
        try progressActiveDatesFromReviewEvents(reviewEvents: self.canonicalReviewEvents, timeZone: timeZone)
    }
}

struct ProgressReviewEventSource: Hashable, Sendable {
    let reviewEventId: String
    let reviewedAtClient: String
    let reviewedTimeZone: String?
    let rating: ReviewRating
}

struct ProgressQualifiedReviewEventSource: Hashable, Sendable {
    // A missing cancellation page has no known IDs. A pulled ID may still lack its raw rating.
    let reviewEventId: String?
    let reviewedAtClient: String?
    var studyAction = false
    var excludedFromSnapshot = false
    var cancelled = false
    var cancelledBy: Int64?
}

enum ProgressPendingLocalOverlayState: Hashable, Sendable {
    case empty
    case present
}

struct ProgressPracticeCounts {
    var answers = 0
    var cards = 0
    var uncertain = false
    var additionalAnswers = 0
    var additionalCards = 0

    var localTotals: ProgressPracticeTotals {
        ProgressPracticeTotals(answerCount: self.answers, distinctCardCount: self.cards)
    }

    func totals(base: ProgressPracticePayload?) -> ProgressPracticeTotals? {
        guard let totals = base?.practice else { return self.localTotals }
        guard !uncertain else { return nil }
        let answers = max(self.answers, totals.answerCount + self.additionalAnswers)
        let cards = max(self.cards, totals.distinctCardCount + self.additionalCards, answers > 0 ? 1 : 0)
        return ProgressPracticeTotals(answerCount: answers, distinctCardCount: min(answers, cards))
    }
}

struct ProgressPracticeProjection: Sendable {
    let practice: ProgressPracticeSnapshot
    let summary: ProgressSummary?
    let states: [String: ProgressStreakDayState]
}

extension UserProgressSeries {
    var confirmedActivityDates: Set<String> {
        Set(self.streakDays.compactMap { $0.state == .reviewed ? $0.date : nil })
    }
}

extension ProgressStreakCheckpoint {
    func advancedActivity(
        activeDates: Set<String>, today: String
    ) throws -> (summary: ProgressSummary, streakDays: [ProgressStreakDay]) {
        // An unearned report day was still pending when the server evaluated it.
        let evaluatedThrough = self.summary.hasReviewedToday
            ? self.referenceDate : try progressShiftLocalDateForStore(value: self.referenceDate, offsetDays: -1)
        let subsequentDates = activeDates.filter { $0 > evaluatedThrough }
        let evaluation = try evaluateProgressStreakFreeze(
            sortedActiveReviewLocalDates: subsequentDates.sorted(), today: today,
            continuing: self.summary, evaluatedThrough: evaluatedThrough
        )
        let additionalDays = subsequentDates.subtracting(self.dates).count
        guard self.summary.activeReviewDays <= Int.max - additionalDays else {
            throw LocalStoreError.validation("Progress activeReviewDays is too large to increment")
        }
        let summary = ProgressSummary(
            currentStreakDays: evaluation.currentStreakDays, longestStreakDays: evaluation.longestStreakDays,
            hasReviewedToday: activeDates.contains(today), lastReviewedOn: activeDates.max(),
            activeReviewDays: max(self.summary.activeReviewDays + additionalDays, activeDates.count),
            streakFreeze: evaluation.streakFreeze
        )
        return (summary, evaluation.streakDays)
    }
}

func makeProgressPracticeProjection(
    practice: ProgressPracticeSnapshot,
    practiceDates: Set<String>,
    reportedDates: Set<String>,
    reviewDates: Set<String>,
    checkpoint: ProgressStreakCheckpoint?,
    serverSeries: UserProgressSeries?
) throws -> ProgressPracticeProjection {
    let scope = practice.identity.scopeKey
    let today = scope.to
    let serverDates = (serverSeries?.confirmedActivityDates ?? []).union(reportedDates)
    let localDates = reviewDates.union(practiceDates)
    let activeDates = serverDates.union(localDates)
    var mergedSummary: ProgressSummary?
    var continuedDays: [ProgressStreakDay] = []
    if let checkpoint, checkpoint.dates.isSubset(of: serverDates) {
        if checkpoint.referenceDate == today {
            // A fresher series supplies calendar evidence, not an answer to overlay on the summary.
            var baseDates = reportedDates
            if reportedDates.count != checkpoint.summary.activeReviewDays, let last = checkpoint.summary.lastReviewedOn {
                baseDates = serverDates.filter { $0 <= last }
                if baseDates.count > checkpoint.summary.activeReviewDays, !practiceDates.isEmpty, let serverSeries {
                    let additions = baseDates.intersection(practiceDates).subtracting(reportedDates.union(checkpoint.dates))
                    baseDates.subtract(additions)
                    if baseDates.count < checkpoint.summary.activeReviewDays {
                        let scheduledDates = serverSeries.dailyReviews.compactMap { $0.reviewCount > 0 ? $0.date : nil }
                        baseDates.formUnion(additions.intersection(scheduledDates))
                    }
                }
            }
            let canReplay = try baseDates.count == checkpoint.summary.activeReviewDays
                && practiceDates.contains { $0 < today && !baseDates.contains($0) }
                && makeProgressActivity(reviewDates: baseDates, today: today).summary == checkpoint.summary
            if !canReplay {
                mergedSummary = try mergeProgressSummary(
                    serverBase: checkpoint.summary, localFallbackActiveDates: localDates, referenceLocalDate: today
                )
            } else if baseDates != serverDates {
                mergedSummary = try makeProgressActivity(reviewDates: baseDates.union(localDates), today: today).summary
            }
        } else if checkpoint.referenceDate < today, let last = checkpoint.summary.lastReviewedOn,
                  serverDates.count(where: { $0 <= last }) < checkpoint.summary.activeReviewDays {
            let summary = checkpoint.summary
            // A pending day can mask a missing historical day even when the date count matches.
            let datesWithReviews = serverDates.union(reviewDates)
            let candidate = datesWithReviews.count == summary.activeReviewDays ? datesWithReviews : activeDates
            let matchingSummary = candidate.count == summary.activeReviewDays
                ? try makeProgressActivity(reviewDates: candidate, today: checkpoint.referenceDate).summary : nil
            if matchingSummary != summary {
                (mergedSummary, continuedDays) = try checkpoint.advancedActivity(activeDates: activeDates, today: today)
            }
        }
    }
    if let mergedSummary, let serverSeries {
        var states = Dictionary(uniqueKeysWithValues: serverSeries.streakDays.map { ($0.date, $0.state) })
        for day in continuedDays where day.date >= scope.from {
            states[day.date] = day.state
        }
        for date in activeDates where (scope.from...today).contains(date) {
            states[date] = .reviewed
        }
        return ProgressPracticeProjection(practice: practice, summary: mergedSummary, states: states)
    }
    let activity = try makeProgressActivity(reviewDates: activeDates, today: today)
    let days = makeProgressStreakDays(
        range: try makeZeroFilledProgressDays(requestRange: progressRequestRange(scopeKey: scope)).map(\.date),
        activeReviewDates: activeDates, evaluatedStreakDays: activity.streakDays + continuedDays, today: today
    )
    return ProgressPracticeProjection(
        practice: practice, summary: mergedSummary ?? activity.summary,
        states: Dictionary(uniqueKeysWithValues: days.map { ($0.date, $0.state) })
    )
}

enum ReviewScheduleLocalCoverage: Hashable, Sendable {
    case userWide
    case partialOrUnknown
}

struct ProgressRenderedSummary: Hashable, Sendable {
    let summary: ProgressSummary
    /// Server-only facts, taken as they are from a server base of the same scope; nil for the local fallback.
    let insights: ProgressInsights?
    let sourceState: ProgressSourceState
}

struct ProgressRenderedSeries: Hashable, Sendable {
    let series: UserProgressSeries
    let sourceState: ProgressSourceState
}

struct ProgressRenderedReviewSchedule: Hashable, Sendable {
    let schedule: UserReviewSchedule
    let sourceState: ProgressSourceState
}

func progressSummaryScopeKey(seriesScopeKey: ProgressScopeKey) -> ProgressSummaryScopeKey {
    ProgressSummaryScopeKey(
        cloudState: seriesScopeKey.cloudState,
        linkedUserId: seriesScopeKey.linkedUserId,
        workspaceMembershipKey: seriesScopeKey.workspaceMembershipKey,
        timeZone: seriesScopeKey.timeZone,
        referenceLocalDate: seriesScopeKey.to
    )
}

func reviewScheduleScopeKey(seriesScopeKey: ProgressScopeKey) -> ReviewScheduleScopeKey {
    ReviewScheduleScopeKey(
        cloudState: seriesScopeKey.cloudState,
        linkedUserId: seriesScopeKey.linkedUserId,
        workspaceMembershipKey: seriesScopeKey.workspaceMembershipKey,
        timeZone: seriesScopeKey.timeZone,
        referenceLocalDate: seriesScopeKey.to
    )
}

func progressLeaderboardScopeKey(
    seriesScopeKey: ProgressScopeKey,
    localeIdentifier: String
) -> ProgressLeaderboardScopeKey {
    ProgressLeaderboardScopeKey(
        cloudState: seriesScopeKey.cloudState,
        linkedUserId: seriesScopeKey.linkedUserId,
        localeIdentifier: localeIdentifier
    )
}

func progressLeaderboardQualifiedReviewCounts(
    canonicalQualifiedReviewEvents: [ProgressQualifiedReviewEventSource],
    pendingQualifiedReviewEvents: [ProgressQualifiedReviewEventSource],
    windows: [ProgressLeaderboardWindow], now: Date
) throws -> [LeaderboardWindowKey: Int]? {
    var events: [String: (date: Date?, source: ProgressQualifiedReviewEventSource)] = [:]
    var gaps: [ProgressQualifiedReviewEventSource] = []
    for event in canonicalQualifiedReviewEvents + pendingQualifiedReviewEvents {
        let date = try event.reviewedAtClient.map { value in
            guard let date = parseIsoTimestamp(value: value) else {
                throw LocalStoreError.validation("Leaderboard reviewedAtClient timestamp is invalid: \(value)")
            }
            return date
        }
        guard let id = event.reviewEventId else {
            guard event.cancelled else { return nil }
            gaps.append(event)
            continue
        }
        if let prior = events[id] {
            if prior.source.cancelled { continue }
            if !event.cancelled {
                guard prior.date == date else { return nil }
                continue
            }
        }
        events[id] = (date, event)
    }

    var qualifiedReviewCounts: [LeaderboardWindowKey: Int] = [:]
    var bounds: [(window: ProgressLeaderboardWindow, start: Date, count: Int)] = []
    for window in windows {
        guard let cutoff = parseIsoTimestamp(value: window.asOfServerHour) else {
            throw LocalStoreError.validation("Invalid leaderboard cutoff for \(window.snapshotId)")
        }
        let generated = try progressReportTimestamp(window.snapshotGeneratedAt)
        let duration = window.windowKey.rollingWindowHours.map { Double($0) * 3600 }
        let frozenStart = duration.map { cutoff.addingTimeInterval(-$0) } ?? .distantPast
        let liveStart = duration.map { now.addingTimeInterval(-$0) } ?? .distantPast
        var live = 0
        var possibleOverlap = 0
        var uncertainUndo = gaps.contains { ($0.cancelledBy ?? Int64.max) >= generated }
        for (date, source) in events.values {
            if source.cancelled {
                if source.excludedFromSnapshot || source.cancelledBy.map({ $0 < generated }) == true { continue }
                if let date, date > cutoff || date <= frozenStart { continue }
                uncertainUndo = true
                continue
            }
            guard let date else { return nil }
            if date > liveStart { live += 1 }
            if !source.excludedFromSnapshot && date > frozenStart && (!source.studyAction || date <= cutoff) {
                possibleOverlap += 1
            }
        }
        let unmatched = window.viewer.qualifiedReviewCount - possibleOverlap
        if unmatched > 0 {
            if uncertainUndo {
                if cutoff > liveStart { return nil }
            } else {
                bounds.append((window, frozenStart, unmatched))
            }
        }
        qualifiedReviewCounts[window.windowKey] = live
    }

    // Only a fully contained frozen interval proves extra credit. Nested counts can
    // overlap each other, so take the strongest bound without summing them.
    for window in windows {
        let start = window.windowKey.rollingWindowHours.map { now.addingTimeInterval(-Double($0) * 3600) } ?? .distantPast
        let extra = bounds.filter {
            $0.start >= start && $0.window.viewer.publicProfileId == window.viewer.publicProfileId
                && $0.window.asOfServerHour == window.asOfServerHour
                && $0.window.snapshotGeneratedAt == window.snapshotGeneratedAt
        }.map(\.count).max() ?? 0
        qualifiedReviewCounts[window.windowKey, default: 0] += extra
    }
    return qualifiedReviewCounts
}

func makeProgressRenderedSummary(
    serverBase: PersistedProgressSummaryServerBase?,
    scopeKey: ProgressSummaryScopeKey,
    localFallbackSummary: ProgressSummary,
    localFallbackActiveDates: Set<String>,
    pendingLocalOverlayState: ProgressPendingLocalOverlayState
) throws -> ProgressRenderedSummary {
    guard let persistedServerBase = serverBase,
          persistedServerBase.scopeKey == scopeKey else {
        return ProgressRenderedSummary(
            summary: localFallbackSummary,
            insights: nil,
            sourceState: .localOnly
        )
    }

    let serverBaseSummary = persistedServerBase.serverBase.summary
    let serverBaseInsights = persistedServerBase.serverBase.insights
    let renderedSummary = try mergeProgressSummary(
        serverBase: serverBaseSummary,
        localFallbackActiveDates: localFallbackActiveDates,
        referenceLocalDate: scopeKey.referenceLocalDate
    )

    switch pendingLocalOverlayState {
    case .present:
        return ProgressRenderedSummary(
            summary: renderedSummary,
            insights: serverBaseInsights,
            sourceState: .serverBaseWithPendingLocalOverlay
        )
    case .empty:
        guard renderedSummary != serverBaseSummary else {
            return ProgressRenderedSummary(
                summary: serverBaseSummary,
                insights: serverBaseInsights,
                sourceState: .serverBase
            )
        }

        return ProgressRenderedSummary(
            summary: renderedSummary,
            insights: serverBaseInsights,
            sourceState: .serverBaseWithPendingLocalOverlay
        )
    }
}

func makeProgressRenderedSeries(
    serverBase: PersistedProgressSeriesServerBase?,
    scopeKey: ProgressScopeKey,
    localFallbackSeries: UserProgressSeries,
    pendingLocalOverlaySeries: UserProgressSeries,
    mergedActiveReviewDates: Set<String>
) throws -> ProgressRenderedSeries {
    guard let serverBaseSeries = serverBase?.serverBase,
          serverBase?.scopeKey == scopeKey else {
        return ProgressRenderedSeries(
            series: localFallbackSeries,
            sourceState: .localOnly
        )
    }

    let renderedSeries = try mergeProgressSeries(
        serverBase: serverBaseSeries,
        pendingLocalOverlay: pendingLocalOverlaySeries,
        localFallback: localFallbackSeries,
        mergedActiveReviewDates: mergedActiveReviewDates
    )

    return ProgressRenderedSeries(
        series: renderedSeries,
        sourceState: progressSeriesSourceState(
            serverBase: serverBaseSeries,
            renderedSeries: renderedSeries
        )
    )
}

func makeProgressRenderedReviewSchedule(
    serverBase: PersistedReviewScheduleServerBase?,
    scopeKey: ReviewScheduleScopeKey,
    localFallbackSchedule: UserReviewSchedule,
    localFallbackCoverage: ReviewScheduleLocalCoverage,
    pendingLocalOverlayState: ProgressPendingLocalOverlayState
) -> ProgressRenderedReviewSchedule {
    guard let serverBaseSchedule = serverBase?.serverBase,
          serverBase?.scopeKey == scopeKey else {
        return ProgressRenderedReviewSchedule(
            schedule: localFallbackSchedule,
            sourceState: .localOnly
        )
    }

    switch pendingLocalOverlayState {
    case .present:
        let schedule: UserReviewSchedule
        switch localFallbackCoverage {
        case .userWide:
            schedule = localFallbackSchedule
        case .partialOrUnknown:
            schedule = serverBaseSchedule
        }

        return ProgressRenderedReviewSchedule(
            schedule: schedule,
            sourceState: .serverBaseWithPendingLocalOverlay
        )
    case .empty:
        return ProgressRenderedReviewSchedule(
            schedule: serverBaseSchedule,
            sourceState: .serverBase
        )
    }
}

func canReplaceServerReviewScheduleForPendingLocalChange(
    serverBaseSchedule: UserReviewSchedule,
    localFallbackSchedule: UserReviewSchedule,
    localFallbackCoverage: ReviewScheduleLocalCoverage,
    pendingLocalCardTotalDelta: Int
) -> Bool {
    guard localFallbackCoverage == .userWide else {
        return false
    }

    return localFallbackSchedule.totalCards - pendingLocalCardTotalDelta == serverBaseSchedule.totalCards
}

private func progressSeriesSourceState(
    serverBase: UserProgressSeries,
    renderedSeries: UserProgressSeries
) -> ProgressSourceState {
    if serverBase.dailyReviews == renderedSeries.dailyReviews,
       serverBase.streakDays == renderedSeries.streakDays {
        return .serverBase
    }

    return .serverBaseWithPendingLocalOverlay
}

private func mergeProgressSummary(
    serverBase: ProgressSummary,
    localFallbackActiveDates: Set<String>,
    referenceLocalDate: String
) throws -> ProgressSummary {
    try validateProgressSummaryStreakContract(summary: serverBase)
    guard localFallbackActiveDates.contains(referenceLocalDate),
          serverBase.hasReviewedToday == false else {
        return serverBase
    }

    return try progressSummaryByApplyingTodayReviewOverlay(
        serverBase: serverBase,
        referenceLocalDate: referenceLocalDate
    )
}

func progressSummaryByApplyingTodayReviewOverlay(
    serverBase: ProgressSummary,
    referenceLocalDate: String
) throws -> ProgressSummary {
    guard serverBase.currentStreakDays < Int.max else {
        throw LocalStoreError.validation("Progress currentStreakDays is too large to increment")
    }
    guard serverBase.activeReviewDays < Int.max else {
        throw LocalStoreError.validation("Progress activeReviewDays is too large to increment")
    }

    let currentStreakDays = serverBase.currentStreakDays + 1
    return ProgressSummary(
        currentStreakDays: currentStreakDays,
        longestStreakDays: max(serverBase.longestStreakDays, currentStreakDays),
        hasReviewedToday: true,
        lastReviewedOn: referenceLocalDate,
        activeReviewDays: serverBase.activeReviewDays + 1,
        streakFreeze: try progressStreakFreezeAfterEarningStreakDay(streakFreeze: serverBase.streakFreeze),
        isProvisional: serverBase.isProvisional
    )
}

private func validateProgressSeriesMergeInputs(
    serverBase: UserProgressSeries,
    pendingLocalOverlay: UserProgressSeries,
    localFallback: UserProgressSeries
) throws {
    guard
        serverBase.timeZone == pendingLocalOverlay.timeZone,
        serverBase.from == pendingLocalOverlay.from,
        serverBase.to == pendingLocalOverlay.to,
        serverBase.timeZone == localFallback.timeZone,
        serverBase.from == localFallback.from,
        serverBase.to == localFallback.to
    else {
        throw LocalStoreError.validation(
            """
            Progress merge inputs must share the same time range. \
            serverBase=\(serverBase.timeZone) \(serverBase.from)...\(serverBase.to), \
            pendingLocalOverlay=\(pendingLocalOverlay.timeZone) \(pendingLocalOverlay.from)...\(pendingLocalOverlay.to), \
            localFallback=\(localFallback.timeZone) \(localFallback.from)...\(localFallback.to).
            """
        )
    }
}

private func progressReviewRatingCountsByLocalDate(
    series: UserProgressSeries,
    sourceName: String
) throws -> [String: ProgressReviewRatingCounts] {
    var countsByLocalDate: [String: ProgressReviewRatingCounts] = [:]
    for progressDay in series.dailyReviews {
        let ratingCounts = try progressReviewRatingCounts(
            progressDay: progressDay,
            sourceName: sourceName
        )

        guard countsByLocalDate.updateValue(ratingCounts, forKey: progressDay.date) == nil else {
            throw LocalStoreError.validation(
                "Progress merge \(sourceName) contained a duplicate local date. localDate=\(progressDay.date)."
            )
        }
    }

    return countsByLocalDate
}

private func progressReviewRatingCounts(
    progressDay: ProgressDay,
    sourceName: String
) throws -> ProgressReviewRatingCounts {
    guard progressDay.reviewCount >= 0 else {
        throw LocalStoreError.validation(
            """
            Progress merge \(sourceName) contained a negative review count. \
            localDate=\(progressDay.date), reviewCount=\(progressDay.reviewCount).
            """
        )
    }

    let ratingCounts = ProgressReviewRatingCounts(
        againCount: progressDay.againCount,
        hardCount: progressDay.hardCount,
        goodCount: progressDay.goodCount,
        easyCount: progressDay.easyCount
    )
    let values: [(rating: String, count: Int)] = [
        ("again", ratingCounts.againCount),
        ("hard", ratingCounts.hardCount),
        ("good", ratingCounts.goodCount),
        ("easy", ratingCounts.easyCount),
    ]
    for value in values {
        guard value.count >= 0 else {
            throw LocalStoreError.validation(
                """
                Progress merge \(sourceName) contained a negative \(value.rating) review count. \
                localDate=\(progressDay.date), count=\(value.count).
                """
            )
        }
    }

    guard progressDay.reviewCount == ratingCounts.reviewCount else {
        throw LocalStoreError.validation(
            """
            Progress merge \(sourceName) review count must equal its rating-count total. \
            localDate=\(progressDay.date), reviewCount=\(progressDay.reviewCount), ratingTotal=\(ratingCounts.reviewCount).
            """
        )
    }

    return ratingCounts
}

private func validateProgressCountsInRange(
    localDates: Dictionary<String, ProgressReviewRatingCounts>.Keys,
    rangeLocalDates: Set<String>,
    sourceName: String,
    rangeDescription: String
) throws {
    for localDate in localDates where rangeLocalDates.contains(localDate) == false {
        throw LocalStoreError.validation(
            """
            Progress merge \(sourceName) contained a local date outside the merge range. \
            localDate=\(localDate), range=\(rangeDescription).
            """
        )
    }
}

func makeProgressSeriesFromReviewEvents(
    reviewEvents: [ProgressReviewEventSource],
    requestRange: ProgressRequestRange
) throws -> UserProgressSeries {
    let ratingCountsByLocalDate = try progressReviewRatingCountsByLocalDate(
        reviewEvents: reviewEvents,
        requestRange: requestRange
    )
    let activeReviewLocalDates = try progressActiveDatesFromReviewEvents(
        reviewEvents: reviewEvents,
        timeZone: requestRange.timeZone
    )
    let zeroFilledDays = try makeZeroFilledProgressDays(requestRange: requestRange)
    let progressDays: [ProgressDay] = zeroFilledDays.map { progressDay in
        let ratingCounts = ratingCountsByLocalDate[progressDay.date] ?? zeroProgressReviewRatingCounts()
        return ProgressDay(
            date: progressDay.date,
            reviewCount: ratingCounts.reviewCount,
            againCount: ratingCounts.againCount,
            hardCount: ratingCounts.hardCount,
            goodCount: ratingCounts.goodCount,
            easyCount: ratingCounts.easyCount
        )
    }
    let streakFreezeEvaluation = try evaluateProgressStreakFreeze(
        sortedActiveReviewLocalDates: activeReviewLocalDates.sorted(),
        today: requestRange.to,
        policy: progressStreakFreezePolicy
    )

    return makeProgressSeries(
        timeZone: requestRange.timeZone,
        from: requestRange.from,
        to: requestRange.to,
        dailyReviews: progressDays,
        streakDays: makeProgressStreakDays(
            range: zeroFilledDays.map(\.date),
            activeReviewDates: activeReviewLocalDates,
            evaluatedStreakDays: streakFreezeEvaluation.streakDays,
            today: requestRange.to
        ),
        summary: nil,
        generatedAt: nil,
        reviewHistoryWatermarks: []
    )
}

private func progressReviewRatingCountsByLocalDate(
    reviewEvents: [ProgressReviewEventSource],
    requestRange: ProgressRequestRange
) throws -> [String: ProgressReviewRatingCounts] {
    var ratingCountsByLocalDate: [String: ProgressReviewRatingCounts] = [:]

    for reviewEvent in reviewEvents {
        let localDate = try progressReviewEventLocalDate(
            reviewEvent: reviewEvent,
            fallbackTimeZone: requestRange.timeZone
        )
        if localDate < requestRange.from || localDate > requestRange.to {
            continue
        }

        let currentCounts = ratingCountsByLocalDate[localDate] ?? zeroProgressReviewRatingCounts()
        ratingCountsByLocalDate[localDate] = progressReviewRatingCountsByAddingRating(
            counts: currentCounts,
            rating: reviewEvent.rating
        )
    }

    return ratingCountsByLocalDate
}

func progressActiveDatesFromReviewEvents(
    reviewEvents: [ProgressReviewEventSource],
    timeZone: String
) throws -> Set<String> {
    return try Set(reviewEvents.map { reviewEvent in
        try progressReviewEventLocalDate(reviewEvent: reviewEvent, fallbackTimeZone: timeZone)
    })
}

func progressReviewEventLocalDate(
    reviewEvent: ProgressReviewEventSource,
    fallbackTimeZone: String
) throws -> String {
    guard let reviewedAtDate = parseIsoTimestamp(value: reviewEvent.reviewedAtClient) else {
        throw LocalStoreError.validation(
            "Progress reviewedAtClient timestamp is invalid: \(reviewEvent.reviewedAtClient)"
        )
    }

    let timeZone = try progressTimeZone(identifier: reviewEvent.reviewedTimeZone ?? fallbackTimeZone)
    let calendar = makeProgressStoreCalendar(timeZone: timeZone)
    return progressLocalDateStringForStore(date: reviewedAtDate, calendar: calendar)
}

private func zeroProgressReviewRatingCounts() -> ProgressReviewRatingCounts {
    ProgressReviewRatingCounts(
        againCount: 0,
        hardCount: 0,
        goodCount: 0,
        easyCount: 0
    )
}

private func progressReviewRatingCountsByAddingRating(
    counts: ProgressReviewRatingCounts,
    rating: ReviewRating
) -> ProgressReviewRatingCounts {
    switch rating {
    case .again:
        return ProgressReviewRatingCounts(
            againCount: counts.againCount + 1,
            hardCount: counts.hardCount,
            goodCount: counts.goodCount,
            easyCount: counts.easyCount
        )
    case .hard:
        return ProgressReviewRatingCounts(
            againCount: counts.againCount,
            hardCount: counts.hardCount + 1,
            goodCount: counts.goodCount,
            easyCount: counts.easyCount
        )
    case .good:
        return ProgressReviewRatingCounts(
            againCount: counts.againCount,
            hardCount: counts.hardCount,
            goodCount: counts.goodCount + 1,
            easyCount: counts.easyCount
        )
    case .easy:
        return ProgressReviewRatingCounts(
            againCount: counts.againCount,
            hardCount: counts.hardCount,
            goodCount: counts.goodCount,
            easyCount: counts.easyCount + 1
        )
    }
}

private func addProgressReviewRatingCounts(
    left: ProgressReviewRatingCounts,
    right: ProgressReviewRatingCounts
) -> ProgressReviewRatingCounts {
    ProgressReviewRatingCounts(
        againCount: left.againCount + right.againCount,
        hardCount: left.hardCount + right.hardCount,
        goodCount: left.goodCount + right.goodCount,
        easyCount: left.easyCount + right.easyCount
    )
}

private extension ProgressReviewRatingCounts {
    func includingEvidence(_ evidence: Self) -> Self {
        Self(
            againCount: max(againCount, evidence.againCount), hardCount: max(hardCount, evidence.hardCount),
            goodCount: max(goodCount, evidence.goodCount), easyCount: max(easyCount, evidence.easyCount)
        )
    }
}

extension ProgressReviewedAtClientSources {
    // An offline study session can span midnight. Only viewer-owned study actions can
    // revise historical buckets. Ordinary workspace history has no reviewer metadata.
    func includeEarlierStudy(
        in reports: inout ProgressStudyReports, additions: [ProgressReviewEventSource], scope: ProgressScopeKey
    ) throws {
        guard let series = reports.series?.serverBase, !studyWorkspaces.isEmpty else { return }
        let range = progressRequestRange(scopeKey: scope)
        let study = canonicalReviewEvents.filter { studyWorkspaces[$0.reviewEventId] != nil }
        let lowerBounds = try progressReviewRatingCountsByLocalDate(reviewEvents: study, requestRange: range)
        let deltas = try progressReviewRatingCountsByLocalDate(
            reviewEvents: additions.filter { studyWorkspaces[$0.reviewEventId] != nil }, requestRange: range
        )
        var days = Set<String>()
        reports.series?.serverBase.dailyReviews = try series.dailyReviews.map { day in
            guard day.date < scope.to, let evidence = lowerBounds[day.date] else { return day }
            let original = try progressReviewRatingCounts(progressDay: day, sourceName: "study")
            let counts = addProgressReviewRatingCounts(
                left: original, right: deltas[day.date] ?? zeroProgressReviewRatingCounts()
            ).includingEvidence(evidence)
            days.insert(day.date)
            return ProgressDay(
                date: day.date, reviewCount: counts.reviewCount, againCount: counts.againCount,
                hardCount: counts.hardCount, goodCount: counts.goodCount, easyCount: counts.easyCount
            )
        }
        let knownDates = series.confirmedActivityDates
        guard !days.isSubset(of: knownDates) else { return }
        let dates = knownDates.union(days)
        let activity = try makeProgressActivity(reviewDates: dates, today: scope.to)
        reports.series?.serverBase.streakDays = makeProgressStreakDays(
            range: series.streakDays.map(\.date), activeReviewDates: dates,
            evaluatedStreakDays: activity.streakDays, today: scope.to
        )
        if let summary = reports.summary, summary.serverBase.summary.activeReviewDays == knownDates.count,
           try makeProgressActivity(reviewDates: knownDates, today: scope.to).summary == summary.serverBase.summary {
            reports.summary?.serverBase.summary = activity.summary
        }
    }
}

func mergeProgressSeries(
    serverBase: UserProgressSeries,
    pendingLocalOverlay: UserProgressSeries,
    localFallback: UserProgressSeries,
    mergedActiveReviewDates: Set<String>
) throws -> UserProgressSeries {
    try validateProgressSeriesMergeInputs(
        serverBase: serverBase,
        pendingLocalOverlay: pendingLocalOverlay,
        localFallback: localFallback
    )

    let serverCounts = try progressReviewRatingCountsByLocalDate(series: serverBase, sourceName: "serverBase")
    let pendingCounts = try progressReviewRatingCountsByLocalDate(series: pendingLocalOverlay, sourceName: "pendingLocalOverlay")
    let localFallbackCounts = try progressReviewRatingCountsByLocalDate(series: localFallback, sourceName: "localFallback")
    let zeroFilledDays = try makeZeroFilledProgressDays(
        requestRange: ProgressRequestRange(
            timeZone: serverBase.timeZone,
            from: serverBase.from,
            to: serverBase.to
        )
    )
    let rangeLocalDates = Set(zeroFilledDays.map(\.date))
    let rangeDescription = "\(serverBase.from)...\(serverBase.to)"
    try validateProgressCountsInRange(
        localDates: serverCounts.keys,
        rangeLocalDates: rangeLocalDates,
        sourceName: "serverBase",
        rangeDescription: rangeDescription
    )
    try validateProgressCountsInRange(
        localDates: pendingCounts.keys,
        rangeLocalDates: rangeLocalDates,
        sourceName: "pendingLocalOverlay",
        rangeDescription: rangeDescription
    )
    try validateProgressCountsInRange(
        localDates: localFallbackCounts.keys,
        rangeLocalDates: rangeLocalDates,
        sourceName: "localFallback",
        rangeDescription: rangeDescription
    )
    let mergedDailyReviews: [ProgressDay] = zeroFilledDays.map { progressDay in
        let serverRatingCounts = serverCounts[progressDay.date] ?? zeroProgressReviewRatingCounts()
        let ratingCounts: ProgressReviewRatingCounts
        if progressDay.date == serverBase.to {
            let serverOverlayCounts = addProgressReviewRatingCounts(
                left: serverRatingCounts,
                right: pendingCounts[progressDay.date] ?? zeroProgressReviewRatingCounts()
            )
            let localFallbackRatingCounts = localFallbackCounts[progressDay.date] ?? zeroProgressReviewRatingCounts()
            ratingCounts = serverOverlayCounts.includingEvidence(localFallbackRatingCounts)
        } else {
            ratingCounts = serverRatingCounts
        }

        return ProgressDay(
            date: progressDay.date,
            reviewCount: ratingCounts.reviewCount,
            againCount: ratingCounts.againCount,
            hardCount: ratingCounts.hardCount,
            goodCount: ratingCounts.goodCount,
            easyCount: ratingCounts.easyCount
        )
    }
    let hasLocalReviewOnToday = (pendingCounts[serverBase.to]?.reviewCount ?? 0) > 0
        || (localFallbackCounts[serverBase.to]?.reviewCount ?? 0) > 0
    let streakDays = makeMergedProgressSeriesStreakDays(
        serverBase: serverBase,
        hasLocalReviewOnToday: hasLocalReviewOnToday
    )

    return makeProgressSeries(
        timeZone: serverBase.timeZone,
        from: serverBase.from,
        to: serverBase.to,
        dailyReviews: mergedDailyReviews,
        streakDays: streakDays,
        summary: nil,
        generatedAt: serverBase.generatedAt,
        reviewHistoryWatermarks: serverBase.reviewHistoryWatermarks
    )
}

private func makeMergedProgressSeriesStreakDays(
    serverBase: UserProgressSeries,
    hasLocalReviewOnToday: Bool
) -> [ProgressStreakDay] {
    guard hasLocalReviewOnToday else {
        return serverBase.streakDays
    }

    return serverBase.streakDays.map { streakDay in
        if streakDay.date == serverBase.to {
            return ProgressStreakDay(date: streakDay.date, state: .reviewed)
        }

        return streakDay
    }
}
