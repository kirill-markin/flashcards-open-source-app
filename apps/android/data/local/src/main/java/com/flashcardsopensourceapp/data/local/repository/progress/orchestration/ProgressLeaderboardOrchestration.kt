package com.flashcardsopensourceapp.data.local.repository.progress.orchestration

import androidx.room.withTransaction
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.progress.cache.findProgressLeaderboardServerBase
import com.flashcardsopensourceapp.data.local.repository.progress.cache.leaderboardPayload
import com.flashcardsopensourceapp.data.local.repository.progress.cache.maxRankingExclusions
import com.flashcardsopensourceapp.data.local.repository.progress.cache.serializeProgressLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCacheEntity
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressObservationVersions
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRefreshCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRemoteRefreshSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressLeaderboardStoreInputs
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressLeaderboardStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressLeaderboardStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.isProgressLeaderboardRefreshDue
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext

@OptIn(ExperimentalCoroutinesApi::class)
internal fun Flow<ProgressLeaderboardStoreState?>.rollingSnapshots(
    timeProvider: TimeProvider
): Flow<ProgressLeaderboardSnapshot?> {
    return transformLatest { initial ->
        if (initial == null) {
            emit(null)
            return@transformLatest
        }
        val inputs = initial.inputs
        while (true) {
            val clock = createProgressClockSnapshot(timeProvider)
            val current = createProgressLeaderboardStoreState(inputs, clock.currentTimeMillis)
            val midnight = clock.today.plusDays(1).atStartOfDay(clock.zoneId).toInstant().toEpochMilli()
            val next = minOf(current.nextChangeAtMillis ?: midnight, midnight)
            emit(current.snapshot)
            delay(next - timeProvider.currentTimeMillis())
        }
    }.distinctUntilChanged().flowOn(Dispatchers.Default)
}

internal class ProgressLeaderboardOrchestration(
    private val database: AppDatabase,
    private val cloudAccountRepository: CloudAccountRepository,
    private val timeProvider: TimeProvider,
    private val observability: AppObservability,
    private val observationVersions: ProgressObservationVersions
) {
    private val state = MutableStateFlow<ProgressLeaderboardStoreState?>(null)
    private val failedRemoteLoadScopeKeyMutable = MutableStateFlow<String?>(null)
    private val refreshCoordinator = ProgressRefreshCoordinator()
    private val clockRevision = MutableStateFlow(0L)

    fun observeSnapshot(): Flow<ProgressLeaderboardSnapshot?> {
        return state.combine(clockRevision) { current, _ -> current }.rollingSnapshots(timeProvider)
            .combine(failedRemoteLoadScopeKeyMutable) { snapshot, failedScope ->
                snapshot?.copy(didLastRemoteLoadFail = serializeProgressLeaderboardScopeKey(snapshot.scopeKey) == failedScope)
            }
    }

    fun refreshClock() {
        clockRevision.update { it + 1 }
    }

    fun handleInputs(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressLeaderboardStoreState {
        val currentStoreState = createStoreState(
            inputs = inputs,
            clockSnapshot = clockSnapshot
        )
        state.value = currentStoreState
        return currentStoreState
    }

    suspend fun refreshIfInvalidated() {
        refreshFromCurrentStoreState(forceRemoteLoad = false)
    }

    suspend fun refreshManually() {
        refreshFromCurrentStoreState(forceRemoteLoad = false)
    }

    suspend fun refreshForReviewShortcut() {
        refreshFromCurrentStoreState(forceRemoteLoad = true)
    }

    // The whole five-window payload arrives in one request and the server regenerates
    // snapshots hourly, so the Progress refresh entry points respect nextRefreshAfter
    // instead of re-fetching per period or per pull-to-refresh.
    private suspend fun refreshFromCurrentStoreState(
        forceRemoteLoad: Boolean
    ) {
        val storeState = state.value ?: return
        refreshClock()
        if (storeState.cloudState != CloudAccountState.LINKED) {
            return
        }
        if (
            forceRemoteLoad.not() &&
            !isProgressLeaderboardRefreshDue(storeState.snapshot.leaderboard, timeProvider.currentTimeMillis())
        ) {
            return
        }

        val serializedScopeKey = serializeProgressLeaderboardScopeKey(scopeKey = storeState.scopeKey)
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
            val latestStoreState = state.value
            if (latestStoreState == null) {
                refreshCoordinator.endRefresh(scopeKey = serializedScopeKey)
                return
            }
            if (serializeProgressLeaderboardScopeKey(scopeKey = latestStoreState.scopeKey) != serializedScopeKey) {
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
        refreshStoreState: ProgressLeaderboardStoreState
    ) {
        val serializedScopeKey = serializeProgressLeaderboardScopeKey(scopeKey = refreshStoreState.scopeKey)
        val participationRevision = database.leaderboardParticipationRevision.get()
        val remoteLeaderboard = try {
            cloudAccountRepository.loadProgressLeaderboard()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            failedRemoteLoadScopeKeyMutable.value = serializedScopeKey
            if (shouldSuppressRemoteLoadWarning(refreshStoreState = refreshStoreState)) {
                return
            }
            logProgressRemoteLoadFailure(
                observability = observability,
                observationVersions = observationVersions,
                event = "progress_leaderboard_remote_load_failed",
                scopeId = refreshStoreState.scopeKey.scopeId,
                source = "leaderboard_remote_load",
                fields = listOf("scopeKey" to serializedScopeKey),
                error = error
            )
            return
        }

        val latestStoreState = state.value ?: return
        if (latestStoreState.scopeKey != refreshStoreState.scopeKey) {
            return
        }

        // A grade still undispatched after the response cannot be in that generation.
        val identity = latestStoreState.inputs.identity
        if (identity != refreshStoreState.inputs.identity) return
        val undispatched = buildSet {
            if (identity != null) for (workspace in identity.workspaceBindings.keys) {
                val remaining = maxRankingExclusions - size
                if (remaining == 0) break
                addAll(database.progressLocalCacheDao().undispatchedReviewIds(identity.ownerKey, workspace, remaining))
            }
        }
        val strongest = latestStoreState.inputs.bounds.groupBy { it.key }.mapValues { (_, bounds) ->
            bounds.maxBy { it.additionalCount }.total
        }
        val dao = database.progressRemoteCacheDao()
        val previous = dao.loadProgressLeaderboardCache(serializedScopeKey)
        val entry = withContext(Dispatchers.Default) {
            remoteLeaderboard.toCacheEntity(
                scopeKey = latestStoreState.scopeKey,
                updatedAtMillis = timeProvider.currentTimeMillis(),
                previous = previous?.leaderboardPayload(),
                undispatched = undispatched,
                strongest = strongest
            )
        }
        database.withTransaction {
            if (database.leaderboardParticipationRevision.get() != participationRevision) return@withTransaction
            if (dao.loadProgressLeaderboardCache(serializedScopeKey) != previous) return@withTransaction
            val current = state.value
            if (current?.scopeKey != latestStoreState.scopeKey || current.inputs.identity != identity) return@withTransaction
            dao.insertProgressLeaderboardCache(entry)
        }
        if (failedRemoteLoadScopeKeyMutable.value == serializedScopeKey) {
            failedRemoteLoadScopeKeyMutable.value = null
        }
    }

    private fun shouldSuppressRemoteLoadWarning(
        refreshStoreState: ProgressLeaderboardStoreState
    ): Boolean {
        val latestStoreState = state.value ?: return true
        if (latestStoreState.scopeKey != refreshStoreState.scopeKey) {
            return true
        }

        return latestStoreState.cloudState != CloudAccountState.LINKED
    }

    private fun createStoreState(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressLeaderboardStoreState {
        val scopeKey = createProgressLeaderboardScopeKey(cloudSettings = inputs.cloudSettings)
        return createProgressLeaderboardStoreState(
            inputs = ProgressLeaderboardStoreInputs(
                scopeKey = scopeKey,
                observed = inputs,
                serverBase = findProgressLeaderboardServerBase(
                    leaderboardCaches = inputs.leaderboardCaches,
                    scopeKey = scopeKey
                ),
                previous = state.value?.inputs,
                didLastRemoteLoadFail = failedRemoteLoadScopeKeyMutable.value ==
                    serializeProgressLeaderboardScopeKey(scopeKey = scopeKey)
            ),
            now = clockSnapshot.currentTimeMillis
        )
    }
}
