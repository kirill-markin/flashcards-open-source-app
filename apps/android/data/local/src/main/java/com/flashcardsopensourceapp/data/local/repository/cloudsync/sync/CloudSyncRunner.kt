package com.flashcardsopensourceapp.data.local.repository.cloudsync.sync

import android.util.Log

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.sync.DeferralReceipt
import com.flashcardsopensourceapp.data.local.cloud.sync.OutboxPushScope
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewSyncScope
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.initializeBoundGuestCardAdditionGuide
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.PendingLocalHotEntityKey
import com.flashcardsopensourceapp.data.local.cloud.sync.outboxBatchLimit
import com.flashcardsopensourceapp.data.local.cloud.wire.buildGuestDemoCleanupPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableDouble
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableInt
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.cloud.wire.toPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushAcknowledgement
import com.flashcardsopensourceapp.data.local.cloud.sync.PracticeHistoryCursor
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncHistoryPageStore
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.cloud.identity.syncWorkspaceForkRequiredErrorCode
import com.flashcardsopensourceapp.data.local.model.cards.buildCardMetadataJsonObject
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceStillPendingException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.CloudAuthenticatedAccountIdentity
import com.flashcardsopensourceapp.data.local.model.sync.PersonalSyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.PersistedOutboxEntry
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.model.sync.preservingLocalAccountIdentity
import com.flashcardsopensourceapp.data.local.cloud.wire.buildLegacySyncDeckFilterDefinitionJsonObject
import com.flashcardsopensourceapp.data.local.repository.GuestCardChangesPendingException
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.isCloudIdentityConflictError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import org.json.JSONArray
import org.json.JSONObject

private const val syncPullPageLimit: Int = 200
private const val bootstrapPageLimit: Int = 200
private const val maxWorkspaceForkRecoveriesPerSync: Int = 10
internal const val androidClientPlatform: String = "android"

internal enum class PracticeHistorySync { PULL, DEFER }

internal suspend fun runCloudSyncCore(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode
) = runCloudSyncCore(
    cloudSettings, workspaceId, syncSession, appVersion, remoteService, preferencesStore, syncLocalStore,
    workspaceForkRecoveryMode, historyPageStore = null, practiceHistorySync = PracticeHistorySync.DEFER
)

internal suspend fun runCloudSyncCore(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode,
    historyPageStore: SyncHistoryPageStore?,
    practiceHistorySync: PracticeHistorySync
) {
    val blockedMessage = syncLocalStore.loadBlockedSyncMessage(
        workspaceId = workspaceId,
        installationId = cloudSettings.installationId
    )
    if (blockedMessage != null) {
        throw CloudSyncBlockedException(message = blockedMessage, cause = null)
    }
    syncLocalStore.recordSyncAttempt(workspaceId)
    val reviewScope = syncSession.reviewScope(workspaceId, cloudSettings.installationId)
    try {
        syncLocalStore.prepareReviewSync(reviewScope)
        val guestGuideAccount = if (syncSession.authorizationHeader.startsWith("Guest ")) {
            preferencesStore.firstCardAdditionAccount(syncSession.apiBaseUrl, syncSession.userId)
        } else null
        val guideInitializationError = guestGuideAccount?.let { account ->
            try {
                initializeBoundGuestCardAdditionGuide(
                    preferencesStore, remoteService, account, syncSession.authorizationHeader.removePrefix("Guest ")
                )
                null
            } catch (error: CloudRemoteException) {
                if (error.errorCode != "GUEST_CARD_ADDITION_ONBOARDING_CLOCK_SKEW" &&
                    error.errorCode != "GUEST_CARD_ADDITION_ONBOARDING_BUSY"
                ) throw error
                Log.w("FirstCardAdditionGuide", "event=guest_guide_activation_deferred", error)
                error
            }
        }
        val deferredGuideOwners = if (guideInitializationError != null) {
            preferencesStore.pendingCardAdditionOwners(guestGuideAccount)
        } else emptySet()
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
            val needsHotBootstrap = !syncLocalStore.ensureSyncState(workspaceId).hasHydratedHotState
            val hasColdCardReplay = needsHotBootstrap && syncLocalStore.hasDispatchedCardReplay(workspaceId)
            val bootstrapState = runBootstrapHydrationWithForkRecovery(
                cloudSettings = cloudSettings,
                workspaceId = workspaceId,
                syncSession = syncSession,
                appVersion = appVersion,
                remoteService = remoteService,
                syncLocalStore = syncLocalStore,
                initialRecoveryState = workspaceForkRecoveryState,
                workspaceForkRecoveryMode = workspaceForkRecoveryMode,
                deferredGuideOwners = deferredGuideOwners,
                historyPageStore = historyPageStore
            )
            var lastHotCursor = bootstrapState.lastHotCursor
            var lastReviewSequenceId = bootstrapState.lastReviewSequenceId
            var hasHydratedHotState = bootstrapState.hasHydratedHotState
            workspaceForkRecoveryState = bootstrapState.workspaceForkRecoveryState
            val replayDiscoveredDuringBootstrap =
                needsHotBootstrap && !hasColdCardReplay && syncLocalStore.hasDispatchedCardReplay(workspaceId)
            val needsPrivateUpload = !needsHotBootstrap && !syncLocalStore.hasDeferralSnapshot(reviewScope) &&
                syncLocalStore.hasPendingReviewActions(reviewScope)
            if (needsPrivateUpload) {
                refreshReviewDeferrals(reviewScope, syncSession, appVersion, remoteService, syncLocalStore)
            }
            val personalPushScope = reviewScope.takeIf { syncLocalStore.hasDeferralSnapshot(it) }

            val pushResult = try {
                pushOutboxBatches(
                    cloudSettings, workspaceId, syncSession, appVersion, remoteService, preferencesStore, syncLocalStore,
                    if (bootstrapState.hasSkippedBootstrapHotRows || hasColdCardReplay || replayDiscoveredDuringBootstrap) {
                        OutboxPushMode.BOOTSTRAP_CATCH_UP
                    } else {
                        OutboxPushMode.REGULAR
                    },
                    deferredGuideOwners, bootstrapState, workspaceForkRecoveryMode, personalPushScope
                )
            } catch (error: CancellationException) {
                throw error
            } catch (error: CloudRemoteException) {
                val recoveredState = recoverWorkspaceForkConflictIfNeeded(
                    workspaceId, syncLocalStore, error, WorkspaceForkRecoveryStage.ORDINARY_PUSH,
                    workspaceForkRecoveryState, workspaceForkRecoveryMode
                ) ?: throw error
                workspaceForkRecoveryState = recoveredState
                syncLocalStore.recordSyncAttempt(workspaceId)
                continue@syncLoop
            }
            val pushFailure = pushResult.failure

            if (pushFailure != null && deferredGuideOwners.isEmpty() && syncLocalStore.hasPendingBootstrapCardReplay(workspaceId)) {
                throw pushFailure
            }
            if (personalPushScope != null && pushResult.reviewUploadFailure == null &&
                !syncLocalStore.hasDeferralSnapshot(reviewScope)
            ) {
                refreshReviewDeferrals(reviewScope, syncSession, appVersion, remoteService, syncLocalStore)
            }
            lastHotCursor = try {
                pullAndReconcileHotState(
                    cloudSettings = cloudSettings,
                    workspaceId = workspaceId,
                    reviewScope = reviewScope,
                    syncSession = syncSession,
                    appVersion = appVersion,
                    remoteService = remoteService,
                    syncLocalStore = syncLocalStore,
                    startingCursor = lastHotCursor,
                    probeDeferrals = !needsHotBootstrap && !needsPrivateUpload && personalPushScope == null,
                    acknowledgedStatusOperations = pushResult.acknowledgedStatuses,
                    preservePendingRows = pushFailure != null || pushResult.stoppedAtReplayBoundary || pushResult.hasDeferredGuideWrites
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
                startingReviewSequenceId = lastReviewSequenceId,
                historyPageStore = historyPageStore,
                startingPracticeCursor = when (practiceHistorySync) {
                    PracticeHistorySync.PULL -> historyPageStore?.beginPracticeHistory()
                    PracticeHistorySync.DEFER -> null
                }
            )

            val pendingGuestChanges = guideInitializationError?.takeIf { pushResult.hasDeferredGuideWrites }?.let { error ->
                val message = if (error.errorCode == "GUEST_CARD_ADDITION_ONBOARDING_CLOCK_SKEW") {
                    "Some card changes are still pending. Check your device clock, then sync again."
                } else {
                    "Some card changes are still pending while guest setup finishes. Sync again shortly."
                }
                GuestCardChangesPendingException(message, error)
            }
            // Pull skipped changes to held cards again once their local writes can be pushed.
            val committedHotCursor = if (pendingGuestChanges == null) lastHotCursor else bootstrapState.lastHotCursor
            val unsupportedServer = pushResult.reviewUploadFailure != null || !syncLocalStore.hasDeferralSnapshot(reviewScope)
            if (unsupportedServer) Log.w("ReviewSync", "event=unsupported_review_sync workspaceId=$workspaceId")
            syncLocalStore.reportReviewSyncWarning(reviewScope, unsupportedServer)
            syncLocalStore.recordSyncResult(
                workspaceId = workspaceId,
                lastSyncCursor = committedHotCursor.toString(),
                lastReviewSequenceId = lastReviewSequenceId,
                hasHydratedHotState = hasHydratedHotState,
                hasHydratedReviewHistory = pushResult.hasHydratedReviewHistory,
                errorMessage = pendingGuestChanges?.message
            )
            if (pendingMaintenance != null) {
                syncLocalStore.finishCardMaintenanceRefresh(workspaceId = workspaceId, attempt = pendingMaintenance)
            }
            scheduleFirstCardAdditionRefresh(preferencesStore, remoteService, syncSession)
            pendingGuestChanges?.let { throw it }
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

private enum class OutboxPushMode { REGULAR, BOOTSTRAP_CATCH_UP, SOURCE_REPLAY }

private data class OutboxPushResult(
    val acknowledgedStatuses: Map<String, Set<String>>,
    val failure: CloudRemoteException?,
    val reviewUploadFailure: String?,
    val stoppedAtReplayBoundary: Boolean,
    val hasDeferredGuideWrites: Boolean,
    val hasHydratedReviewHistory: Boolean
)

internal suspend fun drainSourceCardReplay(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore
) {
    if (syncLocalStore.hasReviewWorkspaceWritesToDrain(workspaceId)) {
        runCloudSyncCore(
            cloudSettings, workspaceId, syncSession, appVersion, remoteService, preferencesStore, syncLocalStore,
            CloudWorkspaceForkRecoveryMode.DISABLED
        )
        check(syncLocalStore.countOutboxEntries(workspaceId) == 0) {
            "Finish syncing local changes before switching workspaces."
        }
    }
    if (!syncLocalStore.hasDispatchedCardReplay(workspaceId)) return
    val syncState = syncLocalStore.ensureSyncState(workspaceId)
    val bootstrapState = if (!syncState.hasHydratedHotState || syncState.pendingReviewHistoryImport) {
        runBootstrapHydrationWithForkRecovery(
            cloudSettings, workspaceId, syncSession, appVersion, remoteService, syncLocalStore,
            WorkspaceForkRecoveryState(recoveredConflicts = emptySet()), CloudWorkspaceForkRecoveryMode.DISABLED,
            deferredGuideOwners = emptySet(), historyPageStore = null
        )
    } else null
    val result = pushOutboxBatches(
        cloudSettings, workspaceId, syncSession, appVersion, remoteService, preferencesStore, syncLocalStore,
        OutboxPushMode.SOURCE_REPLAY, deferredGuideOwners = emptySet(), bootstrapState = bootstrapState,
        workspaceForkRecoveryMode = CloudWorkspaceForkRecoveryMode.DISABLED, reviewScope = null
    )
    result.failure?.let { throw it }
    check(result.hasHydratedReviewHistory && !syncLocalStore.hasDispatchedCardReplay(workspaceId)) {
        "Cloud sync could not finish pending card and review replay in workspace '$workspaceId'."
    }
}

private suspend fun pushOutboxBatches(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    mode: OutboxPushMode,
    deferredGuideOwners: Set<String>,
    bootstrapState: BootstrapHydrationState?,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode,
    reviewScope: ReviewSyncScope?
): OutboxPushResult {
    val guideAccount = preferencesStore.firstCardAdditionAccountForSync(syncSession.apiBaseUrl, syncSession.userId)
        ?.takeIf { it.installationId == cloudSettings.installationId && it.cloudState == cloudSettings.cloudState }
    var scope = when {
        mode == OutboxPushMode.SOURCE_REPLAY -> OutboxPushScope.DISPATCHED_CARD_REPLAY
        deferredGuideOwners.isEmpty() && syncLocalStore.hasPendingBootstrapCardReplay(workspaceId) -> OutboxPushScope.CARD_REPLAY
        else -> OutboxPushScope.REGULAR
    }
    val acknowledgedStatusOperations = mutableMapOf<String, MutableSet<String>>()
    val retainedStatusOperationIds = mutableSetOf<String>()
    var pushFailure: CloudRemoteException? = null
    var reviewUploadFailure: String? = null
    var uploadScope = reviewScope
    var hasDeferredGuideWrites = false
    var pendingHistoryImport = bootstrapState?.pendingHistoryImport
    val confirmedCardIds = bootstrapState?.takeIf { it.pendingHistoryImport != null }
        ?.confirmedCardIds.orEmpty().toMutableSet()
    while (true) {
        val batch = syncLocalStore.claimOutboxPushBatch(
            workspaceId, retainedStatusOperationIds, scope, guideAccount, deferredGuideOwners, uploadScope
        )
        hasDeferredGuideWrites = hasDeferredGuideWrites || batch.hasDeferredGuideWrites
        val outboxEntries = batch.entries
        if (outboxEntries.isEmpty()) break

        val cardAdditionIds = outboxEntries.filter { entry ->
            guideAccount != null && preferencesStore.ownsPendingCardAddition(entry.cardAdditionOwner)
        }.mapTo(mutableSetOf(), PersistedOutboxEntry::operationId)
        val pushResponse = try {
            remoteService.push(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                body = buildPushRequest(
                    installationId = cloudSettings.installationId,
                    outboxEntries = outboxEntries,
                    cardAdditionIds = cardAdditionIds,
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

            if (refusal?.errorCode == syncWorkspaceForkRequiredErrorCode) {
                throw refusal
            }
            if (refusal?.statusCode == 400 && refusal.errorCode == "SYNC_INVALID_INPUT" && uploadScope != null) {
                val personal = outboxEntries.filter { it.operation.entityType is PersonalSyncEntityType }
                if (personal.isNotEmpty()) {
                    // A host can roll back between hydration and upload. Replay the shared rows separately.
                    reviewUploadFailure = "Review Later and Practice sync is unavailable. Pending actions stay on this device. " +
                        refusal.message.orEmpty()
                    syncLocalStore.markOutboxEntriesFailed(personal.map(PersistedOutboxEntry::operationId), reviewUploadFailure)
                    syncLocalStore.invalidateDeferralSnapshot(uploadScope)
                    uploadScope = null
                    continue
                }
            }
            syncLocalStore.markOutboxEntriesFailed(
                outboxEntries.map(PersistedOutboxEntry::operationId),
                error.message ?: "Cloud push failed."
            )
            throw error
        }

        val submittedById = outboxEntries.associateBy(PersistedOutboxEntry::operationId)
        val superseded = pushResponse.supersededDeferrals.filter { (operationId, cardId) ->
            val operation = submittedById[operationId]?.operation
            operation?.entityType == PersonalSyncEntityType.REVIEW_DEFERRAL && operation.entityId == cardId
        }
        val refusedPractice = pushResponse.rejectedPracticeAnswers.filter { (operationId, attemptId) ->
            val operation = submittedById[operationId]?.operation
            operation?.entityType == PersonalSyncEntityType.PRACTICE_ANSWER && operation.entityId == attemptId &&
                operationId in pushResponse.operationFailures
        }.mapValues { (operationId, attemptId) ->
            val reason = pushResponse.operationFailures.getValue(operationId)
            Log.w("ReviewSync", "event=practice_rejected operationId=$operationId attemptId=$attemptId reason=$reason")
            "$attemptId — $reason"
        }
        val rejected = superseded.keys.intersect(pushResponse.operationFailures.keys)
        val acknowledgements = pushResponse.operations.filter { result ->
            val submitted = submittedById[result.operationId]?.operation ?: return@filter false
            result.operationId !in pushResponse.operationFailures &&
                (submitted.entityType !is PersonalSyncEntityType || (result.entityType != null && result.entityId != null)) &&
                (result.entityType == null || result.entityType == submitted.entityType.toRemoteValue()) &&
                (result.entityId == null || result.entityId == submitted.entityId)
        }.associateBy { it.operationId }
        val deferralReceipts = outboxEntries.mapNotNull { entry ->
            val operationId = entry.operationId
            if (entry.operation.entityType != PersonalSyncEntityType.REVIEW_DEFERRAL ||
                (operationId !in acknowledgements && operationId !in rejected)
            ) return@mapNotNull null
            val cardId = entry.operation.entityId
            val reason = pushResponse.operationFailures[operationId]
            if (reason != null) {
                Log.w("ReviewSync", "event=deferral_rejected operationId=$operationId cardId=$cardId reason=$reason")
            }
            DeferralReceipt(operationId, cardId, acknowledgements[operationId]?.status, reason)
        }
        val (acknowledged, unacknowledged) = outboxEntries.filterNot {
            it.operationId in rejected || it.operationId in refusedPractice
        }.partition { entry -> entry.operationId in acknowledgements }
        val (acknowledgedStatuses, acknowledgedOther) = acknowledged.partition { entry ->
            (entry.operation.payload as? SyncOperationPayload.Card)?.payload?.status != null
        }
        for (entry in acknowledgedStatuses) {
            acknowledgedStatusOperations.getOrPut(entry.operation.entityId, ::mutableSetOf).add(entry.operationId)
            retainedStatusOperationIds.add(entry.operationId)
        }
        val historyImport = pendingHistoryImport
        if (historyImport != null && unacknowledged.isEmpty()) {
            val confirmedParents = acknowledged.mapNotNull { entry ->
                val operation = entry.operation
                val card = operation.payload as? SyncOperationPayload.Card
                operation.entityId.takeIf {
                    card != null && !operation.statusOnly && it in historyImport.deferredCardIds
                }
            }
            if (confirmedCardIds.addAll(confirmedParents)) {
                // Keep the replay prefix retryable if the import fails after the server accepts the cards.
                val imported = importReviewHistoryWithForkRecovery(
                    cloudSettings, workspaceId, syncSession, appVersion, remoteService, syncLocalStore,
                    historyImport.lastReviewSequenceId, historyImport.workspaceForkRecoveryState, workspaceForkRecoveryMode,
                    deferredGuideOwners, confirmedCardIds, historyImport.deferredCardIds
                )
                pendingHistoryImport = imported.takeIf { it.deferredCardIds.isNotEmpty() }
            }
        }
        syncLocalStore.acknowledgeOutboxPush(
            workspaceId = workspaceId,
            operationIds = acknowledgedOther.map(PersistedOutboxEntry::operationId),
            acknowledgedAdditions = acknowledged.filter { it.operationId in cardAdditionIds },
            acknowledgedStatusOperationIds = acknowledgedStatuses.map(PersistedOutboxEntry::operationId),
            retainReplayBoundary = unacknowledged.isNotEmpty(),
            guideAccount = guideAccount,
            reviewScope = uploadScope,
            deferralReceipts = deferralReceipts,
            refusedPractice = refusedPractice,
            refreshDeferrals = acknowledgements.values.any { result ->
                // Replay can name a different winner or a hot change removed by an account union.
                result.entityType == PersonalSyncEntityType.REVIEW_DEFERRAL.wireValue &&
                    (result.status == RemotePushAcknowledgement.DUPLICATE || result.resultingHotChangeId == null ||
                        result.resultingHotChangeId <= (bootstrapState?.lastHotCursor ?: 0L))
            }
        )
        if (uploadScope != null && refusedPractice.isNotEmpty()) {
            syncLocalStore.reportReviewSyncWarning(uploadScope, unsupportedServer = false)
        }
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
        if (mode == OutboxPushMode.SOURCE_REPLAY) {
            if (syncLocalStore.hasDispatchedCardReplay(workspaceId)) continue
            break
        }
        if (deferredGuideOwners.isEmpty() && syncLocalStore.hasPendingBootstrapCardReplay(workspaceId)) {
            scope = OutboxPushScope.CARD_REPLAY
            continue
        }
        if (mode == OutboxPushMode.BOOTSTRAP_CATCH_UP ||
            (uploadScope != null && deferredGuideOwners.isEmpty() && syncLocalStore.hasPendingReviewActions(uploadScope))
        ) {
            scope = OutboxPushScope.REGULAR
            continue
        }
        if (scope == OutboxPushScope.CARD_REPLAY ||
            outboxEntries.size < outboxBatchLimit ||
            (retainedStatusOperationIds.isEmpty() && deferredGuideOwners.isEmpty())
        ) break
    }
    return OutboxPushResult(
        acknowledgedStatusOperations,
        pushFailure,
        reviewUploadFailure,
        stoppedAtReplayBoundary = scope == OutboxPushScope.CARD_REPLAY,
        hasDeferredGuideWrites = hasDeferredGuideWrites,
        hasHydratedReviewHistory = pendingHistoryImport == null
    )
}

private suspend fun pullAndReconcileHotState(
    cloudSettings: CloudSettings,
    workspaceId: String,
    reviewScope: ReviewSyncScope,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    startingCursor: Long,
    probeDeferrals: Boolean,
    acknowledgedStatusOperations: Map<String, Set<String>>,
    preservePendingRows: Boolean
): Long {
    val unreconciledStatuses = acknowledgedStatusOperations.toMutableMap()
    var lastHotCursor = startingCursor
    var hasMoreHotChanges = true
    var refreshedExpiredCursor = false
    var needsDeferralProbe = probeDeferrals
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
                    .put("includeReviewDeferrals", true)
            )
        } catch (error: CloudRemoteException) {
            if (error.errorCode != "SYNC_BOOTSTRAP_REQUIRED" || refreshedExpiredCursor) {
                throw error
            }
            lastHotCursor = refreshCanonicalHotStateFromBootstrap(
                cloudSettings = cloudSettings,
                workspaceId = workspaceId,
                reviewScope = reviewScope,
                syncSession = syncSession,
                appVersion = appVersion,
                remoteService = remoteService,
                syncLocalStore = syncLocalStore,
                unreconciledStatuses = unreconciledStatuses,
                refreshAllHotState = true
            )
            refreshedExpiredCursor = true
            needsDeferralProbe = false
            continue
        }
        if (needsDeferralProbe && pullResponse.reviewDeferralsIncluded) {
            needsDeferralProbe = false
            refreshReviewDeferrals(reviewScope, syncSession, appVersion, remoteService, syncLocalStore)
            // Read again at the original cursor to include changes committed while the snapshot was paging.
            continue
        }
        check(!pullResponse.hasMore || pullResponse.nextHotChangeId > lastHotCursor) {
            "Cloud pull returned an invalid cursor for workspace '$workspaceId' after $lastHotCursor."
        }
        val nextCursor = maxOf(lastHotCursor, pullResponse.nextHotChangeId)
        val observedStatusCards = syncLocalStore.applyPullChanges(
            scope = reviewScope,
            changes = pullResponse.changes,
            acknowledgedStatusOperations = unreconciledStatuses,
            preservePendingRows = preservePendingRows,
            nextHotChangeId = nextCursor.takeUnless { preservePendingRows },
            reviewDeferralsIncluded = pullResponse.reviewDeferralsIncluded
        )
        unreconciledStatuses.keys.removeAll(observedStatusCards)
        pullResponse.entitlement?.let { entitlement ->
            syncLocalStore.saveEntitlement(entitlement = entitlement)
        }
        lastHotCursor = nextCursor
        hasMoreHotChanges = pullResponse.hasMore
    }

    if (unreconciledStatuses.isNotEmpty()) {
        refreshCanonicalHotStateFromBootstrap(
            cloudSettings = cloudSettings,
            workspaceId = workspaceId,
            reviewScope = reviewScope,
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

private fun RemoteBootstrapPullResponse.nextPageCursor(previous: String?, workspaceId: String): String? {
    if (!hasMore) return null
    check(!nextCursor.isNullOrBlank() && nextCursor != previous) {
        "Cloud bootstrap for workspace '$workspaceId' did not return a new cursor."
    }
    return nextCursor
}

private suspend fun refreshReviewDeferrals(
    scope: ReviewSyncScope,
    session: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore
) {
    // Older clients may already have advanced past every personal change in the main feed.
    var cursor: String? = null
    var highWater: Long? = null
    do {
        val request = buildInitialBootstrapPullRequest(scope.installationId, appVersion, bootstrapPageLimit)
            .putNullableString("cursor", cursor)
            .put("reviewDeferralsOnly", true)
        val page = remoteService.bootstrapPull(scope.apiBaseUrl, session.authorizationHeader, scope.workspaceId, request)
        if (!page.reviewDeferralsIncluded) return
        check(page.entries.all { it.entityType == PersonalSyncEntityType.REVIEW_DEFERRAL } &&
            (highWater == null || page.bootstrapHotChangeId == highWater)
        ) { "Cloud returned an inconsistent review deferral snapshot for workspace '${scope.workspaceId}'." }
        highWater = page.bootstrapHotChangeId
        cursor = page.nextPageCursor(cursor, scope.workspaceId)
        syncLocalStore.applyBootstrapPage(scope, page.entries, highWater.takeIf { cursor == null })
    } while (cursor != null)
}

private suspend fun refreshCanonicalHotStateFromBootstrap(
    cloudSettings: CloudSettings,
    workspaceId: String,
    reviewScope: ReviewSyncScope,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    syncLocalStore: SyncLocalStore,
    unreconciledStatuses: MutableMap<String, Set<String>>,
    refreshAllHotState: Boolean
): Long {
    var nextCursor: String? = null
    var page: RemoteBootstrapPullResponse
    var highWater: Long? = null
    var includesDeferrals = true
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
        includesDeferrals = includesDeferrals && page.reviewDeferralsIncluded
        check(!includesDeferrals || highWater == null || highWater == page.bootstrapHotChangeId) {
            "Cloud bootstrap changed its snapshot for workspace '$workspaceId'."
        }
        highWater = page.bootstrapHotChangeId
        nextCursor = page.nextPageCursor(cursor, workspaceId)
        val observedStatusCards = syncLocalStore.applyStatusReconciliationBootstrapEntries(
            scope = reviewScope,
            entries = page.entries,
            acknowledgedStatusOperations = unreconciledStatuses,
            refreshAllHotState = refreshAllHotState,
            snapshotHotChangeId = highWater.takeIf { refreshAllHotState && nextCursor == null && includesDeferrals }
        )
        unreconciledStatuses.keys.removeAll(observedStatusCards)
    } while (nextCursor != null && (refreshAllHotState || unreconciledStatuses.isNotEmpty()))

    if (refreshAllHotState && !includesDeferrals) syncLocalStore.invalidateDeferralSnapshot(reviewScope)
    syncLocalStore.reconcileMissingStatusCards(
        workspaceId = workspaceId,
        acknowledgedStatusOperations = unreconciledStatuses
    )
    unreconciledStatuses.clear()
    return page.bootstrapHotChangeId
}

internal data class CloudSyncSession(
    val apiBaseUrl: String,
    val authorizationHeader: String,
    val userId: String,
    val authenticatedIdentity: CloudAuthenticatedAccountIdentity?
) {
    constructor(apiBaseUrl: String, authorizationHeader: String, userId: String) :
        this(apiBaseUrl, authorizationHeader, userId, null)

    constructor(apiBaseUrl: String, authorizationHeader: String, accountSnapshot: CloudAccountSnapshot) :
        this(apiBaseUrl, authorizationHeader, accountSnapshot.userId, accountSnapshot.authenticatedIdentity)
}

private fun CloudSyncSession.reviewScope(workspaceId: String, installationId: String): ReviewSyncScope =
    ReviewSyncScope(
        workspaceId, installationId, apiBaseUrl, userId,
        if (authorizationHeader.startsWith("Guest ")) CloudAccountState.GUEST else CloudAccountState.LINKED,
        authenticatedIdentity
    )

internal fun scheduleFirstCardAdditionRefresh(
    preferencesStore: CloudPreferencesStore,
    remoteService: CloudRemoteGateway,
    session: CloudSyncSession
) {
    val account = preferencesStore.firstCardAdditionAccount(session.apiBaseUrl, session.userId) ?: return
    val settings = preferencesStore.currentCloudSettings()
    preferencesStore.scheduleFirstCardAdditionRefresh(account) {
        remoteService.fetchCloudAccount(
            apiBaseUrl = session.apiBaseUrl,
            authorizationHeader = session.authorizationHeader
        ).preservingLocalAccountIdentity(settings)
    }
}

internal enum class CloudWorkspaceForkRecoveryMode {
    ENABLED,
    DISABLED
}

private data class BootstrapHydrationState(
    val lastHotCursor: Long,
    val lastReviewSequenceId: Long,
    val hasHydratedHotState: Boolean,
    val pendingHistoryImport: ReviewHistoryImportState?,
    val confirmedCardIds: Set<String>,
    val hasSkippedBootstrapHotRows: Boolean,
    val workspaceForkRecoveryState: WorkspaceForkRecoveryState
)

private data class ReviewHistoryImportState(
    val lastReviewSequenceId: Long,
    val deferredCardIds: Set<String>,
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
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode,
    deferredGuideOwners: Set<String>,
    historyPageStore: SyncHistoryPageStore?
): BootstrapHydrationState {
    var recoveryState = initialRecoveryState

    while (true) {
        val syncState = syncLocalStore.ensureSyncState(workspaceId)
        var lastHotCursor = syncState.lastSyncCursor?.toLongOrNull() ?: 0L
        var lastReviewSequenceId = syncState.lastReviewSequenceId
        var hasHydratedHotState = syncState.hasHydratedHotState
        var pendingHistoryImport: ReviewHistoryImportState? = null
        val confirmedCardIds = mutableSetOf<String>()
        var hasPendingReviewHistoryImport = syncState.pendingReviewHistoryImport
        var skippedBootstrapHotRows = false
        var bootstrapResponse: RemoteBootstrapPullResponse? = null

        if (hasHydratedHotState.not()) {
            val reviewScope = syncSession.reviewScope(workspaceId, cloudSettings.installationId)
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
                if (bootstrapResponse.reviewDeferralsIncluded && bootstrapResponse.hasMore) {
                    refreshReviewDeferrals(reviewScope, syncSession, appVersion, remoteService, syncLocalStore)
                } else if (bootstrapResponse.reviewDeferralsIncluded) {
                    syncLocalStore.applyBootstrapPage(
                        reviewScope,
                        bootstrapResponse.entries.filter { it.entityType == PersonalSyncEntityType.REVIEW_DEFERRAL },
                        bootstrapResponse.bootstrapHotChangeId
                    )
                }
                // Bootstrap entries never carry media assets, so queue the
                // media-assets uploads the local cards still reference first.
                syncLocalStore.prepareReferencedMediaAssetUploads(workspaceId = workspaceId)
                val bootstrapBatch = syncLocalStore.buildBootstrapPushBatch(workspaceId, deferredGuideOwners)
                val bootstrapEntries = bootstrapBatch.entries
                if (bootstrapEntries.length() > 0) {
                    try {
                        syncLocalStore.markReviewHistoryImportPending(workspaceId = workspaceId)
                        hasPendingReviewHistoryImport = true
                        syncLocalStore.recordDispatchedBootstrapCreates(workspaceId, bootstrapBatch.createOperationIds)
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
                        for (index in 0 until bootstrapEntries.length()) {
                            val entry = bootstrapEntries.getJSONObject(index)
                            if (entry.getString("entityType") == "card") confirmedCardIds.add(entry.getString("entityId"))
                        }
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
                var includesDeferrals = bootstrapResponse.reviewDeferralsIncluded
                val appliedBootstrapHotEntityKeys: MutableSet<PendingLocalHotEntityKey> = mutableSetOf()
                if (hasPendingReviewHistoryImport) {
                    bootstrapResponse.entries.filter { it.entityType == SyncEntityType.CARD }
                        .mapTo(confirmedCardIds) { it.entityId }
                }
                var nextCursor = bootstrapResponse.nextPageCursor(null, workspaceId)
                val applyResult = syncLocalStore.applyBootstrapPage(
                    reviewScope, bootstrapResponse.entries, latestBootstrapHotCursor.takeIf { includesDeferrals && nextCursor == null }
                )
                skippedBootstrapHotRows = skippedBootstrapHotRows || applyResult.skippedHotRows
                appliedBootstrapHotEntityKeys += applyResult.appliedHotEntityKeys

                while (nextCursor != null) {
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
                    if (hasPendingReviewHistoryImport) {
                        nextPage.entries.filter { it.entityType == SyncEntityType.CARD }
                            .mapTo(confirmedCardIds) { it.entityId }
                    }
                    includesDeferrals = includesDeferrals && nextPage.reviewDeferralsIncluded
                    check(!includesDeferrals || nextPage.bootstrapHotChangeId == latestBootstrapHotCursor) {
                        "Cloud bootstrap changed its snapshot for workspace '$workspaceId'."
                    }
                    latestBootstrapHotCursor = nextPage.bootstrapHotChangeId
                    nextCursor = nextPage.nextPageCursor(nextCursor, workspaceId)
                    val nextApplyResult = syncLocalStore.applyBootstrapPage(
                        reviewScope, nextPage.entries, latestBootstrapHotCursor.takeIf { includesDeferrals && nextCursor == null }
                    )
                    skippedBootstrapHotRows = skippedBootstrapHotRows || nextApplyResult.skippedHotRows
                    appliedBootstrapHotEntityKeys += nextApplyResult.appliedHotEntityKeys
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

        if (!syncState.hasHydratedReviewHistory || hasPendingReviewHistoryImport) {
            if (hasPendingReviewHistoryImport || bootstrapResponse?.remoteIsEmpty == true) {
                if (!hasPendingReviewHistoryImport) syncLocalStore.markReviewHistoryImportPending(workspaceId)
                val importState = importReviewHistoryWithForkRecovery(
                    cloudSettings = cloudSettings,
                    workspaceId = workspaceId,
                    syncSession = syncSession,
                    appVersion = appVersion,
                    remoteService = remoteService,
                    syncLocalStore = syncLocalStore,
                    startingReviewSequenceId = lastReviewSequenceId,
                    initialRecoveryState = recoveryState,
                    workspaceForkRecoveryMode = workspaceForkRecoveryMode,
                    deferredGuideOwners = deferredGuideOwners,
                    confirmedCardIds = confirmedCardIds,
                    retryCardIds = null
                )
                pendingHistoryImport = importState.takeIf { it.deferredCardIds.isNotEmpty() }
                lastReviewSequenceId = importState.lastReviewSequenceId
                recoveryState = importState.workspaceForkRecoveryState
            } else if (historyPageStore == null) {
                // Regular sync drains both histories after hot pull. Source replay can end at bootstrap.
                lastReviewSequenceId = pullAndApplyReviewHistoryBatch(
                    cloudSettings = cloudSettings,
                    workspaceId = workspaceId,
                    syncSession = syncSession,
                    appVersion = appVersion,
                    remoteService = remoteService,
                    syncLocalStore = syncLocalStore,
                    startingReviewSequenceId = lastReviewSequenceId,
                    historyPageStore = null,
                    startingPracticeCursor = null
                )
            }
        }

        return BootstrapHydrationState(
            lastHotCursor = lastHotCursor,
            lastReviewSequenceId = lastReviewSequenceId,
            hasHydratedHotState = hasHydratedHotState,
            pendingHistoryImport = pendingHistoryImport,
            confirmedCardIds = confirmedCardIds,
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
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode,
    deferredGuideOwners: Set<String>,
    confirmedCardIds: Set<String>,
    retryCardIds: Set<String>?
): ReviewHistoryImportState {
    var lastReviewSequenceId = startingReviewSequenceId
    var recoveryState = initialRecoveryState

    while (true) {
        val batch = syncLocalStore.buildReviewHistoryImportBatch(workspaceId, confirmedCardIds, deferredGuideOwners, retryCardIds)
        try {
            if (batch.events.length() > 0) {
                val importResponse = remoteService.importReviewHistory(
                    apiBaseUrl = syncSession.apiBaseUrl,
                    authorizationHeader = syncSession.authorizationHeader,
                    workspaceId = workspaceId,
                    body = JSONObject()
                        .put("installationId", cloudSettings.installationId)
                        .put("platform", androidClientPlatform)
                        .put("appVersion", appVersion)
                        .put("reviewEvents", batch.events)
                )
                lastReviewSequenceId = importResponse.nextReviewSequenceId ?: lastReviewSequenceId
            }
            if (batch.deferredCardIds.isEmpty()) syncLocalStore.markReviewHistoryImportComplete(workspaceId)
            return ReviewHistoryImportState(lastReviewSequenceId, batch.deferredCardIds, recoveryState)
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
    startingReviewSequenceId: Long,
    historyPageStore: SyncHistoryPageStore?,
    startingPracticeCursor: PracticeHistoryCursor?
): Long = withContext(Dispatchers.IO) {
    var lastReviewSequenceId = startingReviewSequenceId
    var pullReviews = true
    var practiceCursor = startingPracticeCursor
    do {
        historyPageStore?.requireCurrentOwner()
        val request = JSONObject()
            .put("installationId", cloudSettings.installationId)
            .put("platform", androidClientPlatform)
            .put("appVersion", appVersion)
            .put("afterReviewSequenceId", lastReviewSequenceId)
            .put("limit", syncPullPageLimit)
        practiceCursor?.afterPracticeSequenceId?.let { request.put("afterPracticeSequenceId", it) }
        val response = remoteService.pullReviewHistory(
            apiBaseUrl = syncSession.apiBaseUrl,
            authorizationHeader = syncSession.authorizationHeader,
            workspaceId = workspaceId,
            body = request
        )
        currentCoroutineContext().ensureActive()
        // Later ordinary events can refer to cards that will arrive on the next hot pull.
        val page = if (pullReviews) response else response.copy(
            reviewEvents = emptyList(), nextReviewSequenceId = lastReviewSequenceId, hasMore = false
        )
        if (practiceCursor != null && page.practiceHistory == null) {
            Log.w("CloudSync", "event=practice_history_unsupported workspaceId=$workspaceId")
        }
        syncLocalStore.beginReviewHistoryChangeBatch()
        try {
            if (historyPageStore != null) {
                historyPageStore.applyPage(syncLocalStore, practiceCursor, page)
            } else {
                syncLocalStore.applyReviewHistory(page.reviewEvents)
            }
        } catch (error: Exception) {
            syncLocalStore.discardReviewHistoryChangeBatch()
            throw error
        }
        syncLocalStore.flushReviewHistoryChangeBatch()
        lastReviewSequenceId = page.nextReviewSequenceId
        pullReviews = page.hasMore
        val pullPractice = practiceCursor?.afterPracticeSequenceId != null && page.practiceHistory?.practiceHasMore == true
        if (pullReviews || pullPractice) yield()
        practiceCursor = if (pullPractice) checkNotNull(historyPageStore).loadCheckpoint() else null
    } while (pullReviews || practiceCursor != null)
    lastReviewSequenceId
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
        .put("includeReviewDeferrals", true)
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
        .put("includeReviewDeferrals", true)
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
    cardAdditionIds: Set<String>,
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
                            .put("payload", buildOperationPayload(entry.operation.payload, entry.operationId in cardAdditionIds))
                    )
                }
            }
        )
}

private fun buildOperationPayload(payload: SyncOperationPayload, isUserAddition: Boolean): JSONObject {
    return when (payload) {
        is SyncOperationPayload.Card -> JSONObject()
            .put("cardId", payload.payload.cardId)
            .put("status", payload.payload.status?.wireValue)
            .put("frontText", payload.payload.frontText)
            .put("backText", payload.payload.backText)
            .put("cardType", payload.payload.cardType)
            .put("metadata", buildCardMetadataJsonObject(
                metadata = if (isUserAddition) payload.payload.metadata else payload.payload.metadata.copy(creationKind = null)
            ))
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
        is SyncOperationPayload.ReviewDeferral -> payload.toPayloadJson()
        is SyncOperationPayload.PracticeAnswer -> payload.toPayloadJson()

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
