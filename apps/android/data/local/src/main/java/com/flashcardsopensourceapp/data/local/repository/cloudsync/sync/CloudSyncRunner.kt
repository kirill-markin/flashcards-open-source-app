package com.flashcardsopensourceapp.data.local.repository.cloudsync.sync

import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.PendingLocalHotEntityKey
import com.flashcardsopensourceapp.data.local.cloud.sync.outboxBatchLimit
import com.flashcardsopensourceapp.data.local.cloud.wire.buildGuestDemoCleanupPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableDouble
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableInt
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.cloud.identity.syncWorkspaceForkRequiredErrorCode
import com.flashcardsopensourceapp.data.local.model.cards.buildCardMetadataJsonObject
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceStillPendingException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.sync.PersistedOutboxEntry
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.cloud.wire.buildLegacySyncDeckFilterDefinitionJsonObject
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isCloudIdentityConflictError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject

private const val syncPullPageLimit: Int = 200
private const val bootstrapPageLimit: Int = 200
private const val maxWorkspaceForkRecoveriesPerSync: Int = 10
internal const val androidClientPlatform: String = "android"

internal suspend fun runCloudSyncCore(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode
) {
    val blockedMessage = syncLocalStore.loadBlockedSyncMessage(
        workspaceId = workspaceId,
        installationId = cloudSettings.installationId
    )
    if (blockedMessage != null) {
        throw CloudSyncBlockedException(message = blockedMessage, cause = null)
    }
    syncLocalStore.recordSyncAttempt(workspaceId)
    try {
        val pendingMaintenance = syncLocalStore.loadPendingCardMaintenance(workspaceId = workspaceId)
        if (pendingMaintenance != null && pendingMaintenance.affectedCardsCount == null) {
            val isSettled = remoteService.reconcileCardMaintenance(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                previewFingerprint = pendingMaintenance.previewFingerprint
            )
            if (!isSettled) {
                throw CloudCardMaintenanceStillPendingException()
            }
        }

        var workspaceForkRecoveryState = WorkspaceForkRecoveryState(recoveredConflicts = emptySet())
        syncLoop@ while (true) {
            val bootstrapState = runBootstrapHydrationWithForkRecovery(
                cloudSettings = cloudSettings,
                workspaceId = workspaceId,
                syncSession = syncSession,
                appVersion = appVersion,
                remoteService = remoteService,
                syncLocalStore = syncLocalStore,
                initialRecoveryState = workspaceForkRecoveryState,
                workspaceForkRecoveryMode = workspaceForkRecoveryMode
            )
            var lastHotCursor = bootstrapState.lastHotCursor
            var lastReviewSequenceId = bootstrapState.lastReviewSequenceId
            var hasHydratedHotState = bootstrapState.hasHydratedHotState
            val hasHydratedReviewHistory = bootstrapState.hasHydratedReviewHistory
            workspaceForkRecoveryState = bootstrapState.workspaceForkRecoveryState

            val acknowledgedStatusOperations = mutableMapOf<String, MutableSet<String>>()
            val retainedStatusOperationIds = mutableSetOf<String>()
            var pushFailure: CloudRemoteException? = null
            while (true) {
                val batch = syncLocalStore.claimOutboxPushBatch(workspaceId, retainedStatusOperationIds)
                val outboxEntries = batch.entries
                if (outboxEntries.isEmpty()) break

                val pushResponse = try {
                    remoteService.push(
                        apiBaseUrl = syncSession.apiBaseUrl,
                        authorizationHeader = syncSession.authorizationHeader,
                        workspaceId = workspaceId,
                        body = buildPushRequest(
                            installationId = cloudSettings.installationId,
                            outboxEntries = outboxEntries,
                            appVersion = appVersion
                        )
                    )
                } catch (error: Exception) {
                    val refusal = (if (error is CancellationException) error.cause else error) as? CloudRemoteException
                    if (refusal?.statusCode == 401 && batch.firstGuestDemoCleanupOperationIds.isNotEmpty()) {
                        syncLocalStore.recordRefusedOutboxPush(
                            workspaceId = workspaceId,
                            operationIds = outboxEntries.map(PersistedOutboxEntry::operationId),
                            firstCleanupIds = batch.firstGuestDemoCleanupOperationIds,
                            errorMessage = refusal.message ?: "Cloud push was refused with HTTP 401."
                        )
                        if (error !is CancellationException) currentCoroutineContext().ensureActive()
                        throw error
                    }
                    if (error is CancellationException) throw error

                    val recoveredState = recoverWorkspaceForkConflictIfNeeded(
                        workspaceId = workspaceId,
                        syncLocalStore = syncLocalStore,
                        error = error,
                        stage = WorkspaceForkRecoveryStage.ORDINARY_PUSH,
                        recoveryState = workspaceForkRecoveryState,
                        workspaceForkRecoveryMode = workspaceForkRecoveryMode
                    )
                    if (recoveredState != null) {
                        workspaceForkRecoveryState = recoveredState
                        syncLocalStore.recordSyncAttempt(workspaceId = workspaceId)
                        continue@syncLoop
                    }
                    syncLocalStore.markOutboxEntriesFailed(
                        outboxEntries.map(PersistedOutboxEntry::operationId),
                        error.message ?: "Cloud push failed."
                    )
                    throw error
                }

                val submittedById = outboxEntries.associateBy(PersistedOutboxEntry::operationId)
                val acknowledgedIds = pushResponse.operations.mapNotNullTo(mutableSetOf()) { result ->
                    val submitted = submittedById[result.operationId]?.operation ?: return@mapNotNullTo null
                    submitted.operationId.takeIf {
                        result.operationId !in pushResponse.operationFailures &&
                            (result.entityType == null || result.entityType == submitted.entityType.toRemoteValue()) &&
                            (result.entityId == null || result.entityId == submitted.entityId)
                    }
                }
                val (acknowledged, unacknowledged) = outboxEntries.partition { entry -> entry.operationId in acknowledgedIds }
                val (acknowledgedStatuses, acknowledgedOther) = acknowledged.partition { entry ->
                    (entry.operation.payload as? SyncOperationPayload.Card)?.payload?.status != null
                }
                for (entry in acknowledgedStatuses) {
                    acknowledgedStatusOperations.getOrPut(entry.operation.entityId, ::mutableSetOf).add(entry.operationId)
                    retainedStatusOperationIds.add(entry.operationId)
                }
                syncLocalStore.deleteOutboxEntries(acknowledgedOther.map(PersistedOutboxEntry::operationId))
                if (unacknowledged.isNotEmpty()) {
                    val details = unacknowledged.joinToString(" ") { entry ->
                        val reason = pushResponse.operationFailures[entry.operationId] ?: "No matching acknowledgment."
                        "Operation '${entry.operationId}' failed. $reason"
                    }
                    val message = "Cloud push failed for workspace '$workspaceId'. It still has ${unacknowledged.size} " +
                        "pending local sync operation(s) from this batch. $details"
                    syncLocalStore.markOutboxEntriesFailed(unacknowledged.map(PersistedOutboxEntry::operationId), message)
                    pushFailure = CloudRemoteException(
                        message = message,
                        statusCode = 200,
                        responseBody = null,
                        errorCode = null,
                        requestId = null,
                        syncConflict = null,
                        androidObservationAlreadyCaptured = false
                    )
                    break
                }
                if (!bootstrapState.hasSkippedBootstrapHotRows &&
                    (retainedStatusOperationIds.isEmpty() || outboxEntries.size < outboxBatchLimit)
                ) {
                    break
                }
            }

            lastHotCursor = try {
                pullAndReconcileHotState(
                    cloudSettings = cloudSettings,
                    workspaceId = workspaceId,
                    syncSession = syncSession,
                    appVersion = appVersion,
                    remoteService = remoteService,
                    syncLocalStore = syncLocalStore,
                    startingCursor = lastHotCursor,
                    acknowledgedStatusOperations = acknowledgedStatusOperations,
                    preservePendingRows = pushFailure != null
                )
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                pushFailure?.let(error::addSuppressed)
                throw error
            }
            pushFailure?.let { throw it }
            if (bootstrapState.hasSkippedBootstrapHotRows) {
                hasHydratedHotState = true
            }

            lastReviewSequenceId = pullAndApplyReviewHistoryBatch(
                cloudSettings = cloudSettings,
                workspaceId = workspaceId,
                syncSession = syncSession,
                appVersion = appVersion,
                remoteService = remoteService,
                syncLocalStore = syncLocalStore,
                startingReviewSequenceId = lastReviewSequenceId
            )

            syncLocalStore.markSyncSuccess(
                workspaceId = workspaceId,
                lastSyncCursor = lastHotCursor.toString(),
                lastReviewSequenceId = lastReviewSequenceId,
                hasHydratedHotState = hasHydratedHotState,
                hasHydratedReviewHistory = hasHydratedReviewHistory
            )
            if (pendingMaintenance != null) {
                syncLocalStore.finishCardMaintenanceRefresh(workspaceId = workspaceId, attempt = pendingMaintenance)
            }
            break
        }
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        if (error is CloudSyncBlockedException || isCloudIdentityConflictError(error = error)) {
            val blockedError = syncBlockedExceptionFor(error = error)
            syncLocalStore.markSyncBlocked(
                workspaceId = workspaceId,
                installationId = cloudSettings.installationId,
                errorMessage = blockedSyncMessage(error = blockedError)
            )
            throw blockedError
        }
        throw error
    }
}

private suspend fun pullAndReconcileHotState(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    startingCursor: Long,
    acknowledgedStatusOperations: Map<String, Set<String>>,
    preservePendingRows: Boolean
): Long {
    val unreconciledStatuses = acknowledgedStatusOperations.toMutableMap()
    var lastHotCursor = startingCursor
    var hasMoreHotChanges = true
    var refreshedExpiredCursor = false
    while (hasMoreHotChanges) {
        val pullResponse = try {
            remoteService.pull(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                body = JSONObject()
                    .put("installationId", cloudSettings.installationId)
                    .put("platform", androidClientPlatform)
                    .put("appVersion", appVersion)
                    .put("afterHotChangeId", lastHotCursor)
                    .put("limit", syncPullPageLimit)
                    .put("includeMediaAssets", true)
            )
        } catch (error: CloudRemoteException) {
            if (error.errorCode != "SYNC_BOOTSTRAP_REQUIRED" || refreshedExpiredCursor) {
                throw error
            }
            lastHotCursor = refreshCanonicalHotStateFromBootstrap(
                cloudSettings = cloudSettings,
                workspaceId = workspaceId,
                syncSession = syncSession,
                appVersion = appVersion,
                remoteService = remoteService,
                syncLocalStore = syncLocalStore,
                unreconciledStatuses = unreconciledStatuses,
                refreshAllHotState = true
            )
            refreshedExpiredCursor = true
            continue
        }
        val observedStatusCards = syncLocalStore.applyPullChanges(
            workspaceId = workspaceId,
            changes = pullResponse.changes,
            acknowledgedStatusOperations = unreconciledStatuses,
            preservePendingRows = preservePendingRows
        )
        unreconciledStatuses.keys.removeAll(observedStatusCards)
        pullResponse.entitlement?.let { entitlement ->
            syncLocalStore.saveEntitlement(entitlement = entitlement)
        }
        lastHotCursor = pullResponse.nextHotChangeId
        hasMoreHotChanges = pullResponse.hasMore
    }

    if (unreconciledStatuses.isNotEmpty()) {
        refreshCanonicalHotStateFromBootstrap(
            cloudSettings = cloudSettings,
            workspaceId = workspaceId,
            syncSession = syncSession,
            appVersion = appVersion,
            remoteService = remoteService,
            syncLocalStore = syncLocalStore,
            unreconciledStatuses = unreconciledStatuses,
            refreshAllHotState = false
        )
    }

    return lastHotCursor
}

private suspend fun refreshCanonicalHotStateFromBootstrap(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    unreconciledStatuses: MutableMap<String, Set<String>>,
    refreshAllHotState: Boolean
): Long {
    var nextCursor: String? = null
    var page: RemoteBootstrapPullResponse
    do {
        val cursor = nextCursor
        page = remoteService.bootstrapPull(
            apiBaseUrl = syncSession.apiBaseUrl,
            authorizationHeader = syncSession.authorizationHeader,
            workspaceId = workspaceId,
            body = if (cursor == null) {
                buildInitialBootstrapPullRequest(cloudSettings.installationId, appVersion, bootstrapPageLimit)
            } else {
                buildPagedBootstrapPullRequest(cloudSettings.installationId, appVersion, cursor, bootstrapPageLimit)
            }
        )
        val observedStatusCards = syncLocalStore.applyStatusReconciliationBootstrapEntries(
            workspaceId = workspaceId,
            entries = page.entries,
            acknowledgedStatusOperations = unreconciledStatuses,
            refreshAllHotState = refreshAllHotState
        )
        unreconciledStatuses.keys.removeAll(observedStatusCards)
        nextCursor = if (page.hasMore) {
            checkNotNull(page.nextCursor) { "Cloud bootstrap for workspace '$workspaceId' returned no next cursor." }
                .also { next -> check(next != cursor) { "Cloud bootstrap for workspace '$workspaceId' repeated its cursor." } }
        } else {
            null
        }
    } while (nextCursor != null && (refreshAllHotState || unreconciledStatuses.isNotEmpty()))

    syncLocalStore.reconcileMissingStatusCards(
        workspaceId = workspaceId,
        acknowledgedStatusOperations = unreconciledStatuses
    )
    unreconciledStatuses.clear()
    return page.bootstrapHotChangeId
}

internal data class CloudSyncSession(
    val apiBaseUrl: String,
    val authorizationHeader: String
)

internal enum class CloudWorkspaceForkRecoveryMode {
    ENABLED,
    DISABLED
}

private data class BootstrapHydrationState(
    val lastHotCursor: Long,
    val lastReviewSequenceId: Long,
    val hasHydratedHotState: Boolean,
    val hasHydratedReviewHistory: Boolean,
    val hasSkippedBootstrapHotRows: Boolean,
    val workspaceForkRecoveryState: WorkspaceForkRecoveryState
)

private data class ReviewHistoryImportState(
    val lastReviewSequenceId: Long,
    val workspaceForkRecoveryState: WorkspaceForkRecoveryState
)

private data class WorkspaceForkRecoveryState(
    val recoveredConflicts: Set<WorkspaceForkRecoveryKey>
)

private data class WorkspaceForkRecoveryKey(
    val entityType: SyncEntityType,
    val entityId: String
)

private enum class WorkspaceForkRecoveryStage(
    val label: String
) {
    BOOTSTRAP_PUSH(label = "bootstrap push"),
    REVIEW_HISTORY_IMPORT(label = "review history import"),
    ORDINARY_PUSH(label = "push")
}

internal class CloudSyncBlockedException(
    message: String,
    cause: Throwable?
) : SyncBlockedException(message = message, cause = cause)

internal fun syncBlockedExceptionFor(error: Exception): SyncBlockedException {
    if (error is SyncBlockedException) {
        return error
    }
    return SyncBlockedException(
        message = error.message ?: "Cloud sync is blocked for this installation.",
        cause = error
    )
}

internal fun blockedSyncMessage(error: SyncBlockedException): String {
    return error.message ?: "Cloud sync is blocked for this installation."
}

private suspend fun runBootstrapHydrationWithForkRecovery(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    initialRecoveryState: WorkspaceForkRecoveryState,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode
): BootstrapHydrationState {
    var recoveryState = initialRecoveryState

    while (true) {
        val syncState = syncLocalStore.ensureSyncState(workspaceId)
        var lastHotCursor = syncState.lastSyncCursor?.toLongOrNull() ?: 0L
        var lastReviewSequenceId = syncState.lastReviewSequenceId
        var hasHydratedHotState = syncState.hasHydratedHotState
        var hasHydratedReviewHistory = syncState.hasHydratedReviewHistory
        var hasPendingReviewHistoryImport = syncState.pendingReviewHistoryImport
        var skippedBootstrapHotRows = false
        var bootstrapResponse: RemoteBootstrapPullResponse? = null

        if (hasHydratedHotState.not()) {
            bootstrapResponse = remoteService.bootstrapPull(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                body = buildInitialBootstrapPullRequest(
                    installationId = cloudSettings.installationId,
                    appVersion = appVersion,
                    limit = bootstrapPageLimit
                )
            )

            if (bootstrapResponse.remoteIsEmpty) {
                // Bootstrap entries never carry media assets, so queue the
                // media-assets uploads the local cards still reference first.
                syncLocalStore.prepareReferencedMediaAssetUploads(workspaceId = workspaceId)
                val bootstrapEntries = syncLocalStore.buildBootstrapEntries(workspaceId)
                if (bootstrapEntries.length() > 0) {
                    try {
                        syncLocalStore.markReviewHistoryImportPending(workspaceId = workspaceId)
                        hasPendingReviewHistoryImport = true
                        val bootstrapPushResponse = remoteService.bootstrapPush(
                            apiBaseUrl = syncSession.apiBaseUrl,
                            authorizationHeader = syncSession.authorizationHeader,
                            workspaceId = workspaceId,
                            body = JSONObject()
                                .put("mode", "push")
                                .put("installationId", cloudSettings.installationId)
                                .put("platform", androidClientPlatform)
                                .put("appVersion", appVersion)
                                .put("includeMediaAssets", true)
                                .put("entries", bootstrapEntries)
                        )
                        lastHotCursor = bootstrapPushResponse.bootstrapHotChangeId ?: lastHotCursor
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        val recoveredState = recoverWorkspaceForkConflictIfNeeded(
                            workspaceId = workspaceId,
                            syncLocalStore = syncLocalStore,
                            error = error,
                            stage = WorkspaceForkRecoveryStage.BOOTSTRAP_PUSH,
                            recoveryState = recoveryState,
                            workspaceForkRecoveryMode = workspaceForkRecoveryMode
                        )
                        if (recoveredState != null) {
                            recoveryState = recoveredState
                            syncLocalStore.recordSyncAttempt(workspaceId = workspaceId)
                            continue
                        }
                        throw error
                    }
                }
            } else {
                val preBootstrapHotCursor = lastHotCursor
                var latestBootstrapHotCursor = bootstrapResponse.bootstrapHotChangeId
                val appliedBootstrapHotEntityKeys: MutableSet<PendingLocalHotEntityKey> = mutableSetOf()
                val applyResult = syncLocalStore.applyBootstrapEntries(workspaceId, bootstrapResponse.entries)
                skippedBootstrapHotRows = skippedBootstrapHotRows || applyResult.skippedHotRows
                appliedBootstrapHotEntityKeys += applyResult.appliedHotEntityKeys
                var nextCursor = bootstrapResponse.nextCursor

                while (bootstrapResponse.hasMore && nextCursor != null) {
                    val nextPage = remoteService.bootstrapPull(
                        apiBaseUrl = syncSession.apiBaseUrl,
                        authorizationHeader = syncSession.authorizationHeader,
                        workspaceId = workspaceId,
                        body = buildPagedBootstrapPullRequest(
                            installationId = cloudSettings.installationId,
                            appVersion = appVersion,
                            cursor = nextCursor,
                            limit = bootstrapPageLimit
                        )
                    )
                    val nextApplyResult = syncLocalStore.applyBootstrapEntries(workspaceId, nextPage.entries)
                    skippedBootstrapHotRows = skippedBootstrapHotRows || nextApplyResult.skippedHotRows
                    appliedBootstrapHotEntityKeys += nextApplyResult.appliedHotEntityKeys
                    nextCursor = nextPage.nextCursor
                    latestBootstrapHotCursor = nextPage.bootstrapHotChangeId
                    if (nextPage.hasMore.not()) {
                        break
                    }
                }
                if (skippedBootstrapHotRows.not()) {
                    skippedBootstrapHotRows = syncLocalStore.hasPendingLocalHotRowsForAppliedBootstrapKeys(
                        workspaceId = workspaceId,
                        appliedHotEntityKeys = appliedBootstrapHotEntityKeys
                    )
                }
                lastHotCursor = if (skippedBootstrapHotRows) {
                    preBootstrapHotCursor
                } else {
                    latestBootstrapHotCursor
                }
            }

            hasHydratedHotState = skippedBootstrapHotRows.not()
        }

        if (hasHydratedReviewHistory.not()) {
            if (hasPendingReviewHistoryImport || bootstrapResponse?.remoteIsEmpty == true) {
                val importState = importReviewHistoryWithForkRecovery(
                    cloudSettings = cloudSettings,
                    workspaceId = workspaceId,
                    syncSession = syncSession,
                    appVersion = appVersion,
                    remoteService = remoteService,
                    syncLocalStore = syncLocalStore,
                    startingReviewSequenceId = lastReviewSequenceId,
                    initialRecoveryState = recoveryState,
                    workspaceForkRecoveryMode = workspaceForkRecoveryMode
                )
                lastReviewSequenceId = importState.lastReviewSequenceId
                recoveryState = importState.workspaceForkRecoveryState
                syncLocalStore.markReviewHistoryImportComplete(workspaceId = workspaceId)
            } else {
                lastReviewSequenceId = pullAndApplyReviewHistoryBatch(
                    cloudSettings = cloudSettings,
                    workspaceId = workspaceId,
                    syncSession = syncSession,
                    appVersion = appVersion,
                    remoteService = remoteService,
                    syncLocalStore = syncLocalStore,
                    startingReviewSequenceId = lastReviewSequenceId
                )
            }

            hasHydratedReviewHistory = true
        }

        return BootstrapHydrationState(
            lastHotCursor = lastHotCursor,
            lastReviewSequenceId = lastReviewSequenceId,
            hasHydratedHotState = hasHydratedHotState,
            hasHydratedReviewHistory = hasHydratedReviewHistory,
            hasSkippedBootstrapHotRows = skippedBootstrapHotRows,
            workspaceForkRecoveryState = recoveryState
        )
    }
}

private suspend fun importReviewHistoryWithForkRecovery(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    startingReviewSequenceId: Long,
    initialRecoveryState: WorkspaceForkRecoveryState,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode
): ReviewHistoryImportState {
    var lastReviewSequenceId = startingReviewSequenceId
    var recoveryState = initialRecoveryState

    while (true) {
        val reviewEvents = syncLocalStore.buildReviewHistoryImportEvents(workspaceId)
        if (reviewEvents.length() == 0) {
            return ReviewHistoryImportState(
                lastReviewSequenceId = lastReviewSequenceId,
                workspaceForkRecoveryState = recoveryState
            )
        }

        try {
            val importResponse = remoteService.importReviewHistory(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                body = JSONObject()
                    .put("installationId", cloudSettings.installationId)
                    .put("platform", androidClientPlatform)
                    .put("appVersion", appVersion)
                    .put("reviewEvents", reviewEvents)
            )
            lastReviewSequenceId = importResponse.nextReviewSequenceId ?: lastReviewSequenceId
            return ReviewHistoryImportState(
                lastReviewSequenceId = lastReviewSequenceId,
                workspaceForkRecoveryState = recoveryState
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            val recoveredState = recoverWorkspaceForkConflictIfNeeded(
                workspaceId = workspaceId,
                syncLocalStore = syncLocalStore,
                error = error,
                stage = WorkspaceForkRecoveryStage.REVIEW_HISTORY_IMPORT,
                recoveryState = recoveryState,
                workspaceForkRecoveryMode = workspaceForkRecoveryMode
            )
            if (recoveredState != null) {
                recoveryState = recoveredState
                syncLocalStore.recordSyncAttempt(workspaceId = workspaceId)
                continue
            }
            throw error
        }
    }
}

private suspend fun pullAndApplyReviewHistoryBatch(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    startingReviewSequenceId: Long
): Long {
    var lastReviewSequenceId = startingReviewSequenceId
    syncLocalStore.beginReviewHistoryChangeBatch()
    try {
        var hasMoreReviewHistory = true
        while (hasMoreReviewHistory) {
            val reviewHistoryPage = remoteService.pullReviewHistory(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                body = JSONObject()
                    .put("installationId", cloudSettings.installationId)
                    .put("platform", androidClientPlatform)
                    .put("appVersion", appVersion)
                    .put("afterReviewSequenceId", lastReviewSequenceId)
                    .put("limit", syncPullPageLimit)
            )
            syncLocalStore.applyReviewHistory(reviewHistoryPage.reviewEvents)
            lastReviewSequenceId = reviewHistoryPage.nextReviewSequenceId
            hasMoreReviewHistory = reviewHistoryPage.hasMore
        }
        syncLocalStore.flushReviewHistoryChangeBatch()
        return lastReviewSequenceId
    } catch (error: CancellationException) {
        syncLocalStore.discardReviewHistoryChangeBatch()
        throw error
    } catch (error: Exception) {
        syncLocalStore.discardReviewHistoryChangeBatch()
        throw error
    }
}

private suspend fun recoverWorkspaceForkConflictIfNeeded(
    workspaceId: String,
    syncLocalStore: SyncLocalStore,
    error: Exception,
    stage: WorkspaceForkRecoveryStage,
    recoveryState: WorkspaceForkRecoveryState,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode
): WorkspaceForkRecoveryState? {
    if (error !is CloudRemoteException || error.errorCode != syncWorkspaceForkRequiredErrorCode) {
        return null
    }
    if (workspaceForkRecoveryMode == CloudWorkspaceForkRecoveryMode.DISABLED) {
        throw CloudSyncBlockedException(
            message = buildWorkspaceForkBlockedMessage(
                workspaceId = workspaceId,
                stage = stage,
                reason = "automatic workspace identity fork recovery is disabled for this sync.",
                requestId = error.requestId
            ),
            cause = error
        )
    }
    val syncConflict = error.syncConflict
    if (syncConflict == null) {
        throw CloudSyncBlockedException(
            message = buildWorkspaceForkBlockedMessage(
                workspaceId = workspaceId,
                stage = stage,
                reason = "backend did not provide public sync conflict details for automatic local id recovery.",
                requestId = error.requestId
            ),
            cause = error
        )
    }
    if (syncConflict.recoverable != true) {
        throw CloudSyncBlockedException(
            message = buildWorkspaceForkBlockedMessage(
                workspaceId = workspaceId,
                stage = stage,
                reason = "backend did not mark sync conflict ${formatSyncConflictForMessage(syncConflict.entityType, syncConflict.entityId)} as recoverable.",
                requestId = error.requestId
            ),
            cause = error
        )
    }
    val entityType = syncConflict.entityType
    val entityId = syncConflict.entityId?.trim().orEmpty()
    if (entityType == null || entityId.isEmpty()) {
        throw CloudSyncBlockedException(
            message = buildWorkspaceForkBlockedMessage(
                workspaceId = workspaceId,
                stage = stage,
                reason = "backend public sync conflict details are missing entityType or entityId.",
                requestId = error.requestId
            ),
            cause = error
        )
    }
    val recoveryKey = WorkspaceForkRecoveryKey(entityType = entityType, entityId = entityId)
    if (recoveryState.recoveredConflicts.contains(recoveryKey)) {
        throw CloudSyncBlockedException(
            message = buildWorkspaceForkBlockedMessage(
                workspaceId = workspaceId,
                stage = stage,
                reason = "automatic local id recovery already repaired " +
                    "${formatSyncConflictForMessage(entityType, entityId)} in this sync attempt and the backend still reports the same conflict.",
                requestId = error.requestId
            ),
            cause = error
        )
    }
    if (recoveryState.recoveredConflicts.size >= maxWorkspaceForkRecoveriesPerSync) {
        throw CloudSyncBlockedException(
            message = buildWorkspaceForkBlockedMessage(
                workspaceId = workspaceId,
                stage = stage,
                reason = "automatic local id recovery reached the limit of $maxWorkspaceForkRecoveriesPerSync distinct conflicts in this sync attempt.",
                requestId = error.requestId
            ),
            cause = error
        )
    }

    try {
        syncLocalStore.reidentifyWorkspaceForkConflictEntity(
            workspaceId = workspaceId,
            entityType = entityType,
            entityId = entityId
        )
    } catch (recoveryError: Exception) {
        throw CloudSyncBlockedException(
            message = buildWorkspaceForkBlockedMessage(
                workspaceId = workspaceId,
                stage = stage,
                reason = "automatic local id recovery failed for ${formatSyncConflictForMessage(entityType, entityId)}: " +
                    (recoveryError.message ?: recoveryError::class.java.simpleName),
                requestId = error.requestId
            ),
            cause = recoveryError
        )
    }
    return WorkspaceForkRecoveryState(
        recoveredConflicts = recoveryState.recoveredConflicts + recoveryKey
    )
}

private fun buildInitialBootstrapPullRequest(
    installationId: String,
    appVersion: String,
    limit: Int
): JSONObject {
    return JSONObject()
        .put("mode", "pull")
        .put("installationId", installationId)
        .put("platform", androidClientPlatform)
        .put("appVersion", appVersion)
        .put("cursor", JSONObject.NULL)
        .put("limit", limit)
        .put("includeMediaAssets", true)
}

private fun buildPagedBootstrapPullRequest(
    installationId: String,
    appVersion: String,
    cursor: String,
    limit: Int
): JSONObject {
    return JSONObject()
        .put("mode", "pull")
        .put("installationId", installationId)
        .put("platform", androidClientPlatform)
        .put("appVersion", appVersion)
        .put("cursor", cursor)
        .put("limit", limit)
        .put("includeMediaAssets", true)
}

private fun buildWorkspaceForkBlockedMessage(
    workspaceId: String,
    stage: WorkspaceForkRecoveryStage,
    reason: String,
    requestId: String?
): String {
    val baseMessage = "Cloud sync ${stage.label} is blocked for workspace '$workspaceId': $reason"
    val normalizedRequestId = requestId?.trim().orEmpty()
    return if (normalizedRequestId.isEmpty()) {
        baseMessage
    } else {
        "$baseMessage Reference: $normalizedRequestId"
    }
}

private fun formatSyncConflictForMessage(entityType: SyncEntityType?, entityId: String?): String {
    val remoteEntityType = entityType?.toRemoteValue() ?: "unknown"
    val normalizedEntityId = entityId?.trim().orEmpty()
    return if (normalizedEntityId.isEmpty()) {
        "$remoteEntityType entity"
    } else {
        "$remoteEntityType '$normalizedEntityId'"
    }
}

private fun buildPushRequest(
    installationId: String,
    outboxEntries: List<PersistedOutboxEntry>,
    appVersion: String
): JSONObject {
    return JSONObject()
        .put("installationId", installationId)
        .put("platform", androidClientPlatform)
        .put("appVersion", appVersion)
        .put(
            "operations",
            JSONArray().apply {
                outboxEntries.forEach { entry ->
                    put(
                        JSONObject()
                            .put("operationId", entry.operation.operationId)
                            .put("entityType", entry.operation.entityType.toRemoteValue())
                            .put("entityId", entry.operation.entityId)
                            .put("action", entry.operation.action.toRemoteValue())
                            .put("clientUpdatedAt", entry.operation.clientUpdatedAt)
                            .apply { if (entry.operation.statusOnly) put("statusOnly", true) }
                            .put("payload", buildOperationPayload(entry.operation.payload))
                    )
                }
            }
        )
}

private fun buildOperationPayload(payload: SyncOperationPayload): JSONObject {
    return when (payload) {
        is SyncOperationPayload.Card -> JSONObject()
            .put("cardId", payload.payload.cardId)
            .put("status", payload.payload.status?.wireValue)
            .put("frontText", payload.payload.frontText)
            .put("backText", payload.payload.backText)
            .put("cardType", payload.payload.cardType)
            .put("metadata", buildCardMetadataJsonObject(metadata = payload.payload.metadata))
            .put("tags", JSONArray(payload.payload.tags))
            // TODO: Remove legacy effortLevel once the backend wire contract drops it.
            .put("effortLevel", payload.payload.effortLevel)
            .putNullableString("dueAt", payload.payload.dueAt)
            .put("createdAt", payload.payload.createdAt)
            .put("reps", payload.payload.reps)
            .put("lapses", payload.payload.lapses)
            .put("fsrsCardState", payload.payload.fsrsCardState)
            .putNullableInt("fsrsStepIndex", payload.payload.fsrsStepIndex)
            .putNullableDouble("fsrsStability", payload.payload.fsrsStability)
            .putNullableDouble("fsrsDifficulty", payload.payload.fsrsDifficulty)
            .putNullableString("fsrsLastReviewedAt", payload.payload.fsrsLastReviewedAt)
            .putNullableInt("fsrsScheduledDays", payload.payload.fsrsScheduledDays)
            .putNullableString("deletedAt", payload.payload.deletedAt)

        is SyncOperationPayload.GuestDemoCleanup -> buildGuestDemoCleanupPayloadJson(payload)

        is SyncOperationPayload.Deck -> JSONObject()
            .put("deckId", payload.payload.deckId)
            .put("name", payload.payload.name)
            .put("filterDefinition", buildDeckFilterDefinitionJson(payload.payload.filterDefinition))
            .put("createdAt", payload.payload.createdAt)
            .putNullableString("deletedAt", payload.payload.deletedAt)

        is SyncOperationPayload.WorkspaceSchedulerSettings -> JSONObject()
            .put("algorithm", payload.payload.algorithm)
            .put("desiredRetention", payload.payload.desiredRetention)
            .put("learningStepsMinutes", JSONArray(payload.payload.learningStepsMinutes))
            .put("relearningStepsMinutes", JSONArray(payload.payload.relearningStepsMinutes))
            .put("maximumIntervalDays", payload.payload.maximumIntervalDays)
            .put("enableFuzz", payload.payload.enableFuzz)

        is SyncOperationPayload.MediaAsset -> JSONObject()
            .put("mediaAssetId", payload.payload.mediaAssetId)
            .put("workspaceId", payload.payload.workspaceId)
            .put("mimeType", payload.payload.mimeType)
            .put("sizeBytes", payload.payload.sizeBytes)
            .put("sha256", payload.payload.sha256)
            .putNullableString("sourceUrl", payload.payload.sourceUrl)
            .put("createdAt", payload.payload.createdAt)
            .putNullableString("deletedAt", payload.payload.deletedAt)

        is SyncOperationPayload.ReviewEvent -> JSONObject()
            .put("reviewEventId", payload.payload.reviewEventId)
            .put("cardId", payload.payload.cardId)
            .put("clientEventId", payload.payload.clientEventId)
            .put("rating", payload.payload.rating)
            .put("reviewedAtClient", payload.payload.reviewedAtClient)
            .putNullableString("reviewedTimeZone", payload.payload.reviewedTimeZone)
    }
}

private fun buildDeckFilterDefinitionJson(filterDefinition: com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition): JSONObject {
    return buildLegacySyncDeckFilterDefinitionJsonObject(filterDefinition = filterDefinition)
}
