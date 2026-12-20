package com.flashcardsopensourceapp.data.local.repository.progress.orchestration

import androidx.room.withTransaction
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakLeaderboard
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummarySnapshot
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.repository.progress.cache.findProgressStreakLeaderboardServerBase
import com.flashcardsopensourceapp.data.local.repository.progress.cache.generationKey
import com.flashcardsopensourceapp.data.local.repository.progress.cache.serializeProgressStreakLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCacheEntity
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressObservationVersions
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRefreshCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRemoteRefreshSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.isExpectedTransientProgressRefreshError
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRefreshWarning
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.transportClassifiedCloudHttpFailureSuppressionReason
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressStreakLeaderboardStoreInputs
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressStreakLeaderboardStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressStreakLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressStreakLeaderboardStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.parseProgressLeaderboardInstantMillisOrNull
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

internal class ProgressStreakLeaderboardOrchestration(
    private val database: AppDatabase,
    private val cloudAccountRepository: CloudAccountRepository,
    private val timeProvider: TimeProvider,
    private val currentSummary: StateFlow<ProgressSummarySnapshot?>,
    private val observability: AppObservability,
    private val observationVersions: ProgressObservationVersions
) {
    private val snapshotMutable = MutableStateFlow<ProgressStreakLeaderboardSnapshot?>(null)
    private val latestInputsMutable = MutableStateFlow<ProgressObservedInputs?>(null)
    private val failedRemoteLoadScopeKeyMutable = MutableStateFlow<String?>(null)
    private val refreshCoordinator = ProgressRefreshCoordinator()

    fun observeSnapshot(): Flow<ProgressStreakLeaderboardSnapshot?> {
        return snapshotMutable.asStateFlow()
    }

    fun handleInputs(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressStreakLeaderboardStoreState {
        latestInputsMutable.value = inputs
        val currentStoreState = createStoreState(inputs, clockSnapshot)
        publishSnapshotIfChanged(snapshot = currentStoreState.snapshot)
        return currentStoreState
    }

    suspend fun refreshIfInvalidated() {
        refreshFromCurrentStoreState()
    }

    suspend fun refreshManually() {
        refreshFromCurrentStoreState()
    }

    private suspend fun refreshFromCurrentStoreState() {
        val storeState = currentStoreState() ?: return
        publishSnapshotIfChanged(snapshot = storeState.snapshot)
        if (storeState.cloudState != CloudAccountState.LINKED) {
            return
        }
        if (storeState.snapshot.leaderboard != null && storeState.snapshot.isRefreshDue.not()) {
            return
        }

        val serializedScopeKey = serializeProgressStreakLeaderboardScopeKey(scopeKey = storeState.scopeKey)
        if (
            refreshCoordinator.beginRefresh(
                scopeKey = serializedScopeKey,
                syncMode = ProgressRemoteRefreshSyncMode.SKIP_SYNC
            ).not()
        ) {
            return
        }

        var refreshStoreState = storeState
        while (true) {
            try {
                performRefresh(refreshStoreState = refreshStoreState)
            } catch (error: Throwable) {
                refreshCoordinator.endRefresh(scopeKey = serializedScopeKey)
                throw error
            }

            refreshCoordinator.completeRefreshIteration(scopeKey = serializedScopeKey) ?: return
            val latestStoreState = currentStoreState()
            if (latestStoreState == null) {
                refreshCoordinator.endRefresh(scopeKey = serializedScopeKey)
                return
            }
            if (serializeProgressStreakLeaderboardScopeKey(scopeKey = latestStoreState.scopeKey) != serializedScopeKey) {
                refreshCoordinator.endRefresh(scopeKey = serializedScopeKey)
                return
            }
            if (latestStoreState.cloudState != CloudAccountState.LINKED) {
                refreshCoordinator.endRefresh(scopeKey = serializedScopeKey)
                return
            }
            refreshStoreState = latestStoreState
        }
    }

    private suspend fun performRefresh(
        refreshStoreState: ProgressStreakLeaderboardStoreState
    ) {
        val serializedScopeKey = serializeProgressStreakLeaderboardScopeKey(scopeKey = refreshStoreState.scopeKey)
        val participationRevision = database.leaderboardParticipationRevision.get()
        val remoteLeaderboard = try {
            cloudAccountRepository.loadProgressStreakLeaderboard()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            failedRemoteLoadScopeKeyMutable.value = serializedScopeKey
            publishLatestSnapshot()
            if (shouldSuppressRemoteLoadWarning(refreshStoreState = refreshStoreState, error = error)) {
                return
            }
            logProgressRefreshWarning(
                observability = observability,
                observationVersions = observationVersions,
                event = "progress_streak_leaderboard_remote_load_failed",
                scopeId = refreshStoreState.scopeKey.scopeId,
                source = "streak_leaderboard_remote_load",
                fields = listOf("scopeKey" to serializedScopeKey),
                error = error
            )
            return
        }

        val latestStoreState = currentStoreState() ?: return
        if (latestStoreState.scopeKey != refreshStoreState.scopeKey) {
            return
        }

        val entry = remoteLeaderboard.toCacheEntity(
            scopeKey = latestStoreState.scopeKey,
            updatedAtMillis = timeProvider.currentTimeMillis()
        )
        database.withTransaction {
            if (database.leaderboardParticipationRevision.get() != participationRevision) return@withTransaction
            database.progressRemoteCacheDao().insertProgressStreakLeaderboardCache(entry)
        }
        if (failedRemoteLoadScopeKeyMutable.value == serializedScopeKey) {
            failedRemoteLoadScopeKeyMutable.value = null
        }
    }

    private fun shouldSuppressRemoteLoadWarning(
        refreshStoreState: ProgressStreakLeaderboardStoreState,
        error: Exception
    ): Boolean {
        val latestStoreState = currentStoreState() ?: return true
        if (latestStoreState.scopeKey != refreshStoreState.scopeKey) {
            return true
        }
        if (latestStoreState.cloudState != CloudAccountState.LINKED) {
            return true
        }

        // Offline or retryable failures already exhausted the transient retry ladder, and
        // transport-captured or expected HTTP failures are already observed; the cached snapshot
        // stays on screen either way.
        return isExpectedTransientProgressRefreshError(error = error) ||
            transportClassifiedCloudHttpFailureSuppressionReason(error = error) != null
    }

    private fun publishLatestSnapshot() {
        val storeState = currentStoreState() ?: return
        publishSnapshotIfChanged(snapshot = storeState.snapshot)
    }

    private fun publishSnapshotIfChanged(
        snapshot: ProgressStreakLeaderboardSnapshot?
    ) {
        if (snapshotMutable.value == snapshot) {
            return
        }

        snapshotMutable.value = snapshot
    }

    private fun currentStoreState(): ProgressStreakLeaderboardStoreState? {
        val latestInputs = latestInputsMutable.value ?: return null
        return createStoreState(latestInputs, createProgressClockSnapshot(timeProvider))
    }

    private fun createStoreState(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressStreakLeaderboardStoreState {
        val scopeKey = createProgressStreakLeaderboardScopeKey(cloudSettings = inputs.cloudSettings)
        val base = findProgressStreakLeaderboardServerBase(inputs.streakLeaderboardCaches, scopeKey)
        val summary = currentSummary.value?.takeIf {
            inputs.cloudSettings.cloudState == CloudAccountState.LINKED &&
                it.practiceIdentity == inputs.practice.identity &&
                it.scopeKey == createProgressSummaryScopeKey(inputs.cloudSettings, clockSnapshot.today, clockSnapshot.zoneId)
        }
        val ranking = base?.leaderboard as? CloudProgressStreakLeaderboard.Ready
        val days = summary?.projectStreakDays(ranking)
        return createProgressStreakLeaderboardStoreState(
            inputs = ProgressStreakLeaderboardStoreInputs(
                scopeKey = scopeKey,
                cloudState = inputs.cloudSettings.cloudState,
                serverBase = base,
                viewerCurrentStreakDays = days,
                didLastRemoteLoadFail = failedRemoteLoadScopeKeyMutable.value ==
                    serializeProgressStreakLeaderboardScopeKey(scopeKey = scopeKey),
                currentTimeMillis = clockSnapshot.currentTimeMillis
            )
        )
    }
}

internal fun ProgressSummarySnapshot.projectStreakDays(ranking: CloudProgressStreakLeaderboard.Ready?): Int? {
    val evidence = streakEvidence
    val corrected = evidence?.seriesStreakDays?.takeIf { evidence.seriesSupersedesSummary }
    val personal = corrected ?: renderedSummary.currentStreakDays
    val serverDays = ranking?.viewer?.streakDays ?: return personal
    val generation = ranking.generationKey()
    val seriesDays = evidence?.seriesStreakDays?.takeIf { evidence.seriesRanking == generation }
    val days = maxOf(personal, seriesDays ?: 0)
    if (days >= serverDays || seriesDays != null || evidence?.summaryRanking == generation) return days
    if (evidence == null || evidence.corrections.isEmpty()) return null

    // Without a witnessed generation, only a lost day within this streak can lower it.
    // The ranking day may still be pending, so the streak can end on the preceding day.
    val generated = parseProgressLeaderboardInstantMillisOrNull(ranking.snapshotGeneratedAt) ?: return null
    val instant = Instant.ofEpochMilli(generated)
    if (instant.atZone(ZoneOffset.UTC).toLocalDate().toString() != ranking.asOfUtcDate) return null
    val date = instant.atZone(ZoneId.of(scopeKey.timeZone)).toLocalDate()
    val possibleDays = date.minusDays(serverDays.toLong()).toString()..date.toString()
    return maxOf(days, evidence.seriesStreakDays ?: 0).takeIf {
        evidence.corrections.any { correction ->
            correction.daysBeforeCorrection >= serverDays && correction.localDate in possibleDays
        }
    }
}
