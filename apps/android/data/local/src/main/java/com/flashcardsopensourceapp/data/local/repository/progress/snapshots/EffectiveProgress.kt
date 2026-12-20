package com.flashcardsopensourceapp.data.local.repository.progress.snapshots

import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalDayCountEntity
import com.flashcardsopensourceapp.data.local.database.progress.CancelledAnswer
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReview
import com.flashcardsopensourceapp.data.local.model.progress.CloudDailyReviewPoint
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSeries
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakDayState
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSummary
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticePayload
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewHistoryWatermark
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakCorrection
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakEvidence
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.repository.progress.cache.observedStreak
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSeriesOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSummaryOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPendingReviewLocalDate
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPracticeInputs
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.supportsServerRefresh

internal data class ProgressReportHistory(
    val reviews: List<ProgressReviewHistoryWatermark>,
    val practice: ProgressPracticePayload?,
    val dates: ClosedRange<String>
) {
    constructor(summary: CloudProgressSummary?) : this(
        summary?.reviewHistoryWatermarks.orEmpty(), summary?.practice, "0000-01-01".."9999-12-31"
    )

    constructor(series: CloudProgressSeries?) : this(
        series?.reviewHistoryWatermarks.orEmpty(), series?.practice, series?.from.orEmpty()..series?.to.orEmpty()
    )

    val byWorkspace = reviews.associateBy { it.workspaceId }

    fun cancellation(workspace: String): Long = byWorkspace[workspace]?.cancellationSequenceId ?: 0L

    fun latestPractice(workspace: String, other: ProgressReportHistory): ProgressPracticePayload? {
        val mark = practice?.practiceHistoryWatermarks?.get(workspace) ?: -1L
        val otherMark = other.practice?.practiceHistoryWatermarks?.get(workspace) ?: -1L
        return if (otherMark > mark) other.practice else practice
    }

    fun mayIncludePractice(workspace: String): Boolean =
        practice?.totals?.answerCount != 0 && practice?.practiceHistoryWatermarks?.get(workspace) != 0L

    fun lacksCancellationDate(answer: CancelledAnswer, newer: ProgressReportHistory): Boolean {
        val sequence = answer.sequenceId ?: return false
        val workspace = answer.workspaceId
        if (sequence <= cancellation(workspace) || sequence > newer.cancellation(workspace)) return false
        if (answer.throughSequence != null && answer.localDate != null) return false
        if (answer.isPractice && !mayIncludePractice(workspace)) return false
        val prefix = if (answer.isPractice) practice?.practiceHistoryWatermarks?.get(workspace)
            else byWorkspace[workspace]?.reviewSequenceId
        return prefix != 0L && (answer.throughSequence == null || prefix == null || answer.throughSequence <= prefix)
    }

    // A report must include the original and precede the cancellation. A lost reply proves neither.
    fun removes(answer: CancelledAnswer): Boolean {
        val mark = byWorkspace[answer.workspaceId] ?: return false
        val sequence = answer.throughSequence ?: return false
        val original = if (answer.practiceCardId == null) mark.reviewSequenceId
            else practice?.practiceHistoryWatermarks?.get(answer.workspaceId) ?: return false
        if (sequence > original) return false
        val cancelled = mark.cancellationSequenceId ?: 0L
        return answer.sequenceId?.let { it > cancelled } ?: (!answer.dispatched || answer.afterCancellation >= cancelled)
    }
}

internal data class EffectiveProgress(
    val summary: CloudProgressSummary?,
    val checkpoint: CloudProgressSummary?,
    val series: CloudProgressSeries?,
    val practice: ProgressPracticeInputs,
    val reviewDates: Set<String>,
    val originalSummary: CloudProgressSummary?,
    val originalSeries: CloudProgressSeries?,
    val behind: Map<String, Long>,
    val streakEvidence: ProgressStreakEvidence
)

private data class CachedReport<T>(val value: T, val history: String)

internal fun ProgressObservedInputs.latestSummary(scope: ProgressSummaryScopeKey): Pair<String, CloudProgressSummary>? =
    latestSummaryEntry(scope)?.value

private fun ProgressObservedInputs.latestSummaryEntry(
    scope: ProgressSummaryScopeKey
): CachedReport<Pair<String, CloudProgressSummary>>? {
    val key = serializeProgressSummaryScopeKey(scope)
    return summaryCaches.asSequence()
        .filter { it.scopeId == scope.scopeId && it.timeZone == scope.timeZone && it.scopeKey <= key }
        .sortedByDescending { it.scopeKey }
        .firstNotNullOfOrNull { row ->
            row.toCloudProgressSummaryOrNull(practice.identity)?.let {
                CachedReport(row.scopeKey.substringAfterLast("::") to it, row.reviewHistoryWatermarksJson)
            }
        }
}

internal fun ProgressObservedInputs.latestSeries(period: ProgressSeriesScopeKey): CloudProgressSeries? =
    latestSeriesEntry(period)?.value

private fun ProgressObservedInputs.latestSeriesEntry(period: ProgressSeriesScopeKey): CachedReport<CloudProgressSeries>? =
    seriesCaches.asSequence()
        .filter { it.scopeId == period.scopeId && it.timeZone == period.timeZone && it.toLocalDate <= period.to }
        .sortedByDescending { it.toLocalDate }
        .firstNotNullOfOrNull { row ->
            row.toCloudProgressSeriesOrNull(practice.identity)?.let { CachedReport(it, row.reviewHistoryWatermarksJson) }
        }

internal fun ProgressObservedInputs.effectiveProgress(
    scope: ProgressSummaryScopeKey, period: ProgressSeriesScopeKey
): EffectiveProgress {
    val summaryEntry = latestSummaryEntry(scope)
    val checkpoint = summaryEntry?.value
    val summary = checkpoint?.second
    val seriesEntry = latestSeriesEntry(period)
    val series = seriesEntry?.value
    val summaryHistory = ProgressReportHistory(summary)
    val seriesHistory = ProgressReportHistory(series)
    val cursors = practice.versions.associate { it.workspaceId to it.cancellationCursor }
    val workspacesInReports = summaryHistory.byWorkspace.keys + seriesHistory.byWorkspace.keys
    val behind = workspacesInReports.filter {
        (cursors[it] ?: 0L) < maxOf(summaryHistory.cancellation(it), seriesHistory.cancellation(it))
    }.associateWith { workspace ->
        maxOf(summaryHistory.byWorkspace[workspace]?.reviewSequenceId ?: 0L,
            seriesHistory.byWorkspace[workspace]?.reviewSequenceId ?: 0L)
    }
    val local = if (behind.isEmpty()) practice else practice.copy(
        firstSequencesByDate = practice.firstSequencesByDate.mapValues { (workspace, dates) ->
            if (workspace !in behind) dates else {
                val mark = summaryHistory.latestPractice(workspace, seriesHistory)
                    ?.practiceHistoryWatermarks?.get(workspace) ?: Long.MAX_VALUE
                val pending = practice.study.getValue(workspace).practiceDatesAfter(mark)
                pending.associateWith { null } + dates.filterValues { it != null && it > mark }
            }
        }
    )
    val effects = local.cancellationCache.effects(checkpoint, series, summaryHistory, seriesHistory)
    val newerSummary = workspacesInReports.filter { summaryHistory.cancellation(it) > seriesHistory.cancellation(it) }
    val newerChart = workspacesInReports.filter { seriesHistory.cancellation(it) > summaryHistory.cancellation(it) }
    // A cancellation can arrive before the attempt that locates it on the calendar.
    val compatibleCheckpoint = checkpoint?.takeUnless {
        newerChart.any { workspace ->
            workspace in behind && (summaryHistory.byWorkspace[workspace]?.reviewSequenceId != 0L ||
                summaryHistory.mayIncludePractice(workspace))
        } || (newerChart.isNotEmpty() && effects.summaryGap)
    }
    val chartCoveredDates = mutableSetOf<String>()
    val uncoveredDates = buildSet {
        for ((workspace, state) in local.study) {
            val minimum = behind[workspace]
            val summaryMark = summaryHistory.byWorkspace[workspace]?.reviewSequenceId
            val seriesMark = seriesHistory.byWorkspace[workspace]?.reviewSequenceId
            for (day in state.reviewDays.values) {
                if (minimum != null && day.afterSequence < minimum) continue
                if (compatibleCheckpoint != null && summaryMark != null && day.throughSequence <= summaryMark &&
                    compatibleCheckpoint.second.excludes(day.localDate, compatibleCheckpoint.first)) continue
                // A retained chart supplies the server day even when device timezone rules differ.
                if (series != null && seriesMark != null && day.throughSequence <= seriesMark &&
                    day.localDate in series.from..series.to) {
                    chartCoveredDates.add(day.localDate)
                } else add(day.localDate)
            }
            for (review in state.unsequencedReviews) {
                if (minimum == null || !review.dispatched || review.afterSequence >= minimum) {
                    review.localDate?.let { add(it) }
                }
            }
        }
        if (!supportsServerRefresh(cloudSettings.cloudState) && syncStates.none { it.lastReviewSequenceId > 0L }) {
            addAll(createLocalFallbackActiveDates(scope, localDayCounts, workspaces.map { it.workspaceId }))
        }
    }
    val today = scope.referenceLocalDate
    val confirmedDates = if (newerSummary.isNotEmpty() && compatibleCheckpoint != null) {
        val (reference, report) = compatibleCheckpoint
        val laterDates = effects.laterDates
        val marks = report.practice?.practiceHistoryWatermarks
        val sameRawHistory = newerChart.isEmpty() && marks != null && marks == series?.practice?.practiceHistoryWatermarks &&
            marks.keys == summaryHistory.byWorkspace.keys && marks.keys == seriesHistory.byWorkspace.keys &&
            marks.keys.all { id ->
                summaryHistory.byWorkspace.getValue(id).reviewSequenceId ==
                    seriesHistory.byWorkspace.getValue(id).reviewSequenceId
            }
        val unchangedDates = if (sameRawHistory) progressActiveDatesFromSeries(series) else null
        val confirmed = report.confirmedStreakDates(reference, series, unchangedDates)
        confirmed.filterTo(mutableSetOf()) { date ->
            date in period.from..period.to && null !in laterDates && date !in laterDates && !report.excludes(date, reference)
        }
    } else emptySet()
    val incompletePractice = effects.practiceGap || newerSummary.any {
        it in behind && seriesHistory.mayIncludePractice(it)
    }
    val chart = series?.withoutCancelled(effects.chart, uncoveredDates + local.activeDates + confirmedDates)?.let { adjusted ->
        when {
            newerSummary.isEmpty() -> adjusted
            effects.reviewGap || newerSummary.any {
                it in behind && seriesHistory.byWorkspace[it]?.reviewSequenceId != 0L
            } -> null
            // An unlocated Practice cancellation cannot invalidate Review counts.
            incompletePractice -> {
                val dates = adjusted.dailyReviews.filter { it.reviewCount > 0 }.mapTo(mutableSetOf()) { it.date }
                dates.addAll(confirmedDates)
                adjusted.copy(streakDays = createProgressStreakDaysForRange(
                    dates, adjusted.from, adjusted.to, parseLocalDate(adjusted.to)
                ))
            }
            compatibleCheckpoint != null && progressActiveDatesFromSeries(adjusted).any { date ->
                date <= compatibleCheckpoint.first && compatibleCheckpoint.second.excludes(date, compatibleCheckpoint.first)
            } -> null
            else -> adjusted
        }
    }
    val chartDates = chart?.let(::progressActiveDatesFromSeries).orEmpty()
    val reviewDates = when {
        chart == null -> uncoveredDates + chartCoveredDates + confirmedDates
        confirmedDates.isEmpty() -> uncoveredDates
        else -> uncoveredDates + (confirmedDates - chartDates)
    }
    val active = reviewDates + local.activeDates
    val adjusted = compatibleCheckpoint?.let { (reference, base) ->
        base.withoutCancelled(effects.summary, active, chart, reference, newerChart.isNotEmpty())
    }
    val previous = compatibleCheckpoint?.first?.takeIf { it < today }
    val carried = previous?.let { requireNotNull(adjusted).advanceCheckpoint(parseLocalDate(it), parseLocalDate(today), active + chartDates) }
    val currentSeries = chart?.takeIf { it.from == period.from && it.to == period.to }
    val retainedDates = if (currentSeries == null) reviewDates + chartDates else reviewDates
    val checkpointDates = if (previous != null && adjusted != null && newerSummary.isNotEmpty()) {
        listOfNotNull(adjusted.lastReviewedOn, previous.takeIf { adjusted.hasReviewedToday })
    } else emptyList()
    val corrections = mutableListOf<ProgressStreakCorrection>()
    val summaryRanking = adjusted?.let { observedStreak(requireNotNull(summaryEntry).history) }
    if (adjusted != null && summary != null && adjusted.currentStreakDays < summary.currentStreakDays) {
        val lost = if (summary.hasReviewedToday && !adjusted.hasReviewedToday) checkpoint.first
            else summary.lastReviewedOn?.takeIf { it != adjusted.lastReviewedOn }
        if (lost != null) corrections.add(ProgressStreakCorrection(lost, summary.currentStreakDays))
    }
    var seriesRanking: String? = null
    var seriesStreakDays: Int? = null
    var seriesSupersedesSummary = false
    if (chart != null && !incompletePractice) {
        val observed = observedStreak(requireNotNull(seriesEntry).history)
        val days = chart.streakLength()
        val before = series.streakLength()
        val lost = if (effects.chart.byDate.isNotEmpty() && days < before) {
            series.streakDays.lastOrNull { it.state == CloudProgressStreakDayState.REVIEWED && it.date !in chartDates }
        } else null
        val complete = chart.streakDays.any { it.state == CloudProgressStreakDayState.MISSED }
        if (complete && chart.to >= period.from && (lost != null || observed != null || newerChart.isNotEmpty())) {
            val additions = active.filter { it in chart.from..today && it !in chartDates }
            val projected = if (chart.to == today && additions.all { it == today }) {
                days + additions.size
            } else {
                createLocalFallbackSummary(chartDates + additions, parseLocalDate(today)).currentStreakDays
            }
            // A surviving answer can bridge the last gap and expose an unknown prefix.
            val endpoint = parseLocalDate(today).minusDays(if (today in active || today in chartDates) 0L else 1L)
            if (endpoint.minusDays(projected.toLong()).toString() >= chart.from) {
                if (lost != null) corrections.add(ProgressStreakCorrection(lost.date, before))
                seriesStreakDays = projected
                seriesRanking = observed
                seriesSupersedesSummary = newerSummary.isEmpty() &&
                    (newerChart.isNotEmpty() || (effects.matchingReports && lost != null))
            }
        }
    }
    return EffectiveProgress(
        adjusted.takeIf { previous == null }, carried, currentSeries, local,
        retainedDates + checkpointDates,
        summary.takeIf { checkpoint?.first == today }, series.takeIf { currentSeries != null }, behind,
        ProgressStreakEvidence(
            corrections, summaryRanking, seriesRanking, seriesStreakDays, seriesSupersedesSummary
        )
    )
}

private fun CloudProgressSeries.streakLength(): Int = streakDays.asReversed().asSequence()
    .dropWhile { it.state == CloudProgressStreakDayState.PENDING }
    .takeWhile { it.state == CloudProgressStreakDayState.REVIEWED || it.state == CloudProgressStreakDayState.FROZEN }
    .count()

private fun CloudProgressSummary.excludes(date: String, reference: String): Boolean =
    activeReviewDays == 0 || (date == reference && !hasReviewedToday) ||
        (lastReviewedOn != null && (date > lastReviewedOn || (activeReviewDays == 1 && date != lastReviewedOn)))

private fun CloudProgressSummary.confirmedStreakDates(
    reference: String, series: CloudProgressSeries?, unchangedDates: Set<String>?
): Set<String> = buildSet {
    lastReviewedOn?.let(::add)
    if (hasReviewedToday) add(reference)
    if (currentStreakDays == 0) return@buildSet
    val end = parseLocalDate(reference).minusDays(if (hasReviewedToday) 0L else 1L)
    val start = end.minusDays(currentStreakDays - 1L)
    add(start.toString())
    if (series == null) return@buildSet
    // Every unchanged gap in the current streak spent a credit. If another freeze
    // would leave too little balance, all other chart dates from that point survived.
    val freeze = streakFreeze
    var spent = 0L
    var confirmedFrom = end.plusDays(1)
    for (point in series.streakDays.asReversed()) {
        val day = parseLocalDate(point.date)
        if (day > end) continue
        if (day <= start) break
        if (unchangedDates != null && point.date !in unchangedDates) spent += freeze.unitsPerCredit
        val days = end.toEpochDay() - day.toEpochDay() + 1
        val afterFreeze = (freeze.capacity - 1L) * freeze.unitsPerCredit - spent + days * freeze.earnedUnitsPerStreakDay
        if (freeze.balanceUnits > afterFreeze) confirmedFrom = day
    }
    if (confirmedFrom <= end) {
        val confirmed = confirmedFrom.toString()..end.toString()
        for (day in series.streakDays) {
            if (day.date in confirmed && (unchangedDates == null || day.date in unchangedDates)) add(day.date)
        }
    }
}

private fun CloudDailyReviewPoint.countFor(rating: ReviewRating): Int = when (rating) {
    ReviewRating.AGAIN -> againCount
    ReviewRating.HARD -> hardCount
    ReviewRating.GOOD -> goodCount
    ReviewRating.EASY -> easyCount
}

private fun CancelledAnswer.withReportedDate(
    series: CloudProgressSeries?, checkpoint: Pair<String, CloudProgressSummary>?
): CancelledAnswer {
    val summary = checkpoint?.second
    val rating = reviewRating ?: return this
    val date = if (summary?.activeReviewDays == 1) summary.lastReviewedOn else localDate
    if (date == null || (checkpoint != null && checkpoint.second.excludes(date, checkpoint.first))) {
        return copy(localDate = null)
    }
    if (series == null || date !in series.from..series.to) return copy(localDate = date)
    val point = series.dailyReviews.firstOrNull { it.date == date }
    // Sequence coverage proves inclusion, but cannot identify a conflicting rating bucket.
    return copy(localDate = date.takeIf { (point?.countFor(rating) ?: 0) > 0 })
}

internal class RemovedAnswers(answers: List<CancelledAnswer>, period: CloudProgressSeries?) {
    val byDate = answers.groupBy { it.localDate }.mapValues { (_, rows) -> rows.groupingBy { it.reviewRating }.eachCount() }
    val reviews = answers.count { it.reviewRating != null }
    val practice = answers.count {
        it.practiceCardId != null && (period == null || (it.localDate != null && it.localDate in period.from..period.to))
    }
}

internal data class CancellationEffects(
    val summary: RemovedAnswers,
    val chart: RemovedAnswers,
    val matchingReports: Boolean,
    val laterDates: Set<String?>,
    val summaryGap: Boolean,
    val reviewGap: Boolean,
    val practiceGap: Boolean
)

// The badge is recomputed on every grade. Reconcile history only when its cancellations
// or either report change, then apply the resulting day counts to the current active dates.
internal class ProgressCancellationCache(private val rows: List<Collection<CancelledAnswer>>) {
    private var lastCheckpoint: Pair<String, CloudProgressSummary>? = null
    private var lastSeries: CloudProgressSeries? = null
    private var lastEffects: CancellationEffects? = null

    @Synchronized
    fun effects(
        checkpoint: Pair<String, CloudProgressSummary>?, series: CloudProgressSeries?,
        summaryHistory: ProgressReportHistory, seriesHistory: ProgressReportHistory
    ): CancellationEffects {
        if (checkpoint == lastCheckpoint && series == lastSeries) lastEffects?.let { return it }
        val matching = checkpoint != null && series != null && summaryHistory.byWorkspace == seriesHistory.byWorkspace &&
            summaryHistory.practice?.practiceHistoryWatermarks == seriesHistory.practice?.practiceHistoryWatermarks
        val answers = rows.asSequence().flatten()
        val summary = answers.filter(summaryHistory::removes).map {
            it.withReportedDate(series.takeIf { matching }, checkpoint)
        }.toList()
        val chart = answers.filter(seriesHistory::removes).map {
            it.withReportedDate(series, checkpoint.takeIf { matching })
        }.toList()
        val gaps = answers.filter { seriesHistory.lacksCancellationDate(it, summaryHistory) }.toList()
        val laterDates = summary.mapTo(mutableSetOf()) { it.localDate }
        for (answer in answers) {
            val id = answer.workspaceId
            if (answer.throughSequence != null || answer.sequenceId == null ||
                answer.sequenceId <= summaryHistory.cancellation(id)) continue
            val covered = if (answer.isPractice) summaryHistory.mayIncludePractice(id)
                else summaryHistory.byWorkspace[id]?.reviewSequenceId != 0L
            if (covered) laterDates.add(answer.localDate)
        }
        val result = CancellationEffects(
            RemovedAnswers(summary, null), RemovedAnswers(chart, series), matching, laterDates,
            answers.any { summaryHistory.lacksCancellationDate(it, seriesHistory) },
            gaps.any { !it.isPractice }, gaps.any { it.isPractice }
        )
        lastCheckpoint = checkpoint
        lastSeries = series
        lastEffects = result
        return result
    }
}

private fun CloudDailyReviewPoint.without(removed: Map<ReviewRating?, Int>): CloudDailyReviewPoint {
    fun remaining(rating: ReviewRating, count: Int) = (count - (removed[rating] ?: 0)).coerceAtLeast(0)
    val again = remaining(ReviewRating.AGAIN, againCount)
    val hard = remaining(ReviewRating.HARD, hardCount)
    val good = remaining(ReviewRating.GOOD, goodCount)
    val easy = remaining(ReviewRating.EASY, easyCount)
    return CloudDailyReviewPoint(date, again + hard + good + easy, again, hard, good, easy)
}

private fun CloudProgressSeries.withoutCancelled(
    removals: RemovedAnswers, active: Set<String>
): CloudProgressSeries {
    val byDate = removals.byDate
    if (byDate.isEmpty()) return this
    val points = dailyReviews.map { point -> byDate[point.date]?.let(point::without) ?: point }
    val original = progressActiveDatesFromSeries(this)
    val retained = active.intersect(original) + points.filter { it.reviewCount > 0 }.map { it.date }
    val practiceOnly = streakDays.filter { it.state == CloudProgressStreakDayState.REVIEWED }
    val practiceSurvives = (practice?.totals?.answerCount ?: 0) > removals.practice
    val lost = streakDays.filter { day ->
        day.state == CloudProgressStreakDayState.REVIEWED && day.date in byDate && day.date !in retained &&
            !(practiceSurvives && practiceOnly.size == 1)
    }.map { it.date }.toSet()
    if (lost.isEmpty()) return copy(dailyReviews = points)
    val dates = original - lost
    val updated = createProgressStreakDaysForRange(dates, from, to, parseLocalDate(to))
    val first = lost.min()
    return copy(dailyReviews = points, streakDays = updated.mapIndexed { i, day ->
        if (day.date < first) streakDays[i] else day
    })
}

private fun CloudProgressSummary.withoutCancelled(
    removals: RemovedAnswers, active: Set<String>, chart: CloudProgressSeries?, today: String, newerChart: Boolean
): CloudProgressSummary {
    if (removals.byDate.isEmpty() && !newerChart) return this
    val dates = chart?.let(::progressActiveDatesFromSeries).orEmpty()
    val lost = removals.byDate.keys.filterNotNullTo(mutableSetOf())
    if (newerChart && hasReviewedToday && chart != null && today in chart.from..chart.to && today !in dates) lost.add(today)
    val survivingReview = (insights?.totalReviews ?: 0) > removals.reviews
    val survivingPractice = (practice?.totals?.answerCount ?: 0) > removals.practice
    if (!newerChart && activeReviewDays == 1 && (survivingReview || survivingPractice)) {
        lastReviewedOn?.let { lost.remove(it) }
    }
    lost.removeAll(active + dates)
    val base = if (removals.reviews > 0 || newerChart) copy(insights = null) else this
    if (lost.isEmpty()) return base
    // Reconstruct the historical prefix before adding any date absent from the report.
    val matching = chart != null && chart.reviewHistoryWatermarks == reviewHistoryWatermarks &&
        chart.practice?.practiceHistoryWatermarks == practice?.practiceHistoryWatermarks
    val known = dates.takeIf { matching }.orEmpty() + listOfNotNull(lastReviewedOn, today.takeIf { hasReviewedToday }) + lost
    val previous = known - lost
    if (lost.size == activeReviewDays || (known.size == activeReviewDays && known.all { it <= today })) {
        val surviving = if (lost.size == activeReviewDays) emptySet() else previous
        return createLocalFallbackSummary(surviving, parseLocalDate(today)).copy(
            reviewHistoryWatermarks = reviewHistoryWatermarks, insights = base.insights, practice = practice
        )
    }
    val removeToday = hasReviewedToday && today in lost
    val streak = (currentStreakDays - if (removeToday) 1 else 0).coerceAtLeast(0)
    val freeze = streakFreeze
    val balance = if (!removeToday || freeze.balanceUnits == freeze.capacity * freeze.unitsPerCredit) freeze.balanceUnits
        else (freeze.balanceUnits - freeze.earnedUnitsPerStreakDay).coerceAtLeast(0)
    return base.copy(
        currentStreakDays = streak,
        longestStreakDays = if (longestStreakDays == currentStreakDays) streak else longestStreakDays,
        activeReviewDays = (activeReviewDays - lost.size).coerceAtLeast(0),
        hasReviewedToday = hasReviewedToday && !removeToday,
        lastReviewedOn = if (lastReviewedOn in lost) previous.maxOrNull() else lastReviewedOn,
        streakFreeze = freeze.copy(
            balanceUnits = balance, availableCredits = balance / freeze.unitsPerCredit,
            nextCreditProgressUnits = balance % freeze.unitsPerCredit
        )
    )
}

internal fun ProgressObservedInputs.personalReviews(behind: Map<String, Long>): List<PersonalReview> {
    val owner = practice.identity?.ownerKey ?: return emptyList()
    val pending = practice.study.values.flatMap { it.unsequencedReviews }
        .associateBy { it.workspaceId to it.actionId }.toMutableMap()
    return buildList {
        for (row in heavyInputs.reviewsByOwner[owner].orEmpty()) {
            val key = row.workspaceId to row.actionId
            val study = practice.study[row.workspaceId] ?: continue
            if (row.actionId in study.cancellationsById) continue
            val unsequenced = pending.remove(key)
            if (row.throughSequence != null) add(row) else if (unsequenced != null) add(unsequenced)
        }
        addAll(pending.values)
    }.filter { !it.dispatched || it.afterSequence >= (behind[it.workspaceId] ?: 0L) }
}

private fun PersonalReview.isCoveredBy(marks: Map<String, Long>): Boolean =
    throughSequence != null && throughSequence <= (marks[workspaceId] ?: 0L)

internal fun List<PersonalReview>.outsideReport(series: CloudProgressSeries?): List<PersonalReview> {
    if (series == null) return this
    val marks = series.reviewHistoryWatermarks.associate { it.workspaceId to it.reviewSequenceId }
    return filterNot { it.isCoveredBy(marks) }
}

internal fun List<PersonalReview>.personalDayCounts(timeZone: String): List<ProgressLocalDayCountEntity> =
    filter { it.localDate != null }.groupBy { it.workspaceId to requireNotNull(it.localDate) }.map { (key, rows) ->
        val counts = rows.groupingBy { it.rating }.eachCount()
        ProgressLocalDayCountEntity(
            timeZone, key.first, key.second, rows.size, counts[ReviewRating.AGAIN] ?: 0, counts[ReviewRating.HARD] ?: 0,
            counts[ReviewRating.GOOD] ?: 0, counts[ReviewRating.EASY] ?: 0
        )
    }

internal fun List<PersonalReview>.reviewOverlay(series: CloudProgressSeries): List<ProgressPendingReviewLocalDate> {
    val marks = series.reviewHistoryWatermarks.associate { it.workspaceId to it.reviewSequenceId }
    val byDate = series.dailyReviews.associateBy { it.date }
    return filter { it.localDate != null }.groupBy { it.localDate to it.rating }.flatMap { (key, rows) ->
        val point = byDate[key.first] ?: return@flatMap emptyList()
        val outside = rows.filterNot { it.isCoveredBy(marks) }
        val covered = rows.size - outside.size
        val available = (point.countFor(key.second) - covered).coerceAtLeast(0)
        val added = outside.count { row -> !row.dispatched || marks[row.workspaceId]?.let { row.afterSequence >= it } == true }
        outside.take(maxOf(added, outside.size - available)).map {
            ProgressPendingReviewLocalDate(it.workspaceId, point.date, it.rating)
        }
    }
}
