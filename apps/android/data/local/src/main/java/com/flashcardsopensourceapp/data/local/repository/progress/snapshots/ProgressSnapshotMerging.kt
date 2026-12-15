package com.flashcardsopensourceapp.data.local.repository.progress.snapshots

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSeriesCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSummaryCacheEntity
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
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSeriesOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSummaryOrNull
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
    val summary: ProgressSummaryCacheEntity?,
    val series: ProgressSeriesCacheEntity?
)

internal fun ProgressObservedInputs.practiceRequest(clock: ProgressClockSnapshot): ProgressPracticeRequest {
    val scope = createProgressSeriesScopeKey(cloudSettings, clock.today, clock.zoneId)
    val summaryKey = serializeProgressSummaryScopeKey(createProgressSummaryScopeKey(cloudSettings, clock.today, clock.zoneId))
    val seriesKey = serializeProgressSeriesScopeKey(scope)
    return ProgressPracticeRequest(
        practice, cloudSettings, scope, summaryCaches.firstOrNull { it.scopeKey == summaryKey },
        seriesCaches.firstOrNull { it.scopeKey == seriesKey }
    )
}

internal suspend fun ProgressPracticeRequest.loadPracticeSnapshot(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore
): ProgressPracticeSnapshot? {
    val identity = inputs.identity ?: return null
    val lifetime = summary?.toCloudProgressSummaryOrNull(identity)?.practice
    val period = series?.toCloudProgressSeriesOrNull(identity)?.practice
    val cursors = inputs.versions.associate { it.workspaceId to it.lastPracticeSequenceId }
    // Only a missing or legacy base needs a whole-history fallback.
    val fallbackHydrated = !supportsServerRefresh(settings.cloudState) || (inputs.versions.all { it.hasHydratedPracticeHistory } &&
        listOfNotNull(lifetime?.practiceHistoryWatermarks, period?.practiceHistoryWatermarks).all { marks ->
            marks.all { (workspace, sequence) -> (cursors[workspace] ?: 0L) >= sequence }
        })
    return database.withTransaction {
        if (!database.matchesProgressPracticeIdentity(settings, identity)) return@withTransaction null
        ProgressPracticeSnapshot(
            identity = identity,
            scopeKey = scope,
            lifetime = PracticeCards(database, preferencesStore, inputs, "0000-01-01", "9999-12-31").merge(lifetime, fallbackHydrated),
            period = PracticeCards(database, preferencesStore, inputs, scope.from, scope.to).merge(
                period ?: lifetime?.takeIf { it.totals.answerCount == 0 }, fallbackHydrated
            )
        )
    }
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

    suspend fun merge(base: ProgressPracticePayload?, hydrated: Boolean): ProgressPracticePeriod {
        var localAnswers = 0
        var localCards = 0
        var coveredAnswers = 0
        var coveredCards = 0
        var newAnswers = 0
        var newCards = 0
        var localPrefixComplete = true
        var hasUnfinishedNewerPage = false
        for (state in inputs.versions) {
            val watermark = base?.practiceHistoryWatermarks?.get(state.workspaceId)
            val counts = database.reviewModeDao().loadPracticeProgressCounts(
                owner, state.workspaceId, from, to, watermark, base?.baseRowId
            )
            localAnswers += counts.answerCount
            localCards += counts.distinctCardCount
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
        val local = ProgressPracticeTotals(localAnswers, localCards)
        if (base == null) {
            val totals = local.takeIf { hydrated || localAnswers > 0 }
            return ProgressPracticePeriod(
                totals, if (hydrated) this else null, if (hydrated) localCards else 0, isHistoryLoading = !hydrated
            )
        }
        val server = base.totals
        if (coveredAnswers == server.answerCount && coveredCards == server.distinctCardCount) {
            return ProgressPracticePeriod(local, this, localCards, isHistoryLoading = hasUnfinishedNewerPage)
        }
        // An unseen card may already be in the missing prefix. Only add distinct
        // cards for workspaces whose entire prefix is accounted for.
        val totals = ProgressPracticeTotals(
            maxOf(server.answerCount + newAnswers, localAnswers),
            maxOf(server.distinctCardCount + newCards, localCards)
        )
        val legacyComplete = base.practiceHistoryWatermarks == null && hydrated && totals == local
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
        seriesDates.any { it !in localDates }
    } else {
        val covered = inputs.personalReviewDates + summaryDates +
            inputs.practice.coveredDates(serverBase.practice?.practiceHistoryWatermarks) +
            inputs.seriesServerBase?.datesCoveredBy(serverBase, seriesDates).orEmpty()
        covered.size == serverBase.activeReviewDays && inputs.practice.activeDates.any { it < today && it !in covered }
    }
    val summary = if (replay) {
        createLocalFallbackSummary(combined, inputs.today).copy(
            reviewHistoryWatermarks = renderedSummary.reviewHistoryWatermarks,
            insights = renderedSummary.insights,
            practice = renderedSummary.practice
        )
    } else renderedSummary
    val totals = practice?.lifetime?.totals
    val rendered = if (totals == null || totals == summary.practice?.totals) summary else summary.copy(
        practice = ProgressPracticePayload(totals, serverBase?.practice?.practiceHistoryWatermarks)
    )
    val overlay = serverBase != null && rendered != serverBase
    return copy(
        practiceIdentity = identity,
        renderedSummary = rendered,
        source = if (overlay) ProgressSnapshotSource.SERVER_BASE_WITH_LOCAL_OVERLAY else source,
        isApproximate = isApproximate || overlay
    )
}

private fun CloudProgressSeries.datesCoveredBy(summary: CloudProgressSummary, activeDates: Set<String>): Set<String> {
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
    val firstChange = inputs.practice.activeDates.filter {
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
        practice = if (totals == null || totals == renderedSeries.practice?.totals) renderedSeries.practice else {
            ProgressPracticePayload(totals, serverBase?.practice?.practiceHistoryWatermarks)
        }
    )
    val overlay = serverBase != null && (days != serverBase.streakDays || rendered.practice != serverBase.practice)
    return copy(
        practice = practice,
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
