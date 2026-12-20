import Foundation

extension StudyStackEntry {
    var progressEvent: ProgressReviewEventSource? {
        guard let rating = payload.rating else { return nil }
        return ProgressReviewEventSource(
            reviewEventId: actionId, reviewedAtClient: occurredAt, reviewedTimeZone: payload.timeZone, rating: rating
        )
    }
}

extension ProgressReviewEventSource {
    var qualified: ProgressQualifiedReviewEventSource? {
        rating == .again ? nil : ProgressQualifiedReviewEventSource(reviewEventId: reviewEventId, reviewedAtClient: reviewedAtClient)
    }
}

func progressReportTimestamp(_ value: String) throws -> Int64 {
    guard let millis = parseStrictIsoTimestampEpochMillis(value: value) else {
        throw LocalStoreError.validation("Invalid progress report timestamp: \(value)")
    }
    return millis
}

enum ProgressInclusion {
    case present, absent, unknown
}

struct ProgressReviewEvidence: Hashable, Sendable {
    let after: Int64?
    let through: Int64?
    let firstAfterCursor: Int64?
}

private func reviewInclusion(
    workspaceId: String, evidence: ProgressReviewEvidence?, absentThrough: Int64?,
    marks: [ProgressReviewHistoryWatermark]
) -> ProgressInclusion {
    guard let mark = marks.first(where: { $0.workspaceId == workspaceId }) else { return .unknown }
    if let cursor = evidence?.firstAfterCursor, mark.reviewSequenceId > cursor { return .present }
    if let through = evidence?.through, through <= mark.reviewSequenceId { return .present }
    if mark.reviewSequenceId <= (evidence?.after ?? absentThrough ?? 0) { return .absent }
    return .unknown
}

struct ProgressPendingUndo: Hashable, Sendable {
    let review: ProgressReviewEvidence?
    let workspaceId: String
    let event: ProgressReviewEventSource
    let cardId: String
    let kind: StudyKind
    let practiceSequence: Int64?
    let absentThrough: Int64?

    func inclusion(marks: [ProgressReviewHistoryWatermark], practice: ProgressPracticePayload?) -> ProgressInclusion {
        if kind == .reviewRating {
            return reviewInclusion(workspaceId: workspaceId, evidence: review, absentThrough: absentThrough, marks: marks)
        }
        guard let practice, let mark = practice.practiceHistoryWatermarks.first(where: { $0.workspaceId == workspaceId })
        else { return .unknown }
        if let practiceSequence { return practiceSequence <= mark.practiceSequenceId ? .present : .absent }
        return mark.practiceSequenceId <= (absentThrough ?? 0) || practice.practice.answerCount == 0 ? .absent : .unknown
    }
}

extension ReviewModeStore {
    func progressReviewEvidence() throws -> [String: ProgressReviewEvidence] {
        let rows = try core.query(
            sql: """
            SELECT action_id, after_sequence, through_sequence, first_after_cursor
            FROM study_progress_reviews WHERE workspace_id = ? AND owner_id = ?
            """, values: scope.bindings
        ) { statement in
            (DatabaseCore.columnText(statement: statement, index: 0), ProgressReviewEvidence(
                after: DatabaseCore.columnOptionalInt64(statement: statement, index: 1),
                through: DatabaseCore.columnOptionalInt64(statement: statement, index: 2),
                firstAfterCursor: DatabaseCore.columnOptionalInt64(statement: statement, index: 3)
            ))
        }
        return Dictionary(uniqueKeysWithValues: rows)
    }

    func progressCancellationCheckpoint() throws -> (cursor: Int64, hasMore: Bool) {
        try core.query(
            sql: "SELECT cursor, cancellations_have_more FROM study_state WHERE workspace_id = ? AND owner_id = ?",
            values: scope.bindings
        ) { statement in
            (cursor: DatabaseCore.columnInt64(statement: statement, index: 0),
             hasMore: DatabaseCore.columnInt64(statement: statement, index: 1) == 1)
        }.first ?? (cursor: 0, hasMore: false)
    }

    // A shared cancellation can arrive before either the personal stack or the raw rating.
    // It may invalidate a ranking, but cannot establish personal ownership.
    func leaderboardCancellations(missingThrough: Int64?) throws -> [ProgressQualifiedReviewEventSource] {
        try core.query(
            sql: """
            WITH cancelled(action_id, reviewed_at_client, sequence) AS (
                SELECT c.action_id, r.reviewed_at_client, c.cancellation_sequence
                FROM study_cancellations c LEFT JOIN review_events r
                  ON r.workspace_id = c.workspace_id AND r.review_event_id = c.action_id
                WHERE c.workspace_id = :workspace AND c.owner_id = :owner AND c.kind = 'review_rating'
                  AND (r.rating IS NULL OR r.rating > 0)
                UNION ALL SELECT NULL, NULL, :missing WHERE :missing IS NOT NULL
            )
            SELECT action_id, reviewed_at_client,
                (SELECT MIN(first_seen) FROM study_progress_observations o WHERE o.workspace_id = :workspace
                 AND o.owner_id = :owner AND o.cancellation_sequence >= cancelled.sequence)
            FROM cancelled
            """, values: scope.bindings + [missingThrough.map(SQLiteValue.integer) ?? .null]
        ) { statement in
            ProgressQualifiedReviewEventSource(
                reviewEventId: DatabaseCore.columnOptionalText(statement: statement, index: 0),
                reviewedAtClient: DatabaseCore.columnOptionalText(statement: statement, index: 1),
                cancelled: true, cancelledBy: DatabaseCore.columnOptionalInt64(statement: statement, index: 2)
            )
        }
    }

    func pendingProgressUndos(
        confirmed: [String: ProgressReviewEvidence], absentThrough: [String: Int64], practiceCursor: Int64
    ) throws -> [ProgressPendingUndo] {
        try core.query(
            sql: """
            SELECT o.payload_json, a.practice_sequence_id
            FROM outbox o LEFT JOIN practice_answers a ON a.attempt_id = o.entity_id
                AND a.workspace_id = o.workspace_id AND a.owner_id = json_extract(o.payload_json, '$.ownerId')
            WHERE o.workspace_id = ? AND json_extract(o.payload_json, '$.ownerId') = ?
              AND o.entity_type = 'study_undo'
              AND NOT EXISTS (SELECT 1 FROM study_cancellations c WHERE c.workspace_id = o.workspace_id
                AND c.owner_id = json_extract(o.payload_json, '$.ownerId') AND c.action_id = o.entity_id)
            """, values: scope.bindings
        ) { statement -> ProgressPendingUndo? in
            let json = DatabaseCore.columnText(statement: statement, index: 0)
            let entry = try core.decoder.decode(PendingStudyWrite.self, from: Data(json.utf8)).entry
            guard let event = entry.progressEvent else { return nil }
            return ProgressPendingUndo(
                review: confirmed[entry.actionId], workspaceId: scope.workspaceId, event: event,
                cardId: entry.payload.cardId, kind: entry.payload.kind,
                practiceSequence: DatabaseCore.columnOptionalInt64(statement: statement, index: 1),
                absentThrough: entry.payload.kind == .practiceRating && absentThrough[entry.actionId] != Int64.max
                    ? practiceCursor : absentThrough[entry.actionId]
            )
        }.compactMap { $0 }
    }
}

private extension UserProgressSummary {
    func coversReviews(in series: UserProgressSeries) -> Bool {
        let marks = series.reviewHistoryWatermarks
        return !marks.isEmpty && marks.count == reviewHistoryWatermarks.count && marks.allSatisfy { earlier in
            reviewHistoryWatermarks.contains {
                $0.workspaceId == earlier.workspaceId && $0.cancellationSequenceId == earlier.cancellationSequenceId
                    && $0.reviewSequenceId >= earlier.reviewSequenceId
            }
        }
    }
}

struct ProgressUndoActivity: Equatable, Sendable {
    var summary: ProgressSummary?
    var states: [String: ProgressStreakDayState] = [:]
}

struct ProgressStudyReports {
    var summary: PersistedProgressSummaryServerBase?
    var series: PersistedProgressSeriesServerBase?
    var activity: ProgressConfirmedActivity?
    var undoActivity = ProgressUndoActivity()
    var removedDates = Set<String>()
    var needsRefresh = false

    mutating func apply(
        _ sources: ProgressReviewedAtClientSources, scope: ProgressScopeKey, evidence: ProgressStudyReports
    ) throws {
        let saved = activity
        let summaryBase = evidence.summary?.serverBase
        let seriesBase = evidence.series?.serverBase
        var omitted = [String: [ReviewRating]]()
        var practiceDays = Set<String>()
        var summaryDays = Set<String>()
        var uncertainSummaryDays = Set<String>()
        let savedOnly = summary == nil && series == nil
        var possibleReviewUndos = [String: Int]()
        var confirmedReviewUndos = [String: Int]()
        var confirmedPracticeUndos = 0
        var ambiguousReviews = [String: [ReviewRating]]()
        var possibleLifetimePracticeUndos = 0
        var possiblePeriodPracticeUndos = 0
        for undo in sources.undos {
            let day = try progressReviewEventLocalDate(reviewEvent: undo.event, fallbackTimeZone: scope.timeZone)
            let stale = sources.staleWorkspaces.contains(undo.workspaceId)
            var confirmedReview = false
            if let summaryBase {
                let inclusion = undo.inclusion(marks: summaryBase.reviewHistoryWatermarks, practice: summaryBase.practicePayload)
                if inclusion == .unknown || stale {
                    needsRefresh = true
                    uncertainSummaryDays.insert(day)
                }
                if undo.kind == .reviewRating && inclusion != .absent {
                    possibleReviewUndos[day, default: 0] += 1
                    summary?.serverBase.insights = nil
                }
                if !stale && inclusion == .present {
                    if undo.kind == .reviewRating {
                        confirmedReview = true
                        confirmedReviewUndos[day, default: 0] += 1
                    } else {
                        confirmedPracticeUndos += 1
                    }
                    summaryDays.insert(day)
                    removedDates.insert(day)
                } else if savedOnly && !stale && inclusion == .unknown && undo.absentThrough != Int64.max {
                    removedDates.insert(day)
                }
                if undo.kind == .practiceRating && inclusion != .absent { possibleLifetimePracticeUndos += 1 }
            }
            if summaryBase == nil && seriesBase == nil && saved?.dates.contains(day) == true
                && undo.absentThrough != Int64.max {
                removedDates.insert(day)
                needsRefresh = true
            }
            guard !stale, let seriesBase, (seriesBase.from...seriesBase.to).contains(day) else { continue }
            let inclusion = undo.inclusion(marks: seriesBase.reviewHistoryWatermarks, practice: seriesBase.practicePayload)
            if inclusion == .unknown { needsRefresh = true }
            if undo.kind == .practiceRating && inclusion != .absent {
                practiceDays.insert(day)
                possiblePeriodPracticeUndos += 1
            }
            // Without a current report, an ambiguous answer cannot establish a surviving saved day.
            let uncertainSavedAnswer = savedOnly && inclusion == .unknown && undo.absentThrough != Int64.max
            if confirmedReview && inclusion == .unknown && !uncertainSavedAnswer {
                ambiguousReviews[day, default: []].append(undo.event.rating)
            }
            guard inclusion == .present || uncertainSavedAnswer else { continue }
            removedDates.insert(day)
            if undo.kind == .reviewRating {
                omitted[day, default: []].append(undo.event.rating)
            }
        }
        guard !removedDates.isEmpty else { return }
        var surviving = Set<String>()
        var reportedReviews = [String: ReportedReviews]()
        for event in sources.canonicalReviewEvents {
            let day = try progressReviewEventLocalDate(reviewEvent: event, fallbackTimeZone: scope.timeZone)
            surviving.insert(day)
            let id = event.reviewEventId
            guard let summaryBase, let workspace = sources.studyWorkspaces[id] else { continue }
            func inclusion(in marks: [ProgressReviewHistoryWatermark]) -> ProgressInclusion {
                reviewInclusion(
                    workspaceId: workspace, evidence: sources.reviewEvidence[id], absentThrough: sources.absentThrough[id],
                    marks: marks
                )
            }
            guard inclusion(in: summaryBase.reviewHistoryWatermarks) == .present else { continue }
            if !ambiguousReviews.isEmpty, let seriesBase, inclusion(in: seriesBase.reviewHistoryWatermarks) == .absent {
                // The series overlay adds these separately, even when their grade matches a cached answer.
                reportedReviews[day, default: ReportedReviews()].additions += 1
            } else {
                reportedReviews[day, default: ReportedReviews()].byRating[event.rating, default: 0] += 1
            }
        }
        var reportedPractice = Set<String>()
        for (workspace, days) in sources.practiceDays {
            let mark = summaryBase?.practicePayload?.practiceHistoryWatermarks.first { $0.workspaceId == workspace }
            for day in days {
                surviving.insert(day.date)
                if day.isReported(through: mark) { reportedPractice.insert(day.date) }
            }
        }
        for entries in sources.confirmedPractice.values {
            surviving.formUnion(try progressActiveDatesFromReviewEvents(
                reviewEvents: entries.compactMap(\.progressEvent), timeZone: scope.timeZone
            ))
        }
        let current = try evidence.summary.map(ProgressStreakCheckpoint.init)
        let bestDay = summaryBase?.insights?.bestDayBeforeToday
        if let bestDay, bestDay.reviewCount > possibleReviewUndos[bestDay.date, default: 0] {
            surviving.insert(bestDay.date)
            undoActivity.states[bestDay.date] = .reviewed
        }
        let coversSeries = seriesBase.map { summaryBase?.coversReviews(in: $0) == true } ?? false
        if let current, let insights = summaryBase?.insights, !confirmedReviewUndos.isEmpty {
            var knownDays = summaryDays.union(reportedPractice).union(reportedReviews.keys).union(current.dates)
            if let bestDay { knownDays.insert(bestDay.date) }
            if coversSeries, let seriesBase {
                for day in seriesBase.dailyReviews where day.reviewCount > 0 { knownDays.insert(day.date) }
            }
            for day in confirmedReviewUndos.keys {
                let minimum = insights.minimumReviews(on: day, checkpoint: current, knownDays: knownDays)
                if minimum > possibleReviewUndos[day, default: 0] {
                    surviving.insert(day)
                    undoActivity.states[day] = .reviewed
                }
            }
        }
        // A positive remainder in either mode identifies the date on a one-day report.
        if let summaryBase, summaryBase.summary.activeReviewDays == 1, let day = summaryBase.summary.lastReviewedOn,
           (summaryBase.practicePayload?.practice.answerCount ?? 0) > possibleLifetimePracticeUndos
            || (summaryBase.insights?.totalReviews ?? 0) > possibleReviewUndos.values.reduce(0, +) {
            surviving.insert(day)
        }
        if let seriesBase {
            var days = seriesBase.dailyReviews.map { $0.removing(omitted[$0.date] ?? []) }
            if !ambiguousReviews.isEmpty, coversSeries, let current, let insights = summaryBase?.insights {
                days = insights.reconcilingReviews(
                    days, referenceDate: current.referenceDate, ambiguous: ambiguousReviews,
                    confirmed: confirmedReviewUndos, surviving: reportedReviews
                )
            }
            series?.serverBase.dailyReviews = days
            surviving.formUnion(days.compactMap { $0.reviewCount > 0 ? $0.date : nil })
            let credited = seriesBase.confirmedActivityDates
            if credited.count == 1, (seriesBase.practicePayload?.practice.answerCount ?? 0) > possiblePeriodPracticeUndos {
                surviving.formUnion(credited)
            }
            for day in seriesBase.dailyReviews where day.reviewCount == 0 && !practiceDays.contains(day.date) {
                if credited.contains(day.date) { surviving.insert(day.date) }
            }
        }
        removedDates.subtract(surviving)
        guard let first = removedDates.min() else { return }
        var dates = (seriesBase?.confirmedActivityDates ?? []).union(saved?.dates ?? [])
        var evaluated = seriesBase?.streakDays.filter {
            !removedDates.contains($0.date) && ($0.state != .pending || $0.date >= scope.to)
        } ?? []
        let removesReportedDay = !summaryDays.isDisjoint(with: removedDates)
        // Unhydrated attempts can share a Review day. A multi-day total cannot place them.
        let missingPractice = summaryBase?.practicePayload.map { payload in
            payload.practice.answerCount > confirmedPracticeUndos && payload.practiceHistoryWatermarks.contains {
                $0.practiceSequenceId > sources.practiceCursors[$0.workspaceId, default: 0]
            }
        } ?? false
        if !uncertainSummaryDays.isDisjoint(with: removedDates) || (removesReportedDay && missingPractice) {
            summary = nil
            needsRefresh = true
        } else if let current, removesReportedDay || summary == nil {
            dates.formUnion(reportedPractice)
            dates.formUnion(reportedReviews.keys)
            dates.formUnion(current.dates)
            dates.formUnion(summaryDays)
            if let bestDay { dates.insert(bestDay.date) }
            let reported = dates.filter { $0 <= (current.summary.lastReviewedOn ?? "") }
            let effective = dates.subtracting(removedDates).union(surviving)
            if let replay = try current.replayingUndo(
                reported: reported, effective: effective, firstRemoved: first,
                priorCheckpoints: saved?.priorCheckpoints ?? [], visibleRange: scope.from...scope.to
            ) {
                summary?.serverBase.summary = replay.summary
                undoActivity.summary = replay.summary
                evaluated += replay.streakDays
                for day in evaluated where (scope.from...scope.to).contains(day.date) {
                    undoActivity.states[day.date] = day.state
                }
                for day in effective where (scope.from...scope.to).contains(day) {
                    undoActivity.states[day] = .reviewed
                }
            } else {
                summary = nil
                needsRefresh = true
            }
        }
        if let seriesBase {
            series?.serverBase.streakDays = makeProgressStreakDays(
                range: seriesBase.streakDays.map(\.date),
                activeReviewDates: dates.subtracting(removedDates).union(surviving),
                evaluatedStreakDays: evaluated, today: scope.to
            )
        }
    }
}

private extension ProgressStreakCheckpoint {
    // Match the original lifetime totals and freeze balance before applying local changes.
    func replayingUndo(
        reported: Set<String>, effective: Set<String>, firstRemoved: String,
        priorCheckpoints: [ProgressStreakCheckpoint], visibleRange: ClosedRange<String>
    ) throws -> (summary: ProgressSummary, streakDays: [ProgressStreakDay])? {
        let today = visibleRange.upperBound
        if reported.count == summary.activeReviewDays,
           try makeProgressActivity(reviewDates: reported, today: referenceDate).summary == summary {
            return try makeProgressActivity(reviewDates: effective, today: today)
        }
        // The saved summary itself may predate a grade present only in the series.
        for prior in [self] + priorCheckpoints {
            let last = prior.summary.lastReviewedOn ?? ""
            // A local answer in an already evaluated gap can change the checkpoint's freeze balance.
            guard prior.referenceDate <= firstRemoved, last < firstRemoved,
                  !effective.contains(where: { $0 > last && $0 < prior.referenceDate }) else { continue }
            let before = try prior.advancedActivity(activeDates: reported.union(prior.dates), today: referenceDate)
            guard before.summary == summary else { continue }
            var replay = try prior.advancedActivity(activeDates: effective.union(prior.dates), today: today)
            // A continuing streak proves every completed gap since its last answer was frozen.
            if prior.summary.currentStreakDays > 0 {
                let next = try progressShiftLocalDateForStore(value: last, offsetDays: 1)
                var date = max(next, visibleRange.lowerBound)
                while date < prior.referenceDate && date < today {
                    replay.streakDays.append(ProgressStreakDay(date: date, state: .frozen))
                    date = try progressShiftLocalDateForStore(value: date, offsetDays: 1)
                }
            }
            return replay
        }
        return nil
    }
}

private struct ReportedReviews {
    var byRating: [ReviewRating: Int] = [:]
    var additions = 0

    var total: Int { byRating.values.reduce(0, +) + additions }
}

private extension ProgressInsights {
    // The server selects the earliest maximum. An absent best means no historical Reviews.
    func historicalReviewLimit(on day: String) -> Int {
        guard let best = bestDayBeforeToday, best.reviewCount > 0 else { return 0 }
        return day < best.date ? best.reviewCount - 1 : best.reviewCount
    }

    // Lifetime Reviews prove activity without a grade only when every other active date is capped.
    func minimumReviews(on day: String, checkpoint: ProgressStreakCheckpoint, knownDays: Set<String>) -> Int {
        let summary = checkpoint.summary
        guard summary.activeReviewDays > 1, knownDays.count <= summary.activeReviewDays,
              let last = summary.lastReviewedOn, day <= last, last <= checkpoint.referenceDate,
              last < checkpoint.referenceDate || day == last else { return 0 }
        guard let best = bestDayBeforeToday else { return day == checkpoint.referenceDate ? totalReviews : 0 }
        guard best.reviewCount > 0 else { return 0 }
        // Unplaced active dates can still tie the best.
        let (capacity, overflow) = best.reviewCount.multipliedReportingOverflow(by: summary.activeReviewDays - 1)
        guard !overflow else { return 0 }
        let otherCapacity = capacity - knownDays.count { $0 != day && $0 < best.date }
        guard totalReviews > otherCapacity else { return 0 }
        let minimum = totalReviews - otherCapacity
        guard day == checkpoint.referenceDate || minimum <= historicalReviewLimit(on: day) else { return 0 }
        return minimum
    }

    func reconcilingReviews(
        _ days: [ProgressDay], referenceDate: String, ambiguous: [String: [ReviewRating]],
        confirmed: [String: Int], surviving: [String: ReportedReviews]
    ) -> [ProgressDay] {
        // A series and personal history can prove the same surviving Reviews. The best day includes removals.
        var minimum = surviving
        for day in days where day.reviewCount > 0 {
            let certain = day.removing(ambiguous[day.date] ?? [])
            minimum[day.date, default: ReportedReviews()].byRating.merge(certain.ratingCounts, uniquingKeysWith: max)
        }
        var proven = minimum.mapValues(\.total)
        for (day, count) in confirmed { proven[day, default: 0] += count }
        if let best = bestDayBeforeToday { proven[best.date] = best.reviewCount }
        let accounted = proven.values.reduce(0, +)
        return days.map { day in
            guard ambiguous[day.date] != nil, let floor = minimum[day.date] else { return day }
            let subtotal = proven[day.date, default: 0]
            var maximum = totalReviews - (accounted - subtotal)
            if day.date < referenceDate {
                maximum = min(maximum, historicalReviewLimit(on: day.date))
            }
            let slots = max(0, maximum - confirmed[day.date, default: 0] - floor.total)
            var certain = floor.byRating
            let candidates = day.ratingCounts.filter { $0.value > certain[$0.key, default: 0] }
            let extra = candidates.reduce(0) { $0 + ($1.value - certain[$1.key, default: 0]) }
            guard extra > slots else { return day }
            // If several grades compete for the same slots, only the lower bounds are known.
            if candidates.count == 1, let rating = candidates.keys.first {
                certain[rating, default: 0] += slots
            }
            return ProgressDay(date: day.date, counts: certain)
        }
    }
}

private extension ProgressDay {
    var ratingCounts: [ReviewRating: Int] {
        [.again: againCount, .hard: hardCount, .good: goodCount, .easy: easyCount]
    }

    init(date: String, counts: [ReviewRating: Int]) {
        self.init(
            date: date, reviewCount: counts.values.reduce(0, +),
            againCount: counts[.again, default: 0], hardCount: counts[.hard, default: 0],
            goodCount: counts[.good, default: 0], easyCount: counts[.easy, default: 0]
        )
    }

    func removing(_ ratings: [ReviewRating]) -> Self {
        guard !ratings.isEmpty else { return self }
        var counts = ratingCounts
        for rating in ratings where counts[rating, default: 0] > 0 {
            counts[rating, default: 0] -= 1
        }
        return ProgressDay(date: date, counts: counts)
    }
}

extension ProgressReviewedAtClientSources {
    func leaderboardEvents(excludedIds: Set<String>) -> [ProgressQualifiedReviewEventSource] {
        var events = settledUndoEvents + canonicalQualifiedReviewEvents
        for undo in undos where undo.kind == .reviewRating {
            guard var qualified = undo.event.qualified else { continue }
            qualified.cancelled = true
            events.append(qualified)
        }
        for index in events.indices {
            guard let id = events[index].reviewEventId else { continue }
            events[index].studyAction = studyWorkspaces[id] != nil
            events[index].excludedFromSnapshot = excludedIds.contains(id)
        }
        return events
    }

    func additions(to series: UserProgressSeries?) -> [ProgressReviewEventSource] {
        guard let series else { return pendingReviewEvents }
        let pendingIds = Set(pendingReviewEvents.map(\.reviewEventId))
        return canonicalReviewEvents.filter { event in
            let id = event.reviewEventId
            guard let workspaceId = studyWorkspaces[id] else { return pendingIds.contains(id) }
            return reviewInclusion(
                workspaceId: workspaceId, evidence: reviewEvidence[id], absentThrough: absentThrough[id],
                marks: series.reviewHistoryWatermarks
            ) == .absent
        }
    }
}
