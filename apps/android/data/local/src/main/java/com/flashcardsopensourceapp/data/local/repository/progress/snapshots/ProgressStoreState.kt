package com.flashcardsopensourceapp.data.local.repository.progress.snapshots

import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalDayCountEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCardDueEntity
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressLeaderboard
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressReviewSchedule
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSeries
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakLeaderboard
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSummary
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardWindowKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewHistoryWatermark
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakEvidence
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummarySnapshot
import com.flashcardsopensourceapp.data.local.model.progress.createRenderedProgressStreakLeaderboard
import com.flashcardsopensourceapp.data.local.model.progress.projectProgressLeaderboard
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressLeaderboardCachedPayload
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressRankingTotal
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressStreakLeaderboardCachedPayload
import com.flashcardsopensourceapp.data.local.repository.progress.cache.rankingWatermarks
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPendingReviewLocalDate
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPracticeInputs
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRepositoryWarning
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

internal data class ProgressSummaryStoreInputs(
    val scopeKey: ProgressSummaryScopeKey,
    val cloudState: CloudAccountState,
    val practice: ProgressPracticeInputs,
    val practiceSnapshot: ProgressPracticeSnapshot?,
    val workspaceIds: List<String>,
    val personalReviewDates: Set<String>,
    val isLocalCacheReady: Boolean,
    val serverBase: CloudProgressSummary?,
    val originalBase: CloudProgressSummary?,
    val checkpoint: CloudProgressSummary?,
    val streakEvidence: ProgressStreakEvidence,
    val seriesScopeKey: ProgressSeriesScopeKey,
    val seriesServerBase: CloudProgressSeries?,
    val pendingReviewLocalDates: List<ProgressPendingReviewLocalDate>,
    val reviewHistoryFingerprint: String,
    val syncStatus: SyncStatusSnapshot,
    val today: LocalDate
)

internal data class ProgressSeriesStoreInputs(
    val scopeKey: ProgressSeriesScopeKey,
    val cloudState: CloudAccountState,
    val practice: ProgressPracticeInputs,
    val practiceSnapshot: ProgressPracticeSnapshot?,
    val workspaceIds: List<String>,
    val localDayCounts: List<ProgressLocalDayCountEntity>,
    val personalReviewDates: Set<String>,
    val isLocalCacheReady: Boolean,
    val serverBase: CloudProgressSeries?,
    val originalBase: CloudProgressSeries?,
    val pendingReviewLocalDates: List<ProgressPendingReviewLocalDate>,
    val reviewHistoryFingerprint: String,
    val syncStatus: SyncStatusSnapshot
)

internal data class ProgressReviewScheduleStoreInputs(
    val scopeKey: ProgressReviewScheduleScopeKey,
    val cloudState: CloudAccountState,
    val workspaceIds: List<String>,
    val reviewScheduleCards: List<ProgressReviewScheduleCardDueEntity>,
    val serverBase: CloudProgressReviewSchedule?,
    val hasPendingScheduleImpactingCardChanges: Boolean,
    val pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    val isLocalReviewScheduleScopeHydrated: Boolean,
    val reviewScheduleFingerprint: String,
    val syncStatus: SyncStatusSnapshot,
    val today: LocalDate,
    val zoneId: ZoneId
)

internal data class ProgressLeaderboardBound(
    val key: ProgressLeaderboardWindowKey,
    val viewerId: String,
    val total: ProgressRankingTotal,
    val start: Long?,
    val cutoff: Long,
    val additionalCount: Int
)

internal class ProgressLeaderboardStoreInputs(
    val scopeKey: ProgressLeaderboardScopeKey,
    private val observed: ProgressObservedInputs,
    val serverBase: ProgressLeaderboardCachedPayload?,
    previous: ProgressLeaderboardStoreInputs?,
    val didLastRemoteLoadFail: Boolean
) {
    val cloudState = observed.cloudSettings.cloudState
    val identity = observed.practice.identity
    val qualifiedTimes: List<Long>
    val bounds: List<ProgressLeaderboardBound>
    private val watermarks: Map<String, ProgressReviewHistoryWatermark> = if (
        previous?.scopeKey == scopeKey && previous.identity == identity &&
        previous.observed.summaryCaches === observed.summaryCaches && previous.observed.seriesCaches === observed.seriesCaches
    ) previous.watermarks else observed.rankingWatermarks(scopeKey.scopeId)

    init {
        val cursors = observed.practice.versions.associate { it.workspaceId to it.cancellationCursor }
        val gaps = watermarks.filter { (workspace, mark) ->
            mark.reviewSequenceId > 0L && (cursors[workspace] ?: 0L) < requireNotNull(mark.cancellationSequenceId)
        }
        // Each missing cancellation can cover at most one raw Review.
        val possibleMissingReviewUndos = gaps.entries.sumOf { (workspace, mark) ->
            minOf(mark.reviewSequenceId, requireNotNull(mark.cancellationSequenceId) - (cursors[workspace] ?: 0L),
                Int.MAX_VALUE.toLong())
        }
        val workspaces = observed.workspaces.mapTo(mutableSetOf()) { it.workspaceId }
        val cancelled = observed.heavyInputs.cancelledReviewsByOwner[identity?.ownerKey].orEmpty()
            .filter { it.workspaceId in workspaces && it.rating != ReviewRating.AGAIN }
            .associateBy(PersonalReview::actionId)
        val active = observed.personalReviews(gaps.mapValues { it.value.reviewSequenceId }).filter {
            it.workspaceId in workspaces && it.rating != ReviewRating.AGAIN && it.actionId !in cancelled
        }
        qualifiedTimes = active.map(PersonalReview::reviewedAtMillis).sorted()
        bounds = if (serverBase == null) {
            emptyList()
        } else {
            observed.rankingBounds(workspaces, active, cancelled, serverBase, possibleMissingReviewUndos)
        }
    }
}

private fun ProgressObservedInputs.rankingBounds(
    workspaces: Set<String>,
    active: List<PersonalReview>,
    cancelledReviews: Map<String, PersonalReview>,
    base: ProgressLeaderboardCachedPayload,
    possibleMissingReviewUndos: Long
): List<ProgressLeaderboardBound> {
    // Light and heavy Room observations can arrive in either order.
    val owner = practice.identity?.ownerKey
    val cancelled = practice.study.values.flatMap { it.cancelled }
        .filter { !it.isPractice && it.reviewRating != ReviewRating.AGAIN && it.workspaceId in workspaces }
        .mapTo(mutableSetOf()) { it.actionId }
    val known = if (cancelled.all { it in cancelledReviews }) cancelledReviews else {
        cancelledReviews + heavyInputs.reviewsByOwner[owner].orEmpty()
            .filter { it.actionId in cancelled && it.workspaceId in workspaces }
            .associateBy(PersonalReview::actionId)
    }
    val unresolved = cancelled - known.keys
    val limits = mutableListOf<ProgressLeaderboardBound>()
    val retained = base.earlier.values.maxOfOrNull { it.size } ?: 0
    return buildList {
        // Process the published windows before the previous generation and its retained predecessor.
        for (index in 0..retained) {
            val generation = mutableListOf<ProgressLeaderboardBound>()
            for (window in base.leaderboard.windows) {
                val key = window.windowKey
                val viewer = window.viewer.publicProfileId
                val total = if (index == 0) base.total(window) else base.earlier[key]?.getOrNull(index - 1) ?: continue
                val cutoff = parseProgressLeaderboardInstantMillisOrNull(total.cutoff) ?: continue
                val start = key.rollingWindowHours?.let { cutoff - it * 3_600_000L }
                fun couldOverlap(row: PersonalReview): Boolean = row.dispatched && row.actionId !in total.excludedIds &&
                    row.reviewedAtMillis <= cutoff && (start == null || row.reviewedAtMillis > start)

                // Reserve possible local overlap once. A newer count can already reflect the Undo.
                val remaining = total.count - active.count(::couldOverlap)
                val bound = ProgressLeaderboardBound(key, viewer, total, start, cutoff, remaining)
                generation.add(bound)
                val additional = remaining - possibleMissingReviewUndos - known.values.count(::couldOverlap) -
                    unresolved.count { it !in total.excludedIds }
                if (additional <= 0) continue
                // A clipped total would regain its original value when the containing window ages out.
                val contradicted = limits.any { limit ->
                    limit.viewerId == viewer && limit.cutoff >= cutoff &&
                        (limit.start == null || (start != null && limit.start <= start)) &&
                        limit.additionalCount < additional
                }
                if (!contradicted) add(bound.copy(additionalCount = additional.toInt()))
            }
            limits.addAll(generation)
        }
    }
}

internal data class ProgressStreakLeaderboardStoreInputs(
    val scopeKey: ProgressStreakLeaderboardScopeKey,
    val cloudState: CloudAccountState,
    val serverBase: ProgressStreakLeaderboardCachedPayload?,
    val viewerCurrentStreakDays: Int?,
    val didLastRemoteLoadFail: Boolean,
    val currentTimeMillis: Long
)

internal data class ProgressLeaderboardStoreState(
    val inputs: ProgressLeaderboardStoreInputs,
    val snapshot: ProgressLeaderboardSnapshot,
    val nextChangeAtMillis: Long?
) {
    val scopeKey get() = inputs.scopeKey
    val cloudState get() = inputs.cloudState
}

internal data class ProgressStreakLeaderboardStoreState(
    val scopeKey: ProgressStreakLeaderboardScopeKey,
    val cloudState: CloudAccountState,
    val snapshot: ProgressStreakLeaderboardSnapshot
)

internal data class ProgressSummaryStoreState(
    val scopeKey: ProgressSummaryScopeKey,
    val cloudState: CloudAccountState,
    val snapshot: ProgressSummarySnapshot?,
    val isLocalCacheReady: Boolean,
    val reviewHistoryFingerprint: String,
    val syncStatus: SyncStatusSnapshot
)

internal data class ProgressSeriesStoreState(
    val scopeKey: ProgressSeriesScopeKey,
    val cloudState: CloudAccountState,
    val snapshot: ProgressSeriesSnapshot?,
    val isLocalCacheReady: Boolean,
    val reviewHistoryFingerprint: String,
    val syncStatus: SyncStatusSnapshot
)

internal data class ProgressReviewScheduleStoreState(
    val scopeKey: ProgressReviewScheduleScopeKey,
    val cloudState: CloudAccountState,
    val snapshot: ProgressReviewScheduleSnapshot,
    val hasPendingScheduleImpactingCardChanges: Boolean,
    val reviewScheduleFingerprint: String,
    val syncStatus: SyncStatusSnapshot
)

internal fun createProgressSummaryStoreState(
    inputs: ProgressSummaryStoreInputs
): ProgressSummaryStoreState {
    val localFallbackActiveDates = if (inputs.isLocalCacheReady) {
        createProgressActiveReviewDateSet(
            personalReviewDates = inputs.personalReviewDates,
            pendingReviewLocalDates = inputs.pendingReviewLocalDates,
            workspaceIds = inputs.workspaceIds
        ) + inputs.practice.activeDates
    } else {
        emptySet()
    }
    val seriesContext = inputs.seriesServerBase?.let(::createProgressRenderedSeriesSummaryContext)
    return ProgressSummaryStoreState(
        scopeKey = inputs.scopeKey,
        cloudState = inputs.cloudState,
        snapshot = if (inputs.isLocalCacheReady) {
            createProgressSummarySnapshot(
                scopeKey = inputs.scopeKey,
                localFallback = inputs.checkpoint?.let {
                    mergeProgressSummary(it, localFallbackActiveDates, seriesContext, inputs.scopeKey.referenceLocalDate)
                } ?: createLocalFallbackSummary(localFallbackActiveDates, inputs.today),
                localFallbackActiveDates = localFallbackActiveDates,
                serverBase = inputs.serverBase,
                renderedSeriesContext = seriesContext,
                cloudState = inputs.cloudState
            ).withPractice(inputs, localFallbackActiveDates, seriesContext).copy(streakEvidence = inputs.streakEvidence)
        } else {
            null
        },
        isLocalCacheReady = inputs.isLocalCacheReady,
        reviewHistoryFingerprint = inputs.reviewHistoryFingerprint,
        syncStatus = inputs.syncStatus
    )
}

internal fun createProgressReviewScheduleStoreState(
    inputs: ProgressReviewScheduleStoreInputs
): ProgressReviewScheduleStoreState {
    val localFallback = createLocalFallbackReviewSchedule(
        scopeKey = inputs.scopeKey,
        reviewScheduleCards = inputs.reviewScheduleCards,
        workspaceIds = inputs.workspaceIds,
        today = inputs.today,
        zoneId = inputs.zoneId
    )

    return ProgressReviewScheduleStoreState(
        scopeKey = inputs.scopeKey,
        cloudState = inputs.cloudState,
        snapshot = createProgressReviewScheduleSnapshot(
            scopeKey = inputs.scopeKey,
            localFallback = localFallback,
            serverBase = inputs.serverBase,
            hasPendingScheduleImpactingCardChanges = inputs.hasPendingScheduleImpactingCardChanges,
            pendingCardUpsertOutboxEntries = inputs.pendingCardUpsertOutboxEntries,
            isLocalReviewScheduleScopeHydrated = inputs.isLocalReviewScheduleScopeHydrated,
            workspaceIds = inputs.workspaceIds,
            cloudState = inputs.cloudState
        ),
        hasPendingScheduleImpactingCardChanges = inputs.hasPendingScheduleImpactingCardChanges,
        reviewScheduleFingerprint = inputs.reviewScheduleFingerprint,
        syncStatus = inputs.syncStatus
    )
}

private fun List<Long>.firstAfter(time: Long): Int {
    val index = binarySearch { if (it <= time) -1 else 1 }
    return -index - 1
}

internal fun createProgressLeaderboardStoreState(
    inputs: ProgressLeaderboardStoreInputs,
    now: Long
): ProgressLeaderboardStoreState {
    val leaderboard = inputs.serverBase?.leaderboard
    val times = inputs.qualifiedTimes
    val end = times.firstAfter(now)
    var nextChange = times.getOrNull(end)
    val counts = ProgressLeaderboardWindowKey.orderedEntries.associateWith { key ->
        val duration = key.rollingWindowHours?.times(3_600_000L)
        val start = duration?.let { times.firstAfter(now - it) } ?: 0
        if (duration != null && start < end) {
            nextChange = minOf(nextChange ?: Long.MAX_VALUE, times[start] + duration)
        }
        val viewer = leaderboard?.windows?.firstOrNull { it.windowKey == key }?.viewer?.publicProfileId
        var additional = 0
        for (bound in inputs.bounds) {
            if (bound.viewerId != viewer) continue
            if (bound.cutoff > now) {
                nextChange = minOf(nextChange ?: Long.MAX_VALUE, bound.cutoff)
                continue
            }
            if (duration != null) {
                val lower = bound.start ?: continue
                if (lower < now - duration) continue
                // Both lower endpoints are open. Containment ends one millisecond after equality.
                nextChange = minOf(nextChange ?: Long.MAX_VALUE, lower + duration + 1)
            }
            // Nested snapshots can cover the same grades.
            additional = maxOf(additional, bound.additionalCount)
        }
        end - start + additional
    }
    return ProgressLeaderboardStoreState(
        inputs = inputs,
        snapshot = ProgressLeaderboardSnapshot(
            scopeKey = inputs.scopeKey,
            cloudState = inputs.cloudState,
            leaderboard = leaderboard,
            renderedLeaderboard = projectProgressLeaderboard(leaderboard) { counts.getValue(it.windowKey) },
            payloadUpdatedAtMillis = inputs.serverBase?.updatedAtMillis,
            viewerLocalQualifiedCounts = counts,
            isRefreshDue = isProgressLeaderboardRefreshDue(leaderboard, now),
            didLastRemoteLoadFail = inputs.didLastRemoteLoadFail
        ),
        nextChangeAtMillis = nextChange
    )
}

internal fun createProgressStreakLeaderboardStoreState(
    inputs: ProgressStreakLeaderboardStoreInputs
): ProgressStreakLeaderboardStoreState {
    return ProgressStreakLeaderboardStoreState(
        scopeKey = inputs.scopeKey,
        cloudState = inputs.cloudState,
        snapshot = ProgressStreakLeaderboardSnapshot(
            scopeKey = inputs.scopeKey,
            cloudState = inputs.cloudState,
            leaderboard = inputs.serverBase?.leaderboard,
            renderedLeaderboard = createRenderedProgressStreakLeaderboard(
                leaderboard = inputs.serverBase?.leaderboard,
                viewerCurrentStreakDays = inputs.viewerCurrentStreakDays,
                currentTimeMillis = inputs.currentTimeMillis
            ),
            payloadUpdatedAtMillis = inputs.serverBase?.updatedAtMillis,
            viewerCurrentStreakDays = inputs.viewerCurrentStreakDays,
            isRefreshDue = isProgressStreakLeaderboardRefreshDue(
                leaderboard = inputs.serverBase?.leaderboard,
                currentTimeMillis = inputs.currentTimeMillis
            ),
            didLastRemoteLoadFail = inputs.didLastRemoteLoadFail
        )
    )
}

// A payload without windows (guest, opted-out, or snapshot-unavailable responses)
// stays refreshable so the next Progress visit can pick up a changed account state.
internal fun isProgressLeaderboardRefreshDue(
    leaderboard: CloudProgressLeaderboard?,
    currentTimeMillis: Long
): Boolean {
    if (leaderboard == null) {
        return true
    }
    if (leaderboard.windows.isEmpty()) {
        return true
    }

    val nextRefreshAfterMillis = leaderboard.windows.minOf { window ->
        parseProgressLeaderboardInstantMillisOrNull(rawInstant = window.nextRefreshAfter)
            ?: return true
    }
    return currentTimeMillis >= nextRefreshAfterMillis
}

internal fun parseProgressLeaderboardInstantMillisOrNull(rawInstant: String): Long? {
    return runCatching {
        Instant.parse(rawInstant).toEpochMilli()
    }.getOrElse { error ->
        logProgressRepositoryWarning(
            event = "progress_leaderboard_instant_invalid",
            fields = listOf("instant" to rawInstant),
            error = error
        )
        null
    }
}

internal fun isProgressStreakLeaderboardRefreshDue(
    leaderboard: CloudProgressStreakLeaderboard?,
    currentTimeMillis: Long
): Boolean {
    return when (leaderboard) {
        null -> true
        is CloudProgressStreakLeaderboard.NonReady -> true
        is CloudProgressStreakLeaderboard.Ready -> {
            val nextRefreshAfterMillis = parseProgressStreakLeaderboardInstantMillisOrNull(
                rawInstant = leaderboard.nextRefreshAfter
            ) ?: return true
            currentTimeMillis >= nextRefreshAfterMillis
        }
    }
}

private fun parseProgressStreakLeaderboardInstantMillisOrNull(rawInstant: String): Long? {
    return runCatching {
        Instant.parse(rawInstant).toEpochMilli()
    }.getOrElse { error ->
        logProgressRepositoryWarning(
            event = "progress_streak_leaderboard_next_refresh_after_invalid",
            fields = listOf("nextRefreshAfter" to rawInstant),
            error = error
        )
        null
    }
}

internal fun createProgressSeriesStoreState(
    inputs: ProgressSeriesStoreInputs
): ProgressSeriesStoreState {
    val activeReviewDateSet = if (inputs.isLocalCacheReady) {
        createProgressActiveReviewDateSet(
            personalReviewDates = inputs.personalReviewDates,
            pendingReviewLocalDates = inputs.pendingReviewLocalDates,
            workspaceIds = inputs.workspaceIds
        ) + inputs.practice.activeDates
    } else {
        emptySet()
    }
    val localFallback = if (inputs.isLocalCacheReady) {
        createLocalFallbackSeries(
            scopeKey = inputs.scopeKey,
            localDayCounts = inputs.localDayCounts,
            workspaceIds = inputs.workspaceIds,
            activeReviewDates = activeReviewDateSet
        )
    } else {
        createEmptyProgressSeries(scopeKey = inputs.scopeKey)
    }
    val pendingLocalOverlay = if (inputs.isLocalCacheReady) {
        createPendingLocalOverlaySeries(
            scopeKey = inputs.scopeKey,
            pendingReviewLocalDates = inputs.pendingReviewLocalDates,
            workspaceIds = inputs.workspaceIds
        )
    } else {
        createEmptyProgressSeries(scopeKey = inputs.scopeKey)
    }
    return ProgressSeriesStoreState(
        scopeKey = inputs.scopeKey,
        cloudState = inputs.cloudState,
        snapshot = if (inputs.isLocalCacheReady) {
            createProgressSeriesSnapshot(
                scopeKey = inputs.scopeKey,
                localFallback = localFallback,
                serverBase = inputs.serverBase,
                pendingLocalOverlay = pendingLocalOverlay,
                activeReviewDateSet = activeReviewDateSet,
                cloudState = inputs.cloudState
            ).withPractice(inputs, activeReviewDateSet)
        } else {
            null
        },
        isLocalCacheReady = inputs.isLocalCacheReady,
        reviewHistoryFingerprint = inputs.reviewHistoryFingerprint,
        syncStatus = inputs.syncStatus
    )
}
