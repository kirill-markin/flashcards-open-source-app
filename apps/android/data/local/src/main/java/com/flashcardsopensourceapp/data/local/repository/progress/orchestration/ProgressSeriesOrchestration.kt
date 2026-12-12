package com.flashcardsopensourceapp.data.local.repository.progress.orchestration

import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.cloud.GuestSignInPendingException
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesSnapshot
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressLocalCacheReadinessCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCacheEntity
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSeriesOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressPendingReviewFingerprintEntries
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressPendingReviewLocalDates
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressBackgroundLauncher
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressObservationVersions
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRefreshCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRemoteRefreshSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.createProgressInvalidationSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressSyncBeforeRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.shouldSuppressProgressSeriesRemoteLoadWarning
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.supportsServerRefresh
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressSeriesStoreInputs
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressSeriesStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSeriesStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createReviewHistoryFingerprint
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.didSyncCompleteWithReviewHistoryChange
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.isProgressLocalCacheReady
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressSeriesScopeKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class ProgressSeriesHandledInputs(
    val previousStoreState: ProgressSeriesStoreState?,
    val currentStoreState: ProgressSeriesStoreState
)

internal class ProgressSeriesOrchestration(
    private val database: AppDatabase,
    private val cloudAccountRepository: CloudAccountRepository,
    private val syncRepository: SyncRepository,
    private val timeProvider: TimeProvider,
    private val cacheReadinessCoordinator: ProgressLocalCacheReadinessCoordinator,
    private val backgroundLauncher: ProgressBackgroundLauncher,
    private val observability: AppObservability,
    private val observationVersions: ProgressObservationVersions
) {
    private val snapshotMutable = MutableStateFlow<ProgressSeriesSnapshot?>(null)
    private val latestInputsMutable = MutableStateFlow<ProgressObservedInputs?>(null)
    private val latestStoreStateMutable = MutableStateFlow<ProgressSeriesStoreState?>(null)
    private val refreshCoordinator = ProgressRefreshCoordinator()

    fun observeSnapshot(): Flow<ProgressSeriesSnapshot?> {
        return snapshotMutable.asStateFlow()
    }

    // Keeps on-demand refreshes on current inputs while the snapshot itself waits for the next
    // full Progress recompute; see docs/fsrs-scheduling-logic.md#non-blocking-review.
    fun rememberLatestInputs(inputs: ProgressObservedInputs) {
        latestInputsMutable.value = inputs
    }

    fun handleInputs(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressSeriesHandledInputs {
        latestInputsMutable.value = inputs
        val previousStoreState = latestStoreStateMutable.value
        val currentStoreState = createProgressSeriesStoreState(
            inputs = createStoreInputs(
                inputs = inputs,
                clockSnapshot = clockSnapshot
            )
        )
        latestStoreStateMutable.value = currentStoreState
        publishSnapshotIfChanged(snapshot = currentStoreState.snapshot)
        return ProgressSeriesHandledInputs(
            previousStoreState = previousStoreState,
            currentStoreState = currentStoreState
        )
    }

    fun launchSyncCompletedRefreshIfNeeded(
        handledInputs: ProgressSeriesHandledInputs
    ) {
        val currentStoreState = handledInputs.currentStoreState
        if (
            didSyncCompleteWithReviewHistoryChange(
                previousSuccessfulSyncAtMillis =
                    handledInputs.previousStoreState?.syncStatus?.lastSuccessfulSyncAtMillis,
                currentSuccessfulSyncAtMillis = currentStoreState.syncStatus.lastSuccessfulSyncAtMillis,
                previousReviewHistoryFingerprint = handledInputs.previousStoreState?.reviewHistoryFingerprint,
                currentReviewHistoryFingerprint = currentStoreState.reviewHistoryFingerprint
            ).not()
        ) {
            return
        }

        backgroundLauncher.launchAndLogFailure(
            event = "progress_series_background_refresh_failed",
            fields = listOf(
                "scopeKey" to serializeProgressSeriesScopeKey(scopeKey = currentStoreState.scopeKey)
            )
        ) {
            refreshFromStoreState(
                storeState = currentStoreState,
                requestedSyncMode = ProgressRemoteRefreshSyncMode.SKIP_SYNC
            )
        }
    }

    suspend fun refreshIfInvalidated() {
        var storeState = currentStoreState() ?: return
        if (storeState.isLocalCacheReady.not()) {
            cacheReadinessCoordinator.ensureLocalCacheReady(timeZone = storeState.scopeKey.timeZone)
            storeState = currentStoreState() ?: return
            if (storeState.isLocalCacheReady.not()) {
                return
            }
        }

        val snapshot = requireNotNull(storeState.snapshot) {
            "Progress series snapshot is required once the local progress cache is ready."
        }
        val publishedScopeKey = snapshotMutable.value?.scopeKey
        publishSnapshotIfChanged(snapshot = snapshot)
        if (supportsServerRefresh(cloudState = storeState.cloudState).not()) {
            return
        }

        val syncMode = refreshCoordinator.deferredGuestSignInSyncMode(
            scopeKey = serializeProgressSeriesScopeKey(scopeKey = storeState.scopeKey)
        ) ?: createProgressInvalidationSyncMode(
            currentScopeKey = storeState.scopeKey,
            publishedScopeKey = publishedScopeKey,
            hasServerBase = snapshot.serverBase != null
        ) ?: return
        refreshFromStoreState(storeState = storeState, requestedSyncMode = syncMode)
    }

    suspend fun refreshManually() {
        var storeState = currentStoreState() ?: return
        if (storeState.isLocalCacheReady.not()) {
            cacheReadinessCoordinator.ensureLocalCacheReady(timeZone = storeState.scopeKey.timeZone)
            storeState = currentStoreState() ?: return
            if (storeState.isLocalCacheReady.not()) {
                return
            }
        }

        publishSnapshotIfChanged(
            snapshot = requireNotNull(storeState.snapshot) {
                "Progress series snapshot is required once the local progress cache is ready."
            }
        )
        if (supportsServerRefresh(cloudState = storeState.cloudState).not()) {
            return
        }

        refreshFromStoreState(
            storeState = storeState,
            requestedSyncMode = ProgressRemoteRefreshSyncMode.SYNC_BEFORE_REMOTE_LOAD
        )
    }

    private suspend fun refreshFromStoreState(
        storeState: ProgressSeriesStoreState,
        requestedSyncMode: ProgressRemoteRefreshSyncMode
    ) {
        if (supportsServerRefresh(cloudState = storeState.cloudState).not()) {
            return
        }

        val serializedScopeKey = serializeProgressSeriesScopeKey(scopeKey = storeState.scopeKey)
        var syncMode = requestedSyncMode
        if (
            refreshCoordinator.beginRefresh(
                scopeKey = serializedScopeKey,
                syncMode = syncMode
            ).not()
        ) {
            return
        }

        var refreshStoreState = storeState
        while (true) {
            val queuedSyncMode = refreshCoordinator.runRefreshIteration(
                scopeKey = serializedScopeKey,
                isCurrentScope = { currentStoreState()?.scopeKey == storeState.scopeKey }
            ) {
                performRefresh(
                    refreshStoreState = refreshStoreState,
                    syncMode = syncMode,
                    serializedScopeKey = serializedScopeKey
                )
            } ?: return
            val latestStoreState = currentStoreState()
            if (latestStoreState == null) {
                refreshCoordinator.endRefresh(scopeKey = serializedScopeKey)
                return
            }
            if (serializeProgressSeriesScopeKey(scopeKey = latestStoreState.scopeKey) != serializedScopeKey) {
                refreshCoordinator.endRefresh(scopeKey = serializedScopeKey)
                return
            }
            if (supportsServerRefresh(cloudState = latestStoreState.cloudState).not()) {
                refreshCoordinator.endRefresh(scopeKey = serializedScopeKey)
                return
            }
            refreshStoreState = latestStoreState
            syncMode = queuedSyncMode
        }
    }

    private suspend fun performRefresh(
        refreshStoreState: ProgressSeriesStoreState,
        syncMode: ProgressRemoteRefreshSyncMode,
        serializedScopeKey: String
    ): ProgressRemoteRefreshSyncMode? {
        var resolvedRefreshStoreState = refreshStoreState
        if (resolvedRefreshStoreState.isLocalCacheReady.not()) {
            return null
        }
        if (syncMode == ProgressRemoteRefreshSyncMode.SYNC_BEFORE_REMOTE_LOAD) {
            try {
                syncRepository.syncNow()
            } catch (_: GuestSignInPendingException) {
                return ProgressRemoteRefreshSyncMode.SYNC_BEFORE_REMOTE_LOAD
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                logProgressSyncBeforeRemoteLoadFailure(
                    observability = observability,
                    observationVersions = observationVersions,
                    event = "progress_series_sync_before_remote_load_failed",
                    scopeId = resolvedRefreshStoreState.scopeKey.scopeId,
                    source = "series_sync_before_remote_load",
                    fields = listOf(
                        "scopeKey" to serializeProgressSeriesScopeKey(
                            scopeKey = resolvedRefreshStoreState.scopeKey
                        ),
                        "timeZone" to resolvedRefreshStoreState.scopeKey.timeZone,
                        "from" to resolvedRefreshStoreState.scopeKey.from,
                        "to" to resolvedRefreshStoreState.scopeKey.to
                    ),
                    error = error
                )
                return null
            }
            resolvedRefreshStoreState = currentStoreState() ?: return null
            if (resolvedRefreshStoreState.scopeKey != refreshStoreState.scopeKey) {
                return null
            }
            if (supportsServerRefresh(cloudState = resolvedRefreshStoreState.cloudState).not()) {
                return null
            }
            if (resolvedRefreshStoreState.isLocalCacheReady.not()) {
                return null
            }
        }

        val remoteSeries = try {
            cloudAccountRepository.loadProgressSeries(
                timeZone = resolvedRefreshStoreState.scopeKey.timeZone,
                from = resolvedRefreshStoreState.scopeKey.from,
                to = resolvedRefreshStoreState.scopeKey.to
            )
        } catch (_: GuestSignInPendingException) {
            return ProgressRemoteRefreshSyncMode.SKIP_SYNC
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (
                shouldSuppressProgressSeriesRemoteLoadWarning(
                    latestStoreState = currentStoreState(),
                    refreshStoreState = resolvedRefreshStoreState
                )
            ) {
                return null
            }
            logProgressRemoteLoadFailure(
                observability = observability,
                observationVersions = observationVersions,
                event = "progress_series_remote_load_failed",
                scopeId = resolvedRefreshStoreState.scopeKey.scopeId,
                source = "series_remote_load",
                fields = listOf(
                    "scopeKey" to serializeProgressSeriesScopeKey(
                        scopeKey = resolvedRefreshStoreState.scopeKey
                    ),
                    "timeZone" to resolvedRefreshStoreState.scopeKey.timeZone,
                    "from" to resolvedRefreshStoreState.scopeKey.from,
                    "to" to resolvedRefreshStoreState.scopeKey.to
                ),
                error = error
            )
            return null
        }

        val latestStoreState = currentStoreState() ?: return null
        if (latestStoreState.scopeKey != resolvedRefreshStoreState.scopeKey) {
            return null
        }

        refreshCoordinator.persistRemoteRefresh(scopeKey = serializedScopeKey) {
            database.progressRemoteCacheDao().insertProgressSeriesCache(
                entry = remoteSeries.toCacheEntity(
                    scopeKey = latestStoreState.scopeKey,
                    updatedAtMillis = timeProvider.currentTimeMillis()
                )
            )
        }
        return null
    }

    private fun publishSnapshotIfChanged(
        snapshot: ProgressSeriesSnapshot?
    ) {
        if (snapshotMutable.value == snapshot) {
            return
        }

        snapshotMutable.value = snapshot
    }

    private fun currentStoreState(): ProgressSeriesStoreState? {
        val latestInputs = latestInputsMutable.value ?: return null
        return createProgressSeriesStoreState(
            inputs = createStoreInputs(
                inputs = latestInputs,
                clockSnapshot = createProgressClockSnapshot(timeProvider = timeProvider)
            )
        )
    }

    private fun createStoreInputs(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressSeriesStoreInputs {
        val scopeKey = createProgressSeriesScopeKey(
            cloudSettings = inputs.cloudSettings,
            today = clockSnapshot.today,
            zoneId = clockSnapshot.zoneId
        )
        val workspaceIds: List<String> = inputs.workspaces.map(WorkspaceEntity::workspaceId)
        val pendingReviewFingerprintEntries = createProgressPendingReviewFingerprintEntries(
            pendingReviewOutboxEntries = inputs.pendingReviewOutboxEntries,
            workspaceIds = workspaceIds
        )
        val isLocalCacheReady = isProgressLocalCacheReady(
            reviewHistoryStates = inputs.reviewHistoryStates,
            localCacheStates = inputs.localCacheStates,
            workspaceIds = workspaceIds,
            timeZone = scopeKey.timeZone
        )
        return ProgressSeriesStoreInputs(
            scopeKey = scopeKey,
            cloudState = inputs.cloudSettings.cloudState,
            workspaceIds = workspaceIds,
            localDayCounts = inputs.localDayCounts,
            isLocalCacheReady = isLocalCacheReady,
            serverBase = inputs.seriesCaches.firstOrNull { entry ->
                entry.scopeKey == serializeProgressSeriesScopeKey(scopeKey = scopeKey)
            }?.toCloudProgressSeriesOrNull(),
            pendingReviewLocalDates = if (isLocalCacheReady) {
                createProgressPendingReviewLocalDates(
                    pendingReviewOutboxEntries = inputs.pendingReviewOutboxEntries,
                    workspaceIds = workspaceIds,
                    timeZone = scopeKey.timeZone
                )
            } else {
                emptyList()
            },
            reviewHistoryFingerprint = createReviewHistoryFingerprint(
                reviewHistoryStates = inputs.reviewHistoryStates,
                pendingReviewEntries = pendingReviewFingerprintEntries,
                syncStates = inputs.syncStates,
                workspaceIds = workspaceIds
            ),
            syncStatus = inputs.syncStatus
        )
    }
}
