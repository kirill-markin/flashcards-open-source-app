package com.flashcardsopensourceapp.data.local.repository.progress.orchestration

import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.cloud.GuestSignInPendingException
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleSnapshot
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.repository.progress.cache.findProgressReviewScheduleServerBase
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCacheEntity
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.hasPendingProgressReviewScheduleCardChanges
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressBackgroundLauncher
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressObservationVersions
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRefreshCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressRemoteRefreshSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.createProgressInvalidationSyncMode
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRefreshWarning
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressSyncBeforeRemoteLoadFailure
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.shouldSuppressProgressReviewScheduleRemoteLoadWarning
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.supportsServerRefresh
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressReviewScheduleStoreInputs
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressReviewScheduleStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressReviewScheduleSyncRefreshTrackerState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressReviewScheduleScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressReviewScheduleStoreState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createReviewScheduleFingerprint
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.didSyncCompleteWithReviewScheduleChange
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.isProgressReviewScheduleLocalScopeHydrated
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressReviewScheduleScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.updateProgressReviewScheduleSyncRefreshTrackerState
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.validateProgressReviewScheduleBuckets
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.validateProgressReviewScheduleResponseTimeZone
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class ProgressReviewScheduleHandledInputs(
    val previousStoreState: ProgressReviewScheduleStoreState?,
    val currentStoreState: ProgressReviewScheduleStoreState,
    val shouldRefreshAfterSync: Boolean
)

internal class ProgressReviewScheduleOrchestration(
    private val database: AppDatabase,
    private val cloudAccountRepository: CloudAccountRepository,
    private val syncRepository: SyncRepository,
    private val timeProvider: TimeProvider,
    private val backgroundLauncher: ProgressBackgroundLauncher,
    private val observability: AppObservability,
    private val observationVersions: ProgressObservationVersions
) {
    private val snapshotMutable = MutableStateFlow<ProgressReviewScheduleSnapshot?>(null)
    private val latestInputsMutable = MutableStateFlow<ProgressObservedInputs?>(null)
    private val latestStoreStateMutable = MutableStateFlow<ProgressReviewScheduleStoreState?>(null)
    private val refreshCoordinator = ProgressRefreshCoordinator()
    private var syncRefreshTrackerState: ProgressReviewScheduleSyncRefreshTrackerState? = null

    fun observeSnapshot(): Flow<ProgressReviewScheduleSnapshot?> {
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
    ): ProgressReviewScheduleHandledInputs {
        latestInputsMutable.value = inputs
        val previousStoreState = latestStoreStateMutable.value
        val currentStoreState = createProgressReviewScheduleStoreState(
            inputs = createStoreInputs(
                inputs = inputs,
                clockSnapshot = clockSnapshot
            )
        )
        latestStoreStateMutable.value = currentStoreState
        publishSnapshotIfChanged(snapshot = currentStoreState.snapshot)
        val syncRefreshTrackerResult = updateProgressReviewScheduleSyncRefreshTrackerState(
            previousState = syncRefreshTrackerState,
            serializedScopeKey = serializeProgressReviewScheduleScopeKey(
                scopeKey = currentStoreState.scopeKey
            ),
            reviewScheduleFingerprint = currentStoreState.reviewScheduleFingerprint,
            hasPendingScheduleImpactingCardChanges =
                currentStoreState.hasPendingScheduleImpactingCardChanges,
            currentSuccessfulSyncAtMillis = currentStoreState.syncStatus.lastSuccessfulSyncAtMillis
        )
        syncRefreshTrackerState = syncRefreshTrackerResult.state

        return ProgressReviewScheduleHandledInputs(
            previousStoreState = previousStoreState,
            currentStoreState = currentStoreState,
            shouldRefreshAfterSync = syncRefreshTrackerResult.shouldRefresh
        )
    }

    fun launchSyncCompletedRefreshIfNeeded(
        handledInputs: ProgressReviewScheduleHandledInputs
    ) {
        val currentStoreState = handledInputs.currentStoreState
        val didSyncCompleteWithScheduleChange = didSyncCompleteWithReviewScheduleChange(
            previousSuccessfulSyncAtMillis =
                handledInputs.previousStoreState?.syncStatus?.lastSuccessfulSyncAtMillis,
            currentSuccessfulSyncAtMillis = currentStoreState.syncStatus.lastSuccessfulSyncAtMillis,
            previousReviewScheduleFingerprint = handledInputs.previousStoreState?.reviewScheduleFingerprint,
            currentReviewScheduleFingerprint = currentStoreState.reviewScheduleFingerprint
        )
        if (didSyncCompleteWithScheduleChange.not() && handledInputs.shouldRefreshAfterSync.not()) {
            return
        }

        backgroundLauncher.launchAndLogFailure(
            event = "progress_review_schedule_background_refresh_failed",
            fields = listOf(
                "scopeKey" to serializeProgressReviewScheduleScopeKey(scopeKey = currentStoreState.scopeKey)
            )
        ) {
            refreshFromStoreState(
                storeState = currentStoreState,
                requestedSyncMode = ProgressRemoteRefreshSyncMode.SKIP_SYNC
            )
        }
    }

    suspend fun refreshIfInvalidated() {
        val storeState = currentStoreState() ?: return
        val snapshot = storeState.snapshot
        val publishedScopeKey = snapshotMutable.value?.scopeKey
        publishSnapshotIfChanged(snapshot = snapshot)
        if (supportsServerRefresh(cloudState = storeState.cloudState).not()) {
            return
        }

        val syncMode = refreshCoordinator.deferredGuestSignInSyncMode(
            scopeKey = serializeProgressReviewScheduleScopeKey(scopeKey = storeState.scopeKey)
        ) ?: createProgressInvalidationSyncMode(
            currentScopeKey = storeState.scopeKey,
            publishedScopeKey = publishedScopeKey,
            hasServerBase = snapshot.serverBase != null
        ) ?: return
        refreshFromStoreState(storeState = storeState, requestedSyncMode = syncMode)
    }

    suspend fun refreshManually() {
        val storeState = currentStoreState() ?: return
        publishSnapshotIfChanged(snapshot = storeState.snapshot)
        if (supportsServerRefresh(cloudState = storeState.cloudState).not()) {
            return
        }

        refreshFromStoreState(
            storeState = storeState,
            requestedSyncMode = ProgressRemoteRefreshSyncMode.SYNC_BEFORE_REMOTE_LOAD
        )
    }

    private suspend fun refreshFromStoreState(
        storeState: ProgressReviewScheduleStoreState,
        requestedSyncMode: ProgressRemoteRefreshSyncMode
    ) {
        if (supportsServerRefresh(cloudState = storeState.cloudState).not()) {
            return
        }

        val serializedScopeKey = serializeProgressReviewScheduleScopeKey(scopeKey = storeState.scopeKey)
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
            if (serializeProgressReviewScheduleScopeKey(scopeKey = latestStoreState.scopeKey) != serializedScopeKey) {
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
        refreshStoreState: ProgressReviewScheduleStoreState,
        syncMode: ProgressRemoteRefreshSyncMode,
        serializedScopeKey: String
    ): ProgressRemoteRefreshSyncMode? {
        var resolvedRefreshStoreState = refreshStoreState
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
                    event = "progress_review_schedule_sync_before_remote_load_failed",
                    scopeId = resolvedRefreshStoreState.scopeKey.scopeId,
                    source = "review_schedule_sync_before_remote_load",
                    fields = listOf(
                        "scopeKey" to serializeProgressReviewScheduleScopeKey(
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
        }

        val remoteSchedule = try {
            cloudAccountRepository.loadProgressReviewSchedule(
                timeZone = resolvedRefreshStoreState.scopeKey.timeZone
            )
        } catch (_: GuestSignInPendingException) {
            return ProgressRemoteRefreshSyncMode.SKIP_SYNC
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (
                shouldSuppressProgressReviewScheduleRemoteLoadWarning(
                    latestStoreState = currentStoreState(),
                    refreshStoreState = resolvedRefreshStoreState
                )
            ) {
                return null
            }
            logProgressRemoteLoadFailure(
                observability = observability,
                observationVersions = observationVersions,
                event = "progress_review_schedule_remote_load_failed",
                scopeId = resolvedRefreshStoreState.scopeKey.scopeId,
                source = "review_schedule_remote_load",
                fields = listOf(
                    "scopeKey" to serializeProgressReviewScheduleScopeKey(
                        scopeKey = resolvedRefreshStoreState.scopeKey
                    ),
                    "timeZone" to resolvedRefreshStoreState.scopeKey.timeZone
                ),
                error = error
            )
            return null
        }
        try {
            validateProgressReviewScheduleResponseTimeZone(
                schedule = remoteSchedule,
                scopeKey = resolvedRefreshStoreState.scopeKey
            )
            validateProgressReviewScheduleBuckets(
                buckets = remoteSchedule.buckets,
                totalCards = remoteSchedule.totalCards
            )
        } catch (error: IllegalArgumentException) {
            logProgressRefreshWarning(
                observability = observability,
                observationVersions = observationVersions,
                event = "progress_review_schedule_remote_response_invalid",
                scopeId = resolvedRefreshStoreState.scopeKey.scopeId,
                source = "review_schedule_remote_response",
                fields = listOf(
                    "scopeKey" to serializeProgressReviewScheduleScopeKey(
                        scopeKey = resolvedRefreshStoreState.scopeKey
                    ),
                    "timeZone" to resolvedRefreshStoreState.scopeKey.timeZone,
                    "responseTimeZone" to remoteSchedule.timeZone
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
            database.progressRemoteCacheDao().insertProgressReviewScheduleCache(
                entry = remoteSchedule.toCacheEntity(
                    scopeKey = latestStoreState.scopeKey,
                    updatedAtMillis = timeProvider.currentTimeMillis()
                )
            )
        }
        return null
    }

    private fun publishSnapshotIfChanged(
        snapshot: ProgressReviewScheduleSnapshot?
    ) {
        if (snapshotMutable.value == snapshot) {
            return
        }

        snapshotMutable.value = snapshot
    }

    private fun currentStoreState(): ProgressReviewScheduleStoreState? {
        val latestInputs = latestInputsMutable.value ?: return null
        return createProgressReviewScheduleStoreState(
            inputs = createStoreInputs(
                inputs = latestInputs,
                clockSnapshot = createProgressClockSnapshot(timeProvider = timeProvider)
            )
        )
    }

    private fun createStoreInputs(
        inputs: ProgressObservedInputs,
        clockSnapshot: ProgressClockSnapshot
    ): ProgressReviewScheduleStoreInputs {
        val workspaceIds: List<String> = inputs.workspaces.map(WorkspaceEntity::workspaceId)
        val scopeKey = createProgressReviewScheduleScopeKey(
            cloudSettings = inputs.cloudSettings,
            today = clockSnapshot.today,
            zoneId = clockSnapshot.zoneId,
            workspaceIds = workspaceIds
        )
        val hasPendingScheduleImpactingCardChanges = hasPendingProgressReviewScheduleCardChanges(
            pendingCardUpsertOutboxEntries = inputs.pendingCardUpsertOutboxEntries,
            workspaceIds = workspaceIds
        ) || inputs.practice.study.values.any { it.hasPendingReviewGrade }
        return ProgressReviewScheduleStoreInputs(
            scopeKey = scopeKey,
            cloudState = inputs.cloudSettings.cloudState,
            workspaceIds = workspaceIds,
            reviewScheduleCards = inputs.heavyInputs.reviewScheduleCards,
            serverBase = findProgressReviewScheduleServerBase(
                reviewScheduleCaches = inputs.reviewScheduleCaches,
                scopeKey = scopeKey
            ),
            hasPendingScheduleImpactingCardChanges = hasPendingScheduleImpactingCardChanges,
            pendingCardUpsertOutboxEntries = inputs.pendingCardUpsertOutboxEntries,
            isLocalReviewScheduleScopeHydrated = isProgressReviewScheduleLocalScopeHydrated(
                syncStates = inputs.syncStates,
                workspaceIds = workspaceIds
            ),
            reviewScheduleFingerprint = createReviewScheduleFingerprint(
                reviewScheduleCards = inputs.heavyInputs.reviewScheduleCards,
                pendingCardUpsertOutboxEntries = inputs.pendingCardUpsertOutboxEntries,
                workspaceIds = workspaceIds
            ),
            syncStatus = inputs.syncStatus,
            today = clockSnapshot.today,
            zoneId = clockSnapshot.zoneId
        )
    }
}
