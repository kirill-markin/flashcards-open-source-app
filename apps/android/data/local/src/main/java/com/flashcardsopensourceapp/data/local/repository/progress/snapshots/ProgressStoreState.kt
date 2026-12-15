package com.flashcardsopensourceapp.data.local.repository.progress.snapshots

import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalDayCountEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCardDueEntity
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
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummarySnapshot
import com.flashcardsopensourceapp.data.local.model.progress.createRenderedProgressLeaderboard
import com.flashcardsopensourceapp.data.local.model.progress.createRenderedProgressStreakLeaderboard
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressLeaderboardCachedPayload
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressStreakLeaderboardCachedPayload
import com.flashcardsopensourceapp.data.local.repository.progress.cache.isLegacyProgressHistory
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSeriesOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSummaryOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPendingReviewLocalDate
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPracticeInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressQualifiedReviewActivity
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRepositoryWarning
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.supportsServerRefresh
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

internal data class ProgressLeaderboardStoreInputs(
    val scopeKey: ProgressLeaderboardScopeKey,
    val cloudState: CloudAccountState,
    val workspaceIds: List<String>,
    val serverBase: ProgressLeaderboardCachedPayload?,
    val qualifiedReviewActivity: ProgressQualifiedReviewActivity,
    val didLastRemoteLoadFail: Boolean,
    val currentTimeMillis: Long
)

internal data class ProgressStreakLeaderboardStoreInputs(
    val scopeKey: ProgressStreakLeaderboardScopeKey,
    val cloudState: CloudAccountState,
    val serverBase: ProgressStreakLeaderboardCachedPayload?,
    val viewerCurrentStreakDays: Int?,
    val didLastRemoteLoadFail: Boolean,
    val currentTimeMillis: Long
)

internal data class ProgressLeaderboardStoreState(
    val scopeKey: ProgressLeaderboardScopeKey,
    val cloudState: CloudAccountState,
    val snapshot: ProgressLeaderboardSnapshot
)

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

internal fun ProgressObservedInputs.personalReviewDates(
    summary: CloudProgressSummary?, scope: ProgressSummaryScopeKey
): Set<String> {
    val identity = practice.identity
    if (summary != null || identity == null || !supportsServerRefresh(cloudSettings.cloudState)) {
        return verifiedLocalReviewDates(summary, scope.timeZone)
    }

    // At offline midnight only the viewer's dates carry over. The reports themselves
    // still require an exact date match, and legacy cache arrays have no owner binding.
    val todayKey = serializeProgressSummaryScopeKey(scope)
    val priorSummary = summaryCaches.asSequence()
        .filter { it.scopeId == scope.scopeId && it.timeZone == scope.timeZone && it.scopeKey < todayKey }
        .filterNot { isLegacyProgressHistory(it.reviewHistoryWatermarksJson) }
        .firstNotNullOfOrNull { it.toCloudProgressSummaryOrNull(identity) }
    val priorSeries = seriesCaches.asSequence()
        .filter { it.scopeId == scope.scopeId && it.timeZone == scope.timeZone && it.toLocalDate < scope.referenceLocalDate }
        .filterNot { isLegacyProgressHistory(it.reviewHistoryWatermarksJson) }
        .firstNotNullOfOrNull { it.toCloudProgressSeriesOrNull(identity) }
    return verifiedLocalReviewDates(priorSummary, scope.timeZone) +
        listOfNotNull(priorSummary?.lastReviewedOn) +
        priorSeries?.let(::progressActiveDatesFromSeries).orEmpty()
}

private fun ProgressObservedInputs.verifiedLocalReviewDates(
    summary: CloudProgressSummary?, timeZone: String
): Set<String> {
    val workspaceIds = workspaces.map { it.workspaceId }.toSet()
    val days = localDayCounts.filter { it.timeZone == timeZone && it.workspaceId in workspaceIds && it.reviewCount > 0 }
    // Replicated review logs include every member. A complete workspace history is
    // personal only when it accounts for exactly the viewer's lifetime review count.
    if (supportsServerRefresh(cloudSettings.cloudState) || syncStates.any { it.lastReviewSequenceId > 0L }) {
        val total = summary?.insights?.totalReviews ?: return emptySet()
        if (total == 0 || pendingReviewOutboxEntries.isNotEmpty() || days.sumOf { it.reviewCount } != total ||
            reviewHistoryStates.filter { it.workspaceId in workspaceIds }.sumOf { it.reviewLogCount } != total
        ) return emptySet()
        val watermarks = summary.reviewHistoryWatermarks.associate { it.workspaceId to it.reviewSequenceId }
        if (watermarks.any { (workspace, sequence) -> sequence > 0 && workspace !in workspaceIds }) return emptySet()
        for (workspace in workspaceIds) {
            val state = syncStates.firstOrNull { it.workspaceId == workspace } ?: return emptySet()
            if (!state.hasHydratedReviewHistory || state.pendingReviewHistoryImport ||
                state.lastReviewSequenceId != watermarks[workspace]
            ) return emptySet()
        }
    }
    return days.mapTo(mutableSetOf()) { it.localDate }
}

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
                localFallback = createLocalFallbackSummary(localFallbackActiveDates, inputs.today),
                localFallbackActiveDates = localFallbackActiveDates,
                serverBase = inputs.serverBase,
                renderedSeriesContext = seriesContext,
                cloudState = inputs.cloudState
            ).withPractice(inputs, localFallbackActiveDates, seriesContext)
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

internal fun createProgressLeaderboardStoreState(
    inputs: ProgressLeaderboardStoreInputs
): ProgressLeaderboardStoreState {
    val viewerLocalQualifiedCounts = computeProgressLeaderboardViewerLocalQualifiedCounts(
        qualifiedReviewActivity = inputs.qualifiedReviewActivity,
        workspaceIds = inputs.workspaceIds,
        currentTimeMillis = inputs.currentTimeMillis
    )
    return ProgressLeaderboardStoreState(
        scopeKey = inputs.scopeKey,
        cloudState = inputs.cloudState,
        snapshot = ProgressLeaderboardSnapshot(
            scopeKey = inputs.scopeKey,
            cloudState = inputs.cloudState,
            leaderboard = inputs.serverBase?.leaderboard,
            renderedLeaderboard = createRenderedProgressLeaderboard(
                leaderboard = inputs.serverBase?.leaderboard,
                viewerLocalQualifiedCounts = viewerLocalQualifiedCounts
            ),
            payloadUpdatedAtMillis = inputs.serverBase?.updatedAtMillis,
            viewerLocalQualifiedCounts = viewerLocalQualifiedCounts,
            isRefreshDue = isProgressLeaderboardRefreshDue(
                leaderboard = inputs.serverBase?.leaderboard,
                currentTimeMillis = inputs.currentTimeMillis
            ),
            didLastRemoteLoadFail = inputs.didLastRemoteLoadFail
        )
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

// Rolling windows are measured in whole hours backward from the device clock; the
// unbounded all-time window uses the full qualified count. Only the viewer row count
// is ever overlaid with these values, server snapshot ranks stay authoritative.
internal fun computeProgressLeaderboardViewerLocalQualifiedCounts(
    qualifiedReviewActivity: ProgressQualifiedReviewActivity,
    workspaceIds: List<String>,
    currentTimeMillis: Long
): Map<ProgressLeaderboardWindowKey, Int> {
    val workspaceIdSet = workspaceIds.toSet()
    val totalQualifiedCount = qualifiedReviewActivity.workspaceCounts
        .filter { entry -> workspaceIdSet.contains(entry.workspaceId) }
        .sumOf { entry -> entry.qualifiedReviewCount }
    val recentQualifiedTimes = qualifiedReviewActivity.recentReviewTimes
        .filter { entry -> workspaceIdSet.contains(entry.workspaceId) }

    return ProgressLeaderboardWindowKey.orderedEntries.associateWith { windowKey ->
        val rollingWindowHours = windowKey.rollingWindowHours
        if (rollingWindowHours == null) {
            totalQualifiedCount
        } else {
            val windowStartMillis = currentTimeMillis - rollingWindowHours * 60L * 60L * 1000L
            recentQualifiedTimes.count { entry ->
                entry.reviewedAtMillis > windowStartMillis && entry.reviewedAtMillis <= currentTimeMillis
            }
        }
    }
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

private fun parseProgressLeaderboardInstantMillisOrNull(rawInstant: String): Long? {
    return runCatching {
        Instant.parse(rawInstant).toEpochMilli()
    }.getOrElse { error ->
        logProgressRepositoryWarning(
            event = "progress_leaderboard_next_refresh_after_invalid",
            fields = listOf("nextRefreshAfter" to rawInstant),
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
