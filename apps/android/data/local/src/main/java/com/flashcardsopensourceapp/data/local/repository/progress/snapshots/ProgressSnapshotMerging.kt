package com.flashcardsopensourceapp.data.local.repository.progress.snapshots

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.progress.CancelledAnswer
import com.flashcardsopensourceapp.data.local.database.review.PracticeProgressCounts
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.progress.CloudDailyReviewPoint
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressReviewSchedule
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSeries
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakDay
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakDayState
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakFreeze
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSummary
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeCard
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeDetails
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticePayload
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticePeriod
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeTotals
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSnapshotSource
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummarySnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.reviewModeOwnerForWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.loadCurrentWorkspaceOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPracticeInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.loadProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.matchesProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.supportsServerRefresh
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal data class ProgressPracticeRequest(
    val inputs: ProgressPracticeInputs,
    val settings: CloudSettings,
    val scope: ProgressSeriesScopeKey,
    val lifetime: ProgressReportHistory,
    val series: ProgressReportHistory
)

internal fun ProgressObservedInputs.practiceRequest(clock: ProgressClockSnapshot): ProgressPracticeRequest {
    val scope = createProgressSeriesScopeKey(cloudSettings, clock.today, clock.zoneId)
    val summary = latestSummary(createProgressSummaryScopeKey(cloudSettings, clock.today, clock.zoneId))?.second
    val chart = latestSeries(scope)
    return ProgressPracticeRequest(
        practice, cloudSettings, scope, ProgressReportHistory(summary), ProgressReportHistory(chart)
    )
}

internal suspend fun ProgressPracticeRequest.loadPracticeSnapshot(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore
): ProgressPracticeSnapshot? {
    val identity = inputs.identity ?: return null
    val cancellationCursors = inputs.versions.associate { it.workspaceId to it.cancellationCursor }
    val behind = (lifetime.byWorkspace.keys + series.byWorkspace.keys).filterTo(mutableSetOf()) { id ->
        (cancellationCursors[id] ?: 0L) < maxOf(lifetime.cancellation(id), series.cancellation(id))
    }
    val cursors = inputs.versions.associate { it.workspaceId to it.lastPracticeSequenceId }
    val rawComplete = listOfNotNull(
        lifetime.practice?.practiceHistoryWatermarks, series.practice?.practiceHistoryWatermarks
    ).all { marks -> marks.all { (workspace, sequence) -> (cursors[workspace] ?: 0L) >= sequence } }
    val fallbackHydrated = !supportsServerRefresh(settings.cloudState) ||
        (rawComplete && inputs.versions.all { it.hasHydratedPracticeHistory })
    return database.withTransaction {
        if (!database.matchesProgressPracticeIdentity(settings, identity)) return@withTransaction null
        val emptyLifetime = lifetime.practice?.totals?.answerCount == 0 && (series.practice == null ||
            series.practice.practiceHistoryWatermarks?.all { (id, mark) ->
                lifetime.cancellation(id) >= series.cancellation(id) &&
                    (lifetime.practice.practiceHistoryWatermarks?.get(id) ?: -1L) >= mark
            } == true)
        val current = series.dates == scope.from..scope.to
        val expired = if (current || emptyLifetime || (rawComplete && behind.isEmpty())) null else
            expiredSeriesFloor(database, identity.ownerKey, behind, cancellationCursors)
        val period = PracticeCards(database, preferencesStore, inputs, scope.from, scope.to)
        // A positive lifetime base may need its own older prefix. Reuse the current period read for the newer one.
        val periodCounts = if (expired == null) emptyMap() else inputs.versions.associate { state ->
            val id = state.workspaceId
            id to period.loadCounts(id, series.latestPractice(id, lifetime))
        }
        val range = period.merge(
            if (emptyLifetime) lifetime.practice else series.practice.takeIf { current },
            if (emptyLifetime) lifetime else series, lifetime, behind, fallbackHydrated, expired = null, periodCounts
        )
        val all = PracticeCards(database, preferencesStore, inputs, lifetime.dates.start, lifetime.dates.endInclusive)
            .merge(lifetime.practice, lifetime, series, behind, fallbackHydrated, expired, periodCounts)
        val floors = listOfNotNull(all.totals, range.totals)
        val bounded = if (floors.any { it.answerCount > 0 }) ProgressPracticeTotals(
            floors.maxOf { it.answerCount }, floors.maxOf { it.distinctCardCount }
        ) else all.totals
        val result = if (bounded == all.totals) all else ProgressPracticePeriod(bounded, null, 0, isHistoryLoading = true)
        ProgressPracticeSnapshot(identity, scope, result, range)
    }
}

// Expired dates still bound lifetime totals. Apply later losses without reading the old range again.
private suspend fun ProgressPracticeRequest.expiredSeriesFloor(
    database: AppDatabase, owner: String, behind: Set<String>, cursors: Map<String, Long>
): ProgressPracticeTotals? {
    val totals = series.practice?.totals ?: return null
    val marks = series.practice.practiceHistoryWatermarks ?: return null
    if (totals.answerCount == 0) return null
    var answerLosses = 0L
    var cardLosses = 0L
    for (id in inputs.study.keys + behind) {
        if (!series.mayIncludePractice(id)) continue
        val cancelled = inputs.study[id]?.cancelled.orEmpty()
        val cursor = maxOf(cursors[id] ?: 0L, series.cancellation(id))
        val missing = lifetime.missingAfter(id, cursor, cancelled)
        answerLosses += missing
        cardLosses += missing
        val mark = marks[id]
        val lostCards = mutableSetOf<String>()
        for (answer in cancelled) {
            if (!answer.isPractice || (answer.localDate != null && answer.localDate !in series.dates)) continue
            val unlocated = answer.throughSequence == null && answer.sequenceId != null &&
                answer.sequenceId > series.cancellation(id)
            if (!unlocated && !series.removes(answer)) continue
            answerLosses++
            val card = answer.practiceCardId
            if (card == null) cardLosses++ else lostCards.add(card)
        }
        cardLosses += lostCards.count { card ->
            mark == null || !database.reviewModeDao().hasCoveredCard(
                owner, id, card, series.dates.start, series.dates.endInclusive, mark
            )
        }
    }
    if (answerLosses >= totals.answerCount) return null
    val remaining = totals.answerCount - answerLosses.toInt()
    return ProgressPracticeTotals(remaining, (totals.distinctCardCount - cardLosses.toInt()).coerceIn(1, remaining))
}

// An empty report covering the raw attempt proves its Undo is already in this cancellation prefix.
private fun ProgressReportHistory.missingAfter(id: String, cursor: Long, cancellations: Collection<CancelledAnswer>): Long {
    val latest = cancellation(id)
    if (latest <= cursor) return 0L
    val mark = practice?.practiceHistoryWatermarks?.get(id)
    val known = cancellations.count { answer ->
        val sequence = answer.sequenceId
        if (sequence != null) return@count sequence > cursor && sequence <= latest
        answer.isPractice && answer.afterCancellation >= cursor && answer.afterCancellation < latest &&
            practice?.totals?.answerCount == 0 && mark != null && answer.throughSequence != null &&
            answer.throughSequence <= mark && answer.localDate != null && answer.localDate in dates
    }
    return (latest - cursor - known).coerceAtLeast(0L)
}

// Every attempt outside the proven prefix and suffix could already account for one of the new cards.
private fun PracticeProgressCounts.distinctAdditions(prefix: PracticeProgressCounts, additions: Int): Int {
    val uncertain = answerCount - prefix.coveredAnswers - additions
    return (distinctCardCount - prefix.coveredCards - uncertain).coerceAtLeast(0)
}

private data class PracticeCards(
    val database: AppDatabase,
    val preferencesStore: CloudPreferencesStore,
    val inputs: ProgressPracticeInputs,
    val from: String,
    val to: String
) : ProgressPracticeDetails {
    private val identity = requireNotNull(inputs.identity)
    private val owner = identity.ownerKey
    private val workspaceIds = identity.workspaceBindings.keys.toList()

    suspend fun loadCounts(id: String, prefix: ProgressPracticePayload?): PracticeProgressCounts =
        database.reviewModeDao().loadPracticeProgressCounts(
            owner, id, from, to, prefix?.practiceHistoryWatermarks?.get(id), prefix?.baseRowId
        )

    suspend fun merge(
        base: ProgressPracticePayload?,
        history: ProgressReportHistory,
        other: ProgressReportHistory,
        behind: Set<String>,
        hydrated: Boolean,
        expired: ProgressPracticeTotals?,
        periodCounts: Map<String, PracticeProgressCounts>
    ): ProgressPracticePeriod {
        val staleWorkspaces = behind.filterTo(mutableSetOf()) { history.cancellation(it) < other.cancellation(it) }
        val unobserved = staleWorkspaces.filterNot(inputs.study::containsKey).sumOf { id ->
            minOf(other.cancellation(id) - history.cancellation(id), base?.practiceHistoryWatermarks?.get(id) ?: Long.MAX_VALUE)
        }
        var unresolved = 0L
        var removedAnswers = unobserved
        var removedCards = unobserved
        var localAnswers = 0
        var localCards = 0
        var coveredAnswers = 0
        var coveredCards = 0
        var newAnswers = 0
        var newCards = 0
        var expiredAnswers = expired?.answerCount ?: 0
        var expiredCards = expired?.distinctCardCount ?: 0
        var localPrefixComplete = true
        var hasUnfinishedNewerPage = false
        for (state in inputs.versions) {
            val id = state.workspaceId
            val stale = id in staleWorkspaces
            val latest = if (stale) other else history
            val coveredThrough = base?.practiceHistoryWatermarks?.get(id)
            val chartMark = if (expired == null) null else other.practice?.practiceHistoryWatermarks?.get(id)
            val needsBase = base != null && coveredThrough != null && base.totals.answerCount > 0
            val prefix = if (stale || base == null || (expired != null && !needsBase)) {
                history.latestPractice(id, other)
            } else history.practice
            val watermark = prefix?.practiceHistoryWatermarks?.get(id)
            val counts = periodCounts[id]?.takeIf { expired == null } ?: loadCounts(id, prefix)
            val cancellations = inputs.study.getValue(id).cancelled
            val distinctAdditions = counts.distinctAdditions(counts, counts.newAnswers)
            if (chartMark != null && chartMark > 0L) {
                val evidence = if (chartMark > (watermark ?: -1L)) periodCounts.getValue(id) else counts
                val complete = state.lastPracticeSequenceId >= maxOf(chartMark, watermark ?: 0L)
                val settled = complete && id !in behind
                val additions = if (settled) evidence.answerCount - evidence.coveredAnswers else evidence.newAnswers
                expiredAnswers += additions
                // A dispatched Undo can hide a card locally while the chart still counts it.
                if (complete && cancellations.none {
                        it.isPractice && it.sequenceId == null && it.dispatched && it.afterCancellation < other.cancellation(id)
                    }) {
                    expiredCards += counts.distinctAdditions(evidence, additions)
                }
            }
            if (coveredThrough != null) {
                val removed = cancellations.filter { answer ->
                    answer.isPractice && answer.localDate != null && answer.localDate in from..to && history.removes(answer)
                }
                removedAnswers += removed.size
                removedCards += removed.mapNotNull { it.practiceCardId }.distinct().count {
                    !database.reviewModeDao().hasCoveredCard(owner, id, it, from, to, coveredThrough)
                }
            }
            val unseen = coveredThrough?.let { (it - state.lastPracticeSequenceId).coerceAtLeast(0L) }
            val unlocated = if (unseen == 0L) 0 else cancellations.count {
                it.isPractice && it.sequenceId != null && it.sequenceId > history.cancellation(id) &&
                    (it.throughSequence == null || (coveredThrough == null && it.localDate != null && it.localDate in from..to))
            }
            unresolved += minOf(unlocated.toLong(), unseen ?: Long.MAX_VALUE)
            if (id in behind) {
                if (stale && base != null && coveredThrough != 0L) {
                    val cursor = maxOf(state.cancellationCursor, history.cancellation(id))
                    val missing = latest.missingAfter(id, cursor, cancellations)
                    val covered = if (coveredThrough == null || coveredThrough == watermark) counts else loadCounts(id, base)
                    // Charge each possible loss once across the older prefix and the intervening answers.
                    val suffix = (counts.coveredAnswers - covered.coveredAnswers).coerceAtLeast(0)
                    val suffixCards = if (unseen == 0L) (counts.coveredCards - covered.coveredCards).coerceAtLeast(0) else 0
                    newAnswers += (suffix - missing).coerceAtLeast(0L).toInt()
                    newCards += (suffixCards - missing).coerceAtLeast(0L).toInt()
                    val remaining = unseen?.let { (it - unlocated).coerceAtLeast(0L) }
                    fun prefixLoss(known: Int, added: Int): Long = if (remaining == null) missing else
                        minOf((missing - added).coerceAtLeast(0L), known + remaining)
                    removedAnswers += prefixLoss(covered.coveredAnswers, suffix)
                    removedCards += prefixLoss(covered.coveredCards, suffixCards)
                }
                localPrefixComplete = false
                val cursor = if (coveredThrough == 0L) maxOf(state.cancellationCursor, history.cancellation(id))
                    else state.cancellationCursor
                val missing = latest.missingAfter(id, cursor, cancellations)
                val survivingAnswers = (counts.coveredAnswers - missing).coerceAtLeast(0L).toInt()
                newAnswers += counts.newAnswers
                localAnswers += counts.newAnswers + survivingAnswers
                val surviving = (counts.coveredCards - missing).coerceAtLeast(0L).toInt()
                val provenCards = maxOf(counts.newCards, surviving + distinctAdditions)
                localCards += provenCards
                if (chartMark == 0L) {
                    expiredAnswers += counts.newAnswers + survivingAnswers
                    expiredCards += provenCards
                }
                if (coveredThrough == 0L) {
                    newAnswers += survivingAnswers
                    newCards += provenCards
                } else if (coveredThrough != null && watermark != null && watermark >= coveredThrough &&
                    state.lastPracticeSequenceId >= watermark) {
                    newCards += distinctAdditions
                }
                continue
            }
            localAnswers += counts.answerCount
            localCards += counts.distinctCardCount
            if (chartMark == 0L) {
                expiredAnswers += counts.answerCount
                expiredCards += counts.distinctCardCount
            }
            coveredAnswers += counts.coveredAnswers
            coveredCards += counts.coveredCards
            if (watermark != null && state.lastPracticeSequenceId >= watermark) {
                if (!state.hasHydratedPracticeHistory && state.lastPracticeSequenceId > watermark) {
                    hasUnfinishedNewerPage = true
                }
                newAnswers += counts.answerCount - counts.coveredAnswers
                newCards += counts.distinctCardCount - counts.coveredCards
            } else {
                localPrefixComplete = false
                newAnswers += counts.newAnswers
            }
        }

        // The stream watermark is lifetime-wide. Only this period's prefix needs to
        // account for the server totals, even if another workspace has older history.
        val local = ProgressPracticeTotals(maxOf(localAnswers, expiredAnswers), maxOf(localCards, expiredCards))
        if (base == null) {
            val complete = expired == null && hydrated && behind.isEmpty()
            val totals = local.takeIf { complete || local.answerCount > 0 }
            return ProgressPracticePeriod(
                totals, if (complete) this else null, if (complete) localCards else 0, isHistoryLoading = !complete
            )
        }
        val answers = (base.totals.answerCount - removedAnswers - unresolved).coerceAtLeast(0L).toInt()
        val cards = (base.totals.distinctCardCount - removedCards - unresolved).coerceAtLeast(0L).toInt()
            .coerceIn(minOf(1, answers), answers)
        if (expired == null && behind.isEmpty() && unresolved == 0L && coveredAnswers == answers && coveredCards == cards) {
            return ProgressPracticePeriod(local, this, localCards, isHistoryLoading = hasUnfinishedNewerPage)
        }
        // An unseen card may already be in the missing prefix. Only add distinct
        // cards for workspaces whose entire prefix is accounted for.
        val totals = ProgressPracticeTotals(
            maxOf(answers + newAnswers, local.answerCount),
            maxOf(cards + newCards, local.distinctCardCount)
        )
        if (expired != null || ((unresolved > 0 || staleWorkspaces.isNotEmpty()) && base.totals.answerCount > 0)) {
            return ProgressPracticePeriod(totals.takeIf { it.answerCount > 0 }, null, 0, isHistoryLoading = true)
        }
        val legacyComplete = behind.isEmpty() && base.practiceHistoryWatermarks == null && hydrated && totals == local
        val localDetails = localPrefixComplete && localCards > 0 && inputs.versions.all { it.hasHydratedPracticeHistory }
        return if (legacyComplete || localDetails) {
            ProgressPracticePeriod(totals, this, localCards, isHistoryLoading = totals != local)
        } else {
            ProgressPracticePeriod(totals, null, 0, isHistoryLoading = true)
        }
    }

    override suspend fun loadPage(offset: Int): List<ProgressPracticeCard> = withContext(Dispatchers.IO) {
        require(offset >= 0) { "Invalid Practice history offset $offset." }
        requireCurrentOwner()
        val cards = database.reviewModeDao().loadPracticeProgressCards(
            owner, workspaceIds, from, to, ProgressPracticeDetails.pageSize, offset
        )
        requireCurrentOwner()
        cards
    }

    private suspend fun requireCurrentOwner() {
        val workspace = loadCurrentWorkspaceOrNull(database, preferencesStore)?.workspaceId
        check(workspace != null && workspace in workspaceIds &&
            preferencesStore.reviewModeOwnerForWorkspace(database, workspace) == owner &&
            database.loadProgressPracticeIdentity(owner, workspaceIds) == identity
        ) { "Account or workspace changed while loading Practice history." }
    }
}

internal data class ProgressRenderedSeriesSummaryContext(
    val activeDates: Set<String>
)

internal fun ProgressSummarySnapshot.withPractice(
    inputs: ProgressSummaryStoreInputs,
    localDates: Set<String>,
    series: ProgressRenderedSeriesSummaryContext?
): ProgressSummarySnapshot {
    val identity = inputs.practice.identity
    val practice = inputs.practiceSnapshot?.takeIf { it.scopeKey == inputs.seriesScopeKey && it.identity == identity }
    val today = scopeKey.referenceLocalDate
    val seriesDates = series?.activeDates.orEmpty()
    val summaryDates = listOfNotNull(serverBase?.lastReviewedOn, today.takeIf { serverBase?.hasReviewedToday == true })
    val combined = localDates + seriesDates + summaryDates
    // New answers must not stand in for missing days of the cached streak.
    val replay = if (serverBase == null) {
        inputs.checkpoint == null && seriesDates.any { it !in localDates }
    } else {
        val covered = summaryDates.toSet() +
            inputs.practice.coveredDates(serverBase.practice?.practiceHistoryWatermarks) +
            inputs.seriesServerBase?.datesCoveredBy(serverBase, seriesDates).orEmpty()
        covered.size == serverBase.activeReviewDays && localDates.any { it < today && it !in covered }
    }
    val summary = if (replay) {
        createLocalFallbackSummary(combined, inputs.today).copy(
            reviewHistoryWatermarks = renderedSummary.reviewHistoryWatermarks,
            insights = renderedSummary.insights,
            practice = renderedSummary.practice
        )
    } else renderedSummary
    val totals = practice?.lifetime?.totals
    val rendered = if (practice == null || totals == summary.practice?.totals) summary else summary.copy(
        practice = totals?.let { ProgressPracticePayload(it, serverBase?.practice?.practiceHistoryWatermarks) }
    )
    val overlay = inputs.originalBase != null && rendered != inputs.originalBase
    return copy(
        serverBase = inputs.originalBase,
        practiceIdentity = identity,
        renderedSummary = rendered,
        source = if (overlay) ProgressSnapshotSource.SERVER_BASE_WITH_LOCAL_OVERLAY else source,
        isApproximate = isApproximate || overlay
    )
}

private fun CloudProgressSeries.datesCoveredBy(summary: CloudProgressSummary, activeDates: Set<String>): Set<String> {
    val cancellations = summary.reviewHistoryWatermarks.associate { it.workspaceId to it.cancellationSequenceId }
    if (reviewHistoryWatermarks.any { it.cancellationSequenceId != cancellations[it.workspaceId] }) return emptySet()
    val reviews = summary.reviewHistoryWatermarks.associate { it.workspaceId to it.reviewSequenceId }
    if (reviewHistoryWatermarks.any { it.reviewSequenceId > (reviews[it.workspaceId] ?: 0L) }) return emptySet()
    val marks = summary.practice?.practiceHistoryWatermarks
    val seriesMarks = practice?.practiceHistoryWatermarks
    if (practice != null && (seriesMarks == null || seriesMarks.any { (workspace, cursor) ->
            cursor > (marks?.get(workspace) ?: 0L)
        })
    ) {
        return dailyReviews.filter { it.reviewCount > 0 }.mapTo(mutableSetOf()) { it.date }
    }
    return activeDates
}

internal fun ProgressSeriesSnapshot.withPractice(
    inputs: ProgressSeriesStoreInputs,
    localDates: Set<String>
): ProgressSeriesSnapshot {
    val identity = inputs.practice.identity
    val practice = inputs.practiceSnapshot?.takeIf { it.scopeKey == scopeKey && it.identity == identity }
    val knownDates = serverBase?.let(::progressActiveDatesFromSeries).orEmpty()
    val firstChange = localDates.filter {
        it >= scopeKey.from && it < scopeKey.to && it !in knownDates
    }.minOrNull()
    val days = if (serverBase != null && firstChange != null) {
        val updated = createProgressStreakDaysForRange(
            localDates + knownDates, scopeKey.from, scopeKey.to, parseLocalDate(scopeKey.to)
        )
        updated.mapIndexed { index, day -> if (day.date < firstChange) serverBase.streakDays[index] else day }
    } else renderedSeries.streakDays
    val totals = practice?.period?.totals
    val rendered = renderedSeries.copy(
        streakDays = days,
        practice = if (practice == null || totals == renderedSeries.practice?.totals) renderedSeries.practice else {
            totals?.let { ProgressPracticePayload(it, serverBase?.practice?.practiceHistoryWatermarks) }
        }
    )
    val overlay = inputs.originalBase != null && hasProgressSeriesOverlay(inputs.originalBase, rendered)
    return copy(
        practice = practice,
        serverBase = inputs.originalBase,
        practiceIdentity = identity,
        renderedSeries = rendered,
        source = if (overlay) ProgressSnapshotSource.SERVER_BASE_WITH_LOCAL_OVERLAY else source,
        isApproximate = isApproximate || overlay
    )
}

internal fun createProgressSummarySnapshot(
    scopeKey: ProgressSummaryScopeKey,
    localFallback: CloudProgressSummary,
    localFallbackActiveDates: Set<String>,
    serverBase: CloudProgressSummary?,
    renderedSeriesContext: ProgressRenderedSeriesSummaryContext?,
    cloudState: CloudAccountState
): ProgressSummarySnapshot {
    val renderedSummary = when {
        serverBase == null -> localFallback
        else -> mergeProgressSummary(
            base = serverBase,
            localFallbackActiveDates = localFallbackActiveDates,
            renderedSeriesContext = renderedSeriesContext,
            referenceLocalDate = scopeKey.referenceLocalDate
        )
    }
    val hasLocalOverlay = serverBase?.let { base ->
        renderedSummary != base
    } ?: false
    val source = when {
        serverBase == null -> ProgressSnapshotSource.LOCAL_ONLY
        hasLocalOverlay -> ProgressSnapshotSource.SERVER_BASE_WITH_LOCAL_OVERLAY
        else -> ProgressSnapshotSource.SERVER_BASE
    }
    return ProgressSummarySnapshot(
        scopeKey = scopeKey,
        renderedSummary = renderedSummary,
        localFallback = localFallback,
        serverBase = serverBase,
        source = source,
        isApproximate = source == ProgressSnapshotSource.LOCAL_ONLY ||
            hasLocalOverlay ||
            cloudState == CloudAccountState.DISCONNECTED ||
            cloudState == CloudAccountState.LINKING_READY
    )
}

internal fun createProgressSeriesSnapshot(
    scopeKey: ProgressSeriesScopeKey,
    localFallback: CloudProgressSeries,
    serverBase: CloudProgressSeries?,
    pendingLocalOverlay: CloudProgressSeries,
    activeReviewDateSet: Set<String>,
    cloudState: CloudAccountState
): ProgressSeriesSnapshot {
    val renderedSeries = if (serverBase == null) {
        localFallback
    } else {
        mergeProgressSeries(
            base = serverBase,
            pendingLocalOverlay = pendingLocalOverlay,
            localFallback = localFallback,
            activeReviewDateSet = activeReviewDateSet
        )
    }
    val hasLocalOverlay = serverBase?.let { base ->
        hasProgressSeriesOverlay(
            base = base,
            renderedSeries = renderedSeries
        )
    } ?: false
    val source = when {
        serverBase == null -> ProgressSnapshotSource.LOCAL_ONLY
        hasLocalOverlay -> ProgressSnapshotSource.SERVER_BASE_WITH_LOCAL_OVERLAY
        else -> ProgressSnapshotSource.SERVER_BASE
    }
    return ProgressSeriesSnapshot(
        scopeKey = scopeKey,
        renderedSeries = renderedSeries,
        localFallback = localFallback,
        serverBase = serverBase,
        pendingLocalOverlay = pendingLocalOverlay,
        source = source,
        isApproximate = source == ProgressSnapshotSource.LOCAL_ONLY ||
            hasLocalOverlay ||
            cloudState == CloudAccountState.DISCONNECTED ||
            cloudState == CloudAccountState.LINKING_READY
    )
}

internal fun createProgressReviewScheduleSnapshot(
    scopeKey: ProgressReviewScheduleScopeKey,
    localFallback: CloudProgressReviewSchedule,
    serverBase: CloudProgressReviewSchedule?,
    hasPendingScheduleImpactingCardChanges: Boolean,
    pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    isLocalReviewScheduleScopeHydrated: Boolean,
    workspaceIds: List<String>,
    cloudState: CloudAccountState
): ProgressReviewScheduleSnapshot {
    validateProgressReviewScheduleBuckets(
        buckets = localFallback.buckets,
        totalCards = localFallback.totalCards
    )
    serverBase?.let { base ->
        validateProgressReviewScheduleBuckets(
            buckets = base.buckets,
            totalCards = base.totalCards
        )
    }

    val canUseLocalScheduleOverlay = serverBase?.let { base ->
        hasPendingScheduleImpactingCardChanges &&
            canReplaceReviewScheduleWithLocalOverlay(
                localFallback = localFallback,
                serverBase = base,
                pendingCardUpsertOutboxEntries = pendingCardUpsertOutboxEntries,
                isLocalReviewScheduleScopeHydrated = isLocalReviewScheduleScopeHydrated,
                workspaceIds = workspaceIds
            )
    } ?: false
    val renderedSchedule = when {
        serverBase == null -> localFallback
        canUseLocalScheduleOverlay -> localFallback
        else -> serverBase
    }
    val source = when {
        serverBase == null -> ProgressSnapshotSource.LOCAL_ONLY
        canUseLocalScheduleOverlay -> ProgressSnapshotSource.SERVER_BASE_WITH_LOCAL_OVERLAY
        else -> ProgressSnapshotSource.SERVER_BASE
    }
    return ProgressReviewScheduleSnapshot(
        scopeKey = scopeKey,
        renderedSchedule = renderedSchedule,
        localFallback = localFallback,
        serverBase = serverBase,
        source = source,
        isApproximate = source == ProgressSnapshotSource.LOCAL_ONLY ||
            hasPendingScheduleImpactingCardChanges ||
            cloudState == CloudAccountState.DISCONNECTED ||
            cloudState == CloudAccountState.LINKING_READY
    )
}

internal fun mergeProgressSummary(
    base: CloudProgressSummary,
    localFallbackActiveDates: Set<String>,
    renderedSeriesContext: ProgressRenderedSeriesSummaryContext?,
    referenceLocalDate: String
): CloudProgressSummary {
    val hasReferenceDateReviewOverlay = progressHasReferenceDateReviewOverlay(
        serverBase = base,
        localFallbackActiveDates = localFallbackActiveDates,
        renderedSeriesActiveDates = renderedSeriesContext?.activeDates,
        referenceLocalDate = referenceLocalDate
    )
    val referenceDateReviewDelta = if (hasReferenceDateReviewOverlay) 1 else 0
    val renderedCurrentStreakDays = base.currentStreakDays + referenceDateReviewDelta

    return base.copy(
        currentStreakDays = renderedCurrentStreakDays,
        longestStreakDays = maxOf(
            base.longestStreakDays,
            renderedCurrentStreakDays
        ),
        hasReviewedToday = base.hasReviewedToday || hasReferenceDateReviewOverlay,
        lastReviewedOn = if (hasReferenceDateReviewOverlay) {
            referenceLocalDate
        } else {
            base.lastReviewedOn
        },
        activeReviewDays = base.activeReviewDays + referenceDateReviewDelta,
        streakFreeze = progressStreakFreezeWithReferenceDateOverlay(
            base = base,
            hasReferenceDateReviewOverlay = hasReferenceDateReviewOverlay
        )
    )
}

internal fun mergeProgressSeries(
    base: CloudProgressSeries,
    pendingLocalOverlay: CloudProgressSeries,
    localFallback: CloudProgressSeries,
    activeReviewDateSet: Set<String>
): CloudProgressSeries {
    validateProgressSeriesMergeInputs(
        base = base,
        pendingLocalOverlay = pendingLocalOverlay,
        localFallback = localFallback
    )
    val pendingCountsByDate = buildProgressSeriesCountVectorsByDate(series = pendingLocalOverlay)
    val localFallbackCountsByDate = buildProgressSeriesCountVectorsByDate(series = localFallback)
    val mergedDailyReviews = base.dailyReviews.map { point ->
        val serverPlusPending = point.toProgressSeriesCountVector()
            .plus(pendingCountsByDate[point.date] ?: createEmptyProgressSeriesCountVector())
        val localFallbackPoint = localFallbackCountsByDate[point.date] ?: createEmptyProgressSeriesCountVector()
        val mergedPoint = if (localFallbackPoint.reviewCount > serverPlusPending.reviewCount) {
            localFallbackPoint
        } else {
            serverPlusPending
        }

        mergedPoint.toCloudDailyReviewPoint(date = point.date)
    }
    val mergedStreakDays = patchProgressSeriesTodayStreakDay(
        base = base,
        mergedActiveDateSet = activeReviewDateSet
    )
    return base.copy(
        dailyReviews = mergedDailyReviews,
        streakDays = mergedStreakDays,
        summary = null
    )
}

internal fun createProgressRenderedSeriesSummaryContext(
    renderedSeries: CloudProgressSeries
): ProgressRenderedSeriesSummaryContext {
    return ProgressRenderedSeriesSummaryContext(
        activeDates = progressActiveDatesFromSeries(series = renderedSeries)
    )
}

private fun progressStreakFreezeWithReferenceDateOverlay(
    base: CloudProgressSummary,
    hasReferenceDateReviewOverlay: Boolean
): CloudProgressStreakFreeze {
    if (hasReferenceDateReviewOverlay.not()) {
        return base.streakFreeze
    }

    return addProgressStreakFreezeEarnedUnits(streakFreeze = base.streakFreeze)
}

internal fun progressActiveDatesFromSeries(
    series: CloudProgressSeries
): Set<String> {
    return buildSet {
        series.dailyReviews.forEach { if (it.reviewCount > 0) add(it.date) }
        series.streakDays.forEach { if (it.state == CloudProgressStreakDayState.REVIEWED) add(it.date) }
    }
}

private fun progressHasReferenceDateReviewOverlay(
    serverBase: CloudProgressSummary,
    localFallbackActiveDates: Set<String>,
    renderedSeriesActiveDates: Set<String>?,
    referenceLocalDate: String
): Boolean {
    if (serverBase.hasReviewedToday) {
        return false
    }

    val activeDates: Set<String> = localFallbackActiveDates + (renderedSeriesActiveDates ?: emptySet())
    return activeDates.contains(referenceLocalDate)
}

private fun addProgressStreakFreezeEarnedUnits(
    streakFreeze: CloudProgressStreakFreeze
): CloudProgressStreakFreeze {
    val balanceUnits = minOf(
        streakFreeze.balanceUnits.toLong() + streakFreeze.earnedUnitsPerStreakDay.toLong(),
        streakFreeze.capacity.toLong() * streakFreeze.unitsPerCredit.toLong(),
        Int.MAX_VALUE.toLong()
    ).toInt()
    val availableCredits = minOf(
        streakFreeze.capacity,
        balanceUnits / streakFreeze.unitsPerCredit
    )

    return streakFreeze.copy(
        availableCredits = availableCredits,
        balanceUnits = balanceUnits,
        nextCreditProgressUnits = if (availableCredits >= streakFreeze.capacity) {
            0
        } else {
            balanceUnits % streakFreeze.unitsPerCredit
        },
        nextCreditRequiredUnits = streakFreeze.unitsPerCredit
    )
}

private fun patchProgressSeriesTodayStreakDay(
    base: CloudProgressSeries,
    mergedActiveDateSet: Set<String>
): List<CloudProgressStreakDay> {
    if (mergedActiveDateSet.contains(base.to).not()) {
        return base.streakDays
    }
    if (base.to in progressActiveDatesFromSeries(base)) {
        return base.streakDays
    }

    return base.streakDays.map { day ->
        if (day.date == base.to) {
            day.copy(state = CloudProgressStreakDayState.REVIEWED)
        } else {
            day
        }
    }
}

private fun validateProgressSeriesMergeInputs(
    base: CloudProgressSeries,
    pendingLocalOverlay: CloudProgressSeries,
    localFallback: CloudProgressSeries
) {
    validateProgressSeriesMergeInput(
        base = base,
        candidate = pendingLocalOverlay,
        candidateName = "pendingLocalOverlay"
    )
    validateProgressSeriesMergeInput(
        base = base,
        candidate = localFallback,
        candidateName = "localFallback"
    )
}

private fun validateProgressSeriesMergeInput(
    base: CloudProgressSeries,
    candidate: CloudProgressSeries,
    candidateName: String
) {
    val mismatches: List<String> = buildList {
        if (base.timeZone != candidate.timeZone) {
            add("timeZone base='${base.timeZone}' $candidateName='${candidate.timeZone}'")
        }
        if (base.from != candidate.from) {
            add("from base='${base.from}' $candidateName='${candidate.from}'")
        }
        if (base.to != candidate.to) {
            add("to base='${base.to}' $candidateName='${candidate.to}'")
        }
    }
    if (mismatches.isEmpty()) {
        return
    }

    throw IllegalArgumentException(
        "Progress series merge inputs must share the same scope. " +
            "Mismatches: ${mismatches.joinToString(separator = "; ")}."
    )
}

private data class ProgressSeriesCountVector(
    val reviewCount: Int,
    val againCount: Int,
    val hardCount: Int,
    val goodCount: Int,
    val easyCount: Int
) {
    fun plus(other: ProgressSeriesCountVector): ProgressSeriesCountVector {
        return ProgressSeriesCountVector(
            reviewCount = reviewCount + other.reviewCount,
            againCount = againCount + other.againCount,
            hardCount = hardCount + other.hardCount,
            goodCount = goodCount + other.goodCount,
            easyCount = easyCount + other.easyCount
        )
    }
}

private fun createEmptyProgressSeriesCountVector(): ProgressSeriesCountVector {
    return ProgressSeriesCountVector(
        reviewCount = 0,
        againCount = 0,
        hardCount = 0,
        goodCount = 0,
        easyCount = 0
    )
}

private fun buildProgressSeriesCountVectorsByDate(
    series: CloudProgressSeries
): Map<String, ProgressSeriesCountVector> {
    val countVectorsByDate = linkedMapOf<String, ProgressSeriesCountVector>()
    series.dailyReviews.forEach { point ->
        countVectorsByDate[point.date] = (countVectorsByDate[point.date] ?: createEmptyProgressSeriesCountVector())
            .plus(point.toProgressSeriesCountVector())
    }
    return countVectorsByDate
}

private fun CloudDailyReviewPoint.toProgressSeriesCountVector(): ProgressSeriesCountVector {
    return ProgressSeriesCountVector(
        reviewCount = reviewCount,
        againCount = againCount,
        hardCount = hardCount,
        goodCount = goodCount,
        easyCount = easyCount
    )
}

private fun ProgressSeriesCountVector.toCloudDailyReviewPoint(
    date: String
): CloudDailyReviewPoint {
    return CloudDailyReviewPoint(
        date = date,
        reviewCount = reviewCount,
        againCount = againCount,
        hardCount = hardCount,
        goodCount = goodCount,
        easyCount = easyCount
    )
}

private fun hasProgressSeriesOverlay(
    base: CloudProgressSeries,
    renderedSeries: CloudProgressSeries
): Boolean {
    if (base.dailyReviews.size != renderedSeries.dailyReviews.size) {
        return true
    }
    if (base.streakDays != renderedSeries.streakDays) {
        return true
    }

    return base.dailyReviews.zip(renderedSeries.dailyReviews).any { pair ->
        pair.first.date != pair.second.date ||
            pair.first.reviewCount != pair.second.reviewCount ||
            pair.first.againCount != pair.second.againCount ||
            pair.first.hardCount != pair.second.hardCount ||
            pair.first.goodCount != pair.second.goodCount ||
            pair.first.easyCount != pair.second.easyCount
    }
}
