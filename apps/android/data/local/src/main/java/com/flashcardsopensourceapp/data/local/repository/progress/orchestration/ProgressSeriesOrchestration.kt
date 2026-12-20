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
import com.flashcardsopensourceapp.data.local.repository.progress.cache.persistProgressBase
import com.flashcardsopensourceapp.data.local.repository.progress.cache.recordObservedStreak
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCacheEntity
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressPendingReviewFingerprintEntries
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressBackgroundLauncher
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressObservationVersions
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRefreshCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRemoteRefreshSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.createProgressInvalidationSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressSyncBeforeRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.shouldSuppressProgressSeriesRemoteLoadWarning
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.supportsServerRefresh
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressReviewHistorySyncCheckpoint
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressSeriesStoreInputs
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressSeriesStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSeriesStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createReviewHistoryFingerprint
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.isProgressLocalCacheReady
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.effectiveProgress
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.outsideReport
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.personalReviews
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.personalDayCounts
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.reviewOverlay
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressSeriesScopeKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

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
    private val latestInputsMutable = MutableStateFlow<ProgressSummaryHandledInputs?>(null)
    private val syncCheckpoint = ProgressReviewHistorySyncCheckpoint()
    private val refreshCoordinator = ProgressRefreshCoordinator()

    fun observeSnapshot(): Flow<ProgressSeriesSnapshot?> {
        return snapshotMutable.asStateFlow()
    }

    // The badge already reads both caches. Reuse its inputs for retries while chart rendering is deferred.
    @Synchronized
    fun observeHistory(summary: ProgressSummaryHandledInputs) {
        latestInputsMutable.value = summary
        val inputs = summary.inputs
        val scopeKey = summary.seriesScopeKey
        val published = snapshotMutable.value
        if (published != null && (published.scopeKey != scopeKey ||
                published.practiceIdentity != inputs.practice.identity)
        ) {
            publishSnapshotIfChanged(null)
        }
        val serializedScopeKey = serializeProgressSeriesScopeKey(scopeKey)
        val shouldRefresh = syncCheckpoint.shouldRefresh(
            scopeKey = serializedScopeKey,
            reviewHistoryFingerprint = summary.currentStoreState.reviewHistoryFingerprint,
            inputs = inputs,
            cachedWatermarks = summary.seriesWatermarks,
            cachedPracticeWatermarks = summary.seriesPracticeWatermarks,
            isLocalCacheReady = summary.currentStoreState.isLocalCacheReady
        )
        if (!shouldRefresh) return

        backgroundLauncher.launchAndLogFailure(
            event = "progress_series_background_refresh_failed",
            fields = listOf("scopeKey" to serializedScopeKey)
        ) {
            val storeState = currentStoreState() ?: return@launchAndLogFailure
            if (storeState.scopeKey != scopeKey) return@launchAndLogFailure
            refreshFromStoreState(
                storeState = storeState,
                requestedSyncMode = ProgressRemoteRefreshSyncMode.SKIP_SYNC
            )
        }
    }

    fun handleInputs(
        summary: ProgressSummaryHandledInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressSeriesStoreState {
        val currentStoreState = createProgressSeriesStoreState(
            inputs = createStoreInputs(handled = summary, clockSnapshot = clockSnapshot)
        )
        publishSnapshotIfChanged(snapshot = currentStoreState.snapshot)
        return currentStoreState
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

        val identity = resolvedRefreshStoreState.snapshot?.practiceIdentity ?: return null
        val request = latestInputsMutable.value?.inputs?.takeIf { it.practice.identity == identity } ?: return null
        val observedHistory = syncCheckpoint.historyForRefresh(
            scopeKey = serializedScopeKey,
            reviewHistoryFingerprint = resolvedRefreshStoreState.reviewHistoryFingerprint,
            practiceIdentity = identity
        )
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
        val latestSnapshot = latestStoreState.snapshot ?: return null
        if (latestStoreState.scopeKey != resolvedRefreshStoreState.scopeKey ||
            latestSnapshot.practiceIdentity != identity
        ) {
            return null
        }

        refreshCoordinator.persistRemoteRefresh(scopeKey = serializedScopeKey) {
            val persisted = database.persistProgressBase(
                request, identity, latestSnapshot.serverBase?.practice, remoteSeries.practice
            ) { practice ->
                val entry = remoteSeries.copy(practice = practice).toCacheEntity(
                    scopeKey = latestStoreState.scopeKey,
                    updatedAtMillis = timeProvider.currentTimeMillis(),
                    identity = identity
                )
                database.progressRemoteCacheDao().insertProgressSeriesCache(
                    entry.copy(reviewHistoryWatermarksJson = request.recordObservedStreak(entry.reviewHistoryWatermarksJson, entry.scopeId))
                )
            }
            if (!persisted) return@persistRemoteRefresh
            syncCheckpoint.recordCacheWrite(
                history = observedHistory,
                watermarks = remoteSeries.reviewHistoryWatermarks,
                practiceWatermarks = remoteSeries.practice?.practiceHistoryWatermarks
            )
        }
        return null
    }

    @Synchronized
    private fun publishSnapshotIfChanged(
        snapshot: ProgressSeriesSnapshot?
    ) {
        if (snapshot != null && snapshot.practiceIdentity != latestInputsMutable.value?.inputs?.practice?.identity) return
        if (snapshotMutable.value == snapshot) {
            return
        }

        snapshotMutable.value = snapshot
    }

    private fun currentStoreState(): ProgressSeriesStoreState? {
        val latestInputs = latestInputsMutable.value ?: return null
        return createProgressSeriesStoreState(
            inputs = createStoreInputs(
                handled = latestInputs,
                clockSnapshot = createProgressClockSnapshot(timeProvider = timeProvider)
            )
        )
    }

    private fun createStoreInputs(
        handled: ProgressSummaryHandledInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressSeriesStoreInputs {
        val inputs = handled.inputs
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
        val summaryKey = createProgressSummaryScopeKey(inputs.cloudSettings, clockSnapshot.today, clockSnapshot.zoneId)
        val effective = inputs.effectiveProgress(summaryKey, scopeKey)
        val summary = effective.summary
        val personal = inputs.personalReviews(effective.behind).filter { it.localDate in effective.reviewDates }
        val sharedHistory = supportsServerRefresh(inputs.cloudSettings.cloudState) || inputs.syncStates.any { it.lastReviewSequenceId > 0L }
        val committedDates = handled.committedReviewDates.takeIf {
            handled.currentStoreState.scopeKey.canCarryReviewDatesTo(summaryKey)
        }.orEmpty()
        return ProgressSeriesStoreInputs(
            scopeKey = scopeKey,
            cloudState = inputs.cloudSettings.cloudState,
            practice = effective.practice,
            practiceSnapshot = inputs.practiceSnapshot,
            workspaceIds = workspaceIds,
            localDayCounts = if (sharedHistory) {
                personal.outsideReport(effective.series).personalDayCounts(scopeKey.timeZone)
            } else inputs.localDayCounts,
            personalReviewDates = effective.reviewDates + committedDates +
                listOfNotNull(summary?.lastReviewedOn, scopeKey.to.takeIf { summary?.hasReviewedToday == true }),
            isLocalCacheReady = isLocalCacheReady,
            serverBase = effective.series,
            originalBase = effective.originalSeries,
            pendingReviewLocalDates = effective.series?.let { personal.reviewOverlay(it) }.orEmpty(),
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
