package com.flashcardsopensourceapp.data.local.repository.progress.orchestration

import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.GuestSignInPendingException
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewHistoryWatermark
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummarySnapshot
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.progress.ProgressCloudIdentityTransitionException
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressLocalCacheReadinessCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.cache.persistProgressBase
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCacheEntity
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSeriesOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSummaryOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressPendingReviewLocalDate
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressPendingReviewFingerprintEntries
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressPendingReviewLocalDate
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressPendingReviewLocalDates
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressBackgroundLauncher
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressObservationVersions
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRefreshCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRemoteRefreshSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.createProgressInvalidationSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressSyncBeforeRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.supportsServerRefresh
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressReviewHistorySyncCheckpoint
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressSummaryStoreInputs
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressSummaryStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSummaryStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createReviewHistoryFingerprint
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.isProgressLocalCacheReady
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.personalReviewDates
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressSummaryScopeKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class ProgressSummaryHandledInputs(
    val inputs: ProgressObservedInputs,
    val committedReviewDates: Set<String>,
    val shouldRefreshAfterSync: Boolean,
    val currentStoreState: ProgressSummaryStoreState,
    val seriesScopeKey: ProgressSeriesScopeKey,
    val seriesWatermarks: List<ProgressReviewHistoryWatermark>?,
    val seriesPracticeWatermarks: Map<String, Long>?
)

// Workspace day counts alone cannot confirm a personal rating after its outbox ACK.
private data class ProgressSummaryRatingPatch(
    val scopeKey: ProgressSummaryScopeKey,
    val localDate: ProgressPendingReviewLocalDate
)

internal fun ProgressSummaryScopeKey.canCarryReviewDatesTo(scope: ProgressSummaryScopeKey): Boolean =
    scopeId == scope.scopeId && timeZone == scope.timeZone && referenceLocalDate <= scope.referenceLocalDate

// Every local cache write updates the review-history and cache-state versions in one
// transaction, but Room re-queries the two tables separately, so one emission can pair a new
// version with an old one. Such a view keeps the shown summary of the same scope instead of
// blanking the badge; the caller still runs ensureLocalCacheReady for it, so a gap that does
// not resolve is rebuilt. See docs/fsrs-scheduling-logic.md#non-blocking-review.
private fun shouldKeepPublishedSummaryWhileCacheCatchesUp(
    publishedSnapshot: ProgressSummarySnapshot?,
    storeState: ProgressSummaryStoreState
): Boolean {
    return storeState.isLocalCacheReady.not() && publishedSnapshot?.scopeKey == storeState.scopeKey
}

internal class ProgressSummaryOrchestration(
    private val database: AppDatabase,
    private val cloudAccountRepository: CloudAccountRepository,
    private val syncRepository: SyncRepository,
    private val timeProvider: TimeProvider,
    private val cacheReadinessCoordinator: ProgressLocalCacheReadinessCoordinator,
    private val backgroundLauncher: ProgressBackgroundLauncher,
    private val observability: AppObservability,
    private val observationVersions: ProgressObservationVersions
) {
    private val snapshotMutable = MutableStateFlow<ProgressSummarySnapshot?>(null)
    private val latestInputsMutable = MutableStateFlow<ProgressObservedInputs?>(null)
    private val syncCheckpoint = ProgressReviewHistorySyncCheckpoint()
    private val refreshCoordinator = ProgressRefreshCoordinator()
    // Guards ratingPatches and orders their updates with observed inputs. Every store state
    // built under it merges the patches, so an observed emission that still lacks a rating
    // (Room re-queries each table separately) cannot publish the badge without it.
    private val snapshotPublishLock = Any()
    private var ratingPatches: List<ProgressSummaryRatingPatch> = emptyList()

    fun observeSnapshot(): Flow<ProgressSummarySnapshot?> {
        return snapshotMutable.asStateFlow()
    }

    fun handleInputs(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressSummaryHandledInputs {
        synchronized(snapshotPublishLock) {
            val identityChanged = latestInputsMutable.value?.practice?.identity != inputs.practice.identity
            latestInputsMutable.value = inputs
            if (identityChanged) ratingPatches = emptyList()
            val storeInputs = createStoreInputs(inputs = inputs, clockSnapshot = clockSnapshot)
            ratingPatches = ratingPatches.filter {
                it.scopeKey.canCarryReviewDatesTo(storeInputs.scopeKey) && it.localDate.workspaceId in storeInputs.workspaceIds
            }
            val currentStoreState = createProgressSummaryStoreState(inputs = storeInputs)
            val shouldRefresh = syncCheckpoint.shouldRefresh(
                scopeKey = serializeProgressSummaryScopeKey(currentStoreState.scopeKey),
                reviewHistoryFingerprint = currentStoreState.reviewHistoryFingerprint,
                inputs = inputs,
                cachedWatermarks = storeInputs.serverBase?.reviewHistoryWatermarks,
                cachedPracticeWatermarks = storeInputs.serverBase?.practice?.practiceHistoryWatermarks,
                isLocalCacheReady = currentStoreState.isLocalCacheReady
            )
            if (identityChanged ||
                shouldKeepPublishedSummaryWhileCacheCatchesUp(
                    publishedSnapshot = snapshotMutable.value,
                    storeState = currentStoreState
                ).not()
            ) {
                publishSnapshotIfChanged(snapshot = currentStoreState.snapshot)
            }
            return ProgressSummaryHandledInputs(
                inputs = inputs,
                committedReviewDates = ratingPatches.mapTo(mutableSetOf()) { it.localDate.localDate },
                shouldRefreshAfterSync = shouldRefresh,
                currentStoreState = currentStoreState,
                seriesScopeKey = storeInputs.seriesScopeKey,
                seriesWatermarks = storeInputs.seriesServerBase?.reviewHistoryWatermarks,
                seriesPracticeWatermarks = storeInputs.seriesServerBase?.practice?.practiceHistoryWatermarks
            )
        }
    }

    fun applyRating(
        reviewLog: ReviewLogEntity,
        clockSnapshot: ProgressClockSnapshot
    ) {
        synchronized(snapshotPublishLock) {
            val latestInputs = latestInputsMutable.value ?: return
            val scopeKey = createProgressSummaryScopeKey(
                cloudSettings = latestInputs.cloudSettings,
                today = clockSnapshot.today,
                zoneId = clockSnapshot.zoneId
            )
            val patch = ProgressSummaryRatingPatch(
                scopeKey = scopeKey,
                localDate = createProgressPendingReviewLocalDate(
                    reviewLog = reviewLog,
                    fallbackTimeZone = scopeKey.timeZone
                )
            )
            if (ratingPatches.none { it.scopeKey == scopeKey && it.localDate.localDate == patch.localDate.localDate }) {
                ratingPatches = ratingPatches + patch
            }
            val storeInputs = createStoreInputs(
                inputs = latestInputs,
                clockSnapshot = clockSnapshot
            )
            if (storeInputs.isLocalCacheReady.not()) {
                return
            }
            publishSnapshotIfChanged(
                snapshot = createProgressSummaryStoreState(inputs = storeInputs).snapshot
            )
        }
    }

    fun launchSyncCompletedRefreshIfNeeded(
        handledInputs: ProgressSummaryHandledInputs
    ) {
        val currentStoreState = handledInputs.currentStoreState
        if (!handledInputs.shouldRefreshAfterSync) return

        backgroundLauncher.launchAndLogFailure(
            event = "progress_summary_background_refresh_failed",
            fields = listOf(
                "scopeKey" to serializeProgressSummaryScopeKey(scopeKey = currentStoreState.scopeKey)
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
            "Progress summary snapshot is required once the local progress cache is ready."
        }
        val publishedScopeKey = snapshotMutable.value?.scopeKey
        publishSnapshotIfChanged(snapshot = snapshot)
        if (supportsServerRefresh(cloudState = storeState.cloudState).not()) {
            return
        }

        val syncMode = refreshCoordinator.deferredGuestSignInSyncMode(
            scopeKey = serializeProgressSummaryScopeKey(scopeKey = storeState.scopeKey)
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
                "Progress summary snapshot is required once the local progress cache is ready."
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
        storeState: ProgressSummaryStoreState,
        requestedSyncMode: ProgressRemoteRefreshSyncMode
    ) {
        if (supportsServerRefresh(cloudState = storeState.cloudState).not()) {
            return
        }

        val serializedScopeKey = serializeProgressSummaryScopeKey(scopeKey = storeState.scopeKey)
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
            if (serializeProgressSummaryScopeKey(scopeKey = latestStoreState.scopeKey) != serializedScopeKey) {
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
        refreshStoreState: ProgressSummaryStoreState,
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
                    event = "progress_summary_sync_before_remote_load_failed",
                    scopeId = resolvedRefreshStoreState.scopeKey.scopeId,
                    source = "summary_sync_before_remote_load",
                    fields = listOf(
                        "scopeKey" to serializeProgressSummaryScopeKey(
                            scopeKey = resolvedRefreshStoreState.scopeKey
                        ),
                        "timeZone" to resolvedRefreshStoreState.scopeKey.timeZone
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
        val request = latestInputsMutable.value?.takeIf { it.practice.identity == identity } ?: return null
        val observedHistory = syncCheckpoint.historyForRefresh(
            scopeKey = serializedScopeKey,
            reviewHistoryFingerprint = resolvedRefreshStoreState.reviewHistoryFingerprint,
            practiceIdentity = identity
        )
        val remoteSummary = try {
            cloudAccountRepository.loadProgressSummary(
                timeZone = resolvedRefreshStoreState.scopeKey.timeZone
            )
        } catch (_: GuestSignInPendingException) {
            return ProgressRemoteRefreshSyncMode.SKIP_SYNC
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (
                error is ProgressCloudIdentityTransitionException &&
                resolvedRefreshStoreState.cloudState == CloudAccountState.LINKED
            ) {
                return null
            }
            logProgressRemoteLoadFailure(
                observability = observability,
                observationVersions = observationVersions,
                event = "progress_summary_remote_load_failed",
                scopeId = resolvedRefreshStoreState.scopeKey.scopeId,
                source = "summary_remote_load",
                fields = listOf(
                    "scopeKey" to serializeProgressSummaryScopeKey(
                        scopeKey = resolvedRefreshStoreState.scopeKey
                    ),
                    "timeZone" to resolvedRefreshStoreState.scopeKey.timeZone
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
                request, identity, latestSnapshot.serverBase?.practice, remoteSummary.practice
            ) { practice ->
                database.progressRemoteCacheDao().insertProgressSummaryCache(
                    entry = remoteSummary.copy(practice = practice).toCacheEntity(
                        scopeKey = latestStoreState.scopeKey,
                        updatedAtMillis = timeProvider.currentTimeMillis(),
                        identity = identity
                    )
                )
            }
            if (!persisted) return@persistRemoteRefresh
            syncCheckpoint.recordCacheWrite(
                history = observedHistory,
                watermarks = remoteSummary.reviewHistoryWatermarks,
                practiceWatermarks = remoteSummary.practice?.practiceHistoryWatermarks
            )
        }
        return null
    }

    private fun publishSnapshotIfChanged(
        snapshot: ProgressSummarySnapshot?
    ) {
        synchronized(snapshotPublishLock) {
            if (snapshot != null && snapshot.practiceIdentity != latestInputsMutable.value?.practice?.identity) return
            snapshotMutable.value = snapshot
        }
    }

    private fun currentStoreState(): ProgressSummaryStoreState? {
        synchronized(snapshotPublishLock) {
            val latestInputs = latestInputsMutable.value ?: return null
            return createProgressSummaryStoreState(
                inputs = createStoreInputs(
                    inputs = latestInputs,
                    clockSnapshot = createProgressClockSnapshot(timeProvider = timeProvider)
                )
            )
        }
    }

    // Call with snapshotPublishLock held: it merges ratingPatches.
    private fun createStoreInputs(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressSummaryStoreInputs {
        val scopeKey = createProgressSummaryScopeKey(
            cloudSettings = inputs.cloudSettings,
            today = clockSnapshot.today,
            zoneId = clockSnapshot.zoneId
        )
        val seriesScopeKey = createProgressSeriesScopeKey(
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
        val summary = inputs.summaryCaches.firstOrNull {
            it.scopeKey == serializeProgressSummaryScopeKey(scopeKey)
        }?.toCloudProgressSummaryOrNull(inputs.practice.identity)
        return ProgressSummaryStoreInputs(
            scopeKey = scopeKey,
            cloudState = inputs.cloudSettings.cloudState,
            practice = inputs.practice,
            practiceSnapshot = inputs.practiceSnapshot,
            workspaceIds = workspaceIds,
            personalReviewDates = inputs.personalReviewDates(summary, scopeKey),
            isLocalCacheReady = isLocalCacheReady,
            serverBase = summary,
            seriesScopeKey = seriesScopeKey,
            seriesServerBase = inputs.seriesCaches.firstOrNull { entry ->
                entry.scopeKey == serializeProgressSeriesScopeKey(scopeKey = seriesScopeKey)
            }?.toCloudProgressSeriesOrNull(inputs.practice.identity),
            pendingReviewLocalDates = if (isLocalCacheReady) {
                createProgressPendingReviewLocalDates(
                    pendingReviewOutboxEntries = inputs.pendingReviewOutboxEntries,
                    workspaceIds = workspaceIds,
                    timeZone = scopeKey.timeZone
                ) + ratingPatches.filter { patch ->
                    patch.scopeKey.canCarryReviewDatesTo(scopeKey)
                }.map(ProgressSummaryRatingPatch::localDate)
            } else {
                emptyList()
            },
            // Outbox entries only, never ratingPatches: a patch must not look like a sync change.
            reviewHistoryFingerprint = createReviewHistoryFingerprint(
                reviewHistoryStates = inputs.reviewHistoryStates,
                pendingReviewEntries = pendingReviewFingerprintEntries,
                syncStates = inputs.syncStates,
                workspaceIds = workspaceIds
            ),
            syncStatus = inputs.syncStatus,
            today = clockSnapshot.today
        )
    }
}
