package com.flashcardsopensourceapp.data.local.repository.cloudsync.sync

import android.util.Log

import com.flashcardsopensourceapp.data.local.cloud.BootstrapUpload
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.sync.DeferralReceipt
import com.flashcardsopensourceapp.data.local.cloud.sync.bootstrapOperationId
import com.flashcardsopensourceapp.data.local.cloud.sync.OutboxPushScope
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewSyncScope
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.initializeBoundGuestCardAdditionGuide
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.PendingLocalHotEntityKey
import com.flashcardsopensourceapp.data.local.cloud.sync.outboxBatchLimit
import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.cloud.wire.buildGuestDemoCleanupPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableDouble
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableInt
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.cloud.wire.toPayloadJson
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushAcknowledgement
import com.flashcardsopensourceapp.data.local.cloud.sync.PracticeHistoryCursor
import com.flashcardsopensourceapp.data.local.cloud.sync.StudyCardReceipt
import com.flashcardsopensourceapp.data.local.cloud.sync.studyRejection
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncHistoryPageStore
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.cloud.identity.syncWorkspaceForkRequiredErrorCode
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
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
import com.flashcardsopensourceapp.data.local.cloud.wire.parseStudyPage
import com.flashcardsopensourceapp.data.local.model.review.studyJson
import kotlinx.serialization.encodeToString
import org.json.JSONArray
import org.json.JSONObject

private const val syncPullPageLimit: Int = 200
private const val bootstrapPageLimit: Int = 200
private const val maxWorkspaceForkRecoveriesPerSync: Int = 10
internal const val androidClientPlatform: String = "android"

internal enum class PracticeHistorySync { PULL, DEFER }

internal data class CloudSyncResult(val studyRejected: Boolean)

internal suspend fun runCloudSyncCore(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode
) {
    runCloudSyncCore(
        cloudSettings, workspaceId, syncSession, appVersion, remoteService, preferencesStore, syncLocalStore,
        workspaceForkRecoveryMode, historyPageStore = null, practiceHistorySync = PracticeHistorySync.DEFER
    )
}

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
): CloudSyncResult {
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
                caller = BootstrapCaller.FULL_SYNC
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
            val pullResult = try {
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
            lastHotCursor = pullResult.cursor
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
            val unsupportedServer = pullResult.studyUnavailable || pushResult.reviewUploadFailure != null ||
                !syncLocalStore.hasDeferralSnapshot(reviewScope)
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
            return CloudSyncResult(studyRejected = pullResult.studyRejected)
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

internal suspend fun refreshWorkspaceForkSource(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore
) {
    syncLocalStore.loadBlockedSyncMessage(workspaceId, cloudSettings.installationId)?.let {
        throw CloudSyncBlockedException(it, null)
    }
    val scope = syncSession.reviewScope(workspaceId, cloudSettings.installationId)
    val replayed = drainSourceCardReplay(
        cloudSettings, workspaceId, syncSession, appVersion, remoteService, preferencesStore, syncLocalStore
    )
    syncLocalStore.requireBootstrapComplete(workspaceId)
    syncLocalStore.prepareReviewSync(scope)
    val state = syncLocalStore.ensureSyncState(workspaceId)
    val acknowledged = syncLocalStore.retainedCardReceipts(workspaceId).toMutableMap()
    for ((card, ids) in replayed) acknowledged[card] = acknowledged[card].orEmpty() + ids
    suspend fun refresh(cursor: Long, operations: Map<String, Set<String>>): Long {
        val result = pullAndReconcileHotState(
            cloudSettings, workspaceId, scope, syncSession, appVersion, remoteService, syncLocalStore,
            startingCursor = cursor, probeDeferrals = false, acknowledgedStatusOperations = operations,
            preservePendingRows = true
        )
        check(result.studyComplete && !syncLocalStore.hasPendingStudy(workspaceId)) {
            "Cannot copy '$workspaceId' until the server confirms its study history and pending changes."
        }
        return result.cursor
    }
    val cursor = refresh(if (state.hasHydratedHotState) state.lastSyncCursor?.toLongOrNull() ?: 0L else 0L, acknowledged)
    pullAndApplyReviewHistoryBatch(
        cloudSettings, workspaceId, syncSession, appVersion, remoteService, syncLocalStore,
        // Older imports stored a server watermark that could cover reviews never applied here.
        startingReviewSequenceId = 0L, historyPageStore = null, startingPracticeCursor = null
    )
    val snapshots = syncLocalStore.pendingFullCardSnapshots(workspaceId)
    if (snapshots.isNotEmpty()) {
        val conflict = findBootstrapEntry(cloudSettings, workspaceId, syncSession, appVersion, remoteService, null) {
            it.entityType == SyncEntityType.CARD && it.entityId in snapshots
        }
        check(conflict == null) {
            "Sync the pending full snapshot of card '${conflict?.entityId}' in '$workspaceId' before copying it."
        }
    }
    // History and cancellations are separate streams. Cover the last history page and refuse a moving snapshot.
    check(refresh(cursor, emptyMap()) == cursor && syncLocalStore.retainedCardReceipts(workspaceId).isEmpty()) {
        "Source workspace '$workspaceId' changed while copying review history. Sync it and try again."
    }
}

internal suspend fun drainSourceCardReplay(
    cloudSettings: CloudSettings,
    workspaceId: String,
    syncSession: CloudSyncSession,
    appVersion: String,
    remoteService: CloudRemoteGateway,
    preferencesStore: CloudPreferencesStore,
    syncLocalStore: SyncLocalStore
): Map<String, Set<String>> {
    if (syncLocalStore.hasReviewWorkspaceWritesToDrain(workspaceId)) {
        runCloudSyncCore(
            cloudSettings, workspaceId, syncSession, appVersion, remoteService, preferencesStore, syncLocalStore,
            CloudWorkspaceForkRecoveryMode.DISABLED
        )
        check(syncLocalStore.countOutboxEntries(workspaceId) == 0) {
            "Finish syncing local changes before switching workspaces."
        }
    }
    if (!syncLocalStore.hasDispatchedCardReplay(workspaceId)) return emptyMap()
    val syncState = syncLocalStore.ensureSyncState(workspaceId)
    val bootstrapState = if (!syncState.hasHydratedHotState || syncState.pendingReviewHistoryImport) {
        runBootstrapHydrationWithForkRecovery(
            cloudSettings, workspaceId, syncSession, appVersion, remoteService, syncLocalStore,
            WorkspaceForkRecoveryState(recoveredConflicts = emptySet()), CloudWorkspaceForkRecoveryMode.DISABLED,
            deferredGuideOwners = emptySet(), caller = BootstrapCaller.SOURCE_REPLAY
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
    return result.acknowledgedStatuses
}

private fun bootstrapWriteKey(type: SyncEntityType, entityId: String, operationId: String): String =
    JSONArray(listOf(type.name, entityId, operationId)).toString()

private fun PersistedOutboxEntry.bootstrapWriteKeyOrNull(): String? {
    val type = operation.entityType
    if (type !is SyncEntityType || (type != SyncEntityType.CARD && type != SyncEntityType.DECK) ||
        operation.statusOnly || operation.payload is SyncOperationPayload.GuestDemoCleanup
    ) return null
    return bootstrapWriteKey(type, operation.entityId, operationId)
}

private fun PersistedOutboxEntry.invalidatesStudy(): Boolean {
    val card = operation.payload as? SyncOperationPayload.Card ?: return false
    return (card.contentOnly || operation.statusOnly) &&
        (card.payload.status == CardStatus.SUSPENDED || card.payload.deletedAt != null)
}

private fun studyReceiptOrderError(
    entries: List<PersistedOutboxEntry>, pending: Map<String, String?>, accepted: Set<String>
): String? {
    val pendingByCard = mutableMapOf<String, String>()
    var pendingStudy: String? = null
    for (entry in entries) {
        val id = entry.operationId
        val payload = entry.operation.payload
        val card = when (payload) {
            is SyncOperationPayload.Study -> payload.entry.payload.cardId
            is SyncOperationPayload.Card -> {
                if (payload.payload.status == null && !entry.invalidatesStudy()) continue
                entry.operation.entityId
            }
            else -> continue
        }
        if (id in pending) {
            pendingByCard[card] = id
            if (payload is SyncOperationPayload.Study) pendingStudy = id
        } else if (id in accepted) {
            // Status overlays are per card, but every study tap shares the workspace stack.
            val earlier = pendingByCard[card] ?: if (payload is SyncOperationPayload.Study) pendingStudy else null
            if (earlier != null) {
                val reason = pending[earlier] ?: "No matching acknowledgment."
                return "Operation '$earlier' is still pending before '$id' on card '$card'. $reason Retry sync."
            }
        }
    }
    return null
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
        val pendingScope = pendingHistoryImport?.let { syncSession.reviewScope(workspaceId, cloudSettings.installationId) }
        val dispatchNonce: String?
        val pushResponse = try {
            val request = buildPushRequest(
                installationId = cloudSettings.installationId,
                outboxEntries = outboxEntries,
                cardAdditionIds = cardAdditionIds,
                appVersion = appVersion
            )
            dispatchNonce = if (pendingScope != null &&
                outboxEntries.any { it.operation.entityType != SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS }
            ) {
                syncLocalStore.recordBootstrapOutboxDispatch(
                    pendingScope, outboxEntries.mapNotNullTo(mutableSetOf(), PersistedOutboxEntry::bootstrapWriteKeyOrNull)
                )
            } else null
            remoteService.push(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                body = request
            )
        } catch (error: Exception) {
            val refusal = (if (error is CancellationException) error.cause else error) as? CloudRemoteException
            val invalidInput = refusal?.statusCode == 400 && refusal.errorCode == "SYNC_INVALID_INPUT"
            val releaseCleanup = batch.firstGuestDemoCleanupOperationIds.isNotEmpty() &&
                (refusal?.statusCode == 401 || invalidInput)
            if (!releaseCleanup) {
                if (error is CancellationException) throw error
                if (refusal?.errorCode == syncWorkspaceForkRequiredErrorCode) throw refusal
            }

            // A host can roll back between hydration and upload. Retry only the shared rows.
            val personal = if (invalidInput && uploadScope != null && error !is CancellationException) {
                outboxEntries.filter { it.operation.entityType is PersonalSyncEntityType }
            } else emptyList()
            val failedIds = personal.ifEmpty { outboxEntries }.map(PersistedOutboxEntry::operationId)
            val failureMessage = if (personal.isNotEmpty()) {
                "Study sync is unavailable. Pending actions stay on this device. " + refusal?.message.orEmpty()
            } else refusal?.message ?: error.message ?: "Cloud push failed."

            if (releaseCleanup) {
                syncLocalStore.recordRefusedOutboxPush(
                    workspaceId = workspaceId,
                    operationIds = failedIds,
                    firstCleanupIds = batch.firstGuestDemoCleanupOperationIds,
                    errorMessage = failureMessage
                )
                if (error is CancellationException) throw error
                currentCoroutineContext().ensureActive()
            } else {
                syncLocalStore.markOutboxEntriesFailed(failedIds, failureMessage)
            }
            if (personal.isNotEmpty() && uploadScope != null) {
                reviewUploadFailure = failureMessage
                syncLocalStore.invalidateDeferralSnapshot(uploadScope)
                uploadScope = null
                continue
            }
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
        val refusals = pushResponse.rejections.filter { (id, result) ->
            val operation = submittedById[id]?.operation ?: return@filter false
            operation.entityType.toRemoteValue() == result.entityType && operation.entityId == result.entityId
        }
        val rejectedStudy = refusals.filterKeys { submittedById.getValue(it).operation.payload is SyncOperationPayload.Study }
            .mapValues { it.value.error }
        val rejected = superseded.keys.intersect(pushResponse.operationFailures.keys)
        val acknowledgements = pushResponse.operations.filter { result ->
            val submitted = submittedById[result.operationId]?.operation ?: return@filter false
            val study = submitted.payload as? SyncOperationPayload.Study
            result.operationId !in pushResponse.operationFailures &&
                (study == null || result.status != RemotePushAcknowledgement.IGNORED) &&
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
            it.operationId in rejected || it.operationId in refusedPractice || it.operationId in rejectedStudy
        }.partition { entry -> entry.operationId in acknowledgements }
        val (studyReceipts, otherReceipts) = acknowledged.partition { it.operation.payload is SyncOperationPayload.Study }
        val inactivity = outboxEntries.filter(PersistedOutboxEntry::invalidatesStudy)
        val orderError = if (unacknowledged.isNotEmpty()) {
            studyReceiptOrderError(
                entries = outboxEntries,
                // Refused card writes still overlay canonical status until they leave the outbox.
                pending = unacknowledged.associate { it.operationId to pushResponse.operationFailures[it.operationId] },
                accepted = acknowledgements.filterValues { it.status != RemotePushAcknowledgement.IGNORED }.keys
            )
        } else null
        val acceptedIds = studyReceipts.map(PersistedOutboxEntry::operationId)
        val cardReceipts = inactivity.mapNotNull { entry ->
            val id = entry.operationId
            val status = acknowledgements[id]?.status
            if (status == null && id !in refusals) return@mapNotNull null
            id to StudyCardReceipt(entry.operation.entityId, status)
        }.toMap()
        // Rejections have no server receipt. Roll back their dependents before any history request,
        // even when ordered writes must retry together. Ignored card receipts are final too.
        val deferAccepted = pendingHistoryImport != null || orderError != null
        val immediateCards = if (deferAccepted) cardReceipts.filterValues {
            it.acknowledgement == null || it.acknowledgement == RemotePushAcknowledgement.IGNORED
        } else emptyMap()
        if (deferAccepted && (rejectedStudy.isNotEmpty() || immediateCards.isNotEmpty())) {
            syncLocalStore.acknowledgeStudyPush(
                scope = syncSession.reviewScope(workspaceId, cloudSettings.installationId),
                cardReceipts = immediateCards,
                acceptedIds = emptyList(),
                retainedAcceptedIds = acceptedIds,
                failures = rejectedStudy,
                refresh = false
            )
        }
        if (orderError != null) error(orderError)
        if (dispatchNonce != null) {
            val parents = otherReceipts.filter { it.bootstrapWriteKeyOrNull() != null }
            if (parents.isNotEmpty()) {
                // Duplicate and ignored receipts can refer to a different winner. Verify the snapshot on retry.
                check(parents.any { entry ->
                    val receipt = acknowledgements.getValue(entry.operationId)
                    receipt.status == RemotePushAcknowledgement.APPLIED && (receipt.resultingHotChangeId ?: 0L) > 0L &&
                        receipt.entityType == entry.operation.entityType.toRemoteValue() && receipt.entityId == entry.operation.entityId
                }) { "Cannot confirm the first upload to '$workspaceId'. Retry sync to verify the remote workspace." }
                syncLocalStore.acknowledgeBootstrap(requireNotNull(pendingScope), dispatchNonce)
                if (pendingHistoryImport?.ownershipCardId != null) {
                    syncLocalStore.markReviewHistoryImportComplete(pendingScope)
                    pendingHistoryImport = null
                }
            }
        }
        val historyImport = pendingHistoryImport
        if (historyImport != null && historyImport.deferredHistoryCardIds.isNotEmpty() && unacknowledged.isEmpty()) {
            val confirmedParents = acknowledged.mapNotNull { entry ->
                val operation = entry.operation
                val card = operation.payload as? SyncOperationPayload.Card
                operation.entityId.takeIf {
                    card != null && !operation.statusOnly && it in historyImport.deferredHistoryCardIds
                }
            }
            if (confirmedCardIds.addAll(confirmedParents)) {
                // Keep the replay prefix retryable if the import fails after the server accepts the cards.
                val imported = importReviewHistoryWithForkRecovery(
                    cloudSettings, workspaceId, syncSession, appVersion, remoteService, syncLocalStore,
                    historyImport.workspaceForkRecoveryState, workspaceForkRecoveryMode,
                    deferredGuideOwners, confirmedCardIds, historyImport.deferredHistoryCardIds
                )
                pendingHistoryImport = imported.takeIf { it.pending }
            }
        }
        // Keep grades queued through import so a retry cannot reclassify them as legacy reviews.
        val retryStudy = pendingHistoryImport != null && unacknowledged.isNotEmpty()
        val remainingCards = cardReceipts - immediateCards.keys
        val remainingFailures = if (deferAccepted) emptyMap() else rejectedStudy
        if (!retryStudy && (acceptedIds.isNotEmpty() || remainingFailures.isNotEmpty() || remainingCards.isNotEmpty())) {
            syncLocalStore.acknowledgeStudyPush(
                scope = syncSession.reviewScope(workspaceId, cloudSettings.installationId),
                cardReceipts = remainingCards,
                acceptedIds = acceptedIds,
                retainedAcceptedIds = emptyList(),
                failures = remainingFailures,
                refresh = acceptedIds.any { id ->
                    val hotId = acknowledgements.getValue(id).resultingHotChangeId
                    hotId != null && hotId <= (bootstrapState?.lastHotCursor ?: 0L)
                }
            )
        }
        val (acknowledgedStatuses, acknowledgedOther) = otherReceipts.partition { entry ->
            val card = entry.operation.payload as? SyncOperationPayload.Card
            card != null && (card.payload.status != null || card.contentOnly)
        }
        for (entry in acknowledgedStatuses) {
            acknowledgedStatusOperations.getOrPut(entry.operation.entityId, ::mutableSetOf).add(entry.operationId)
            retainedStatusOperationIds.add(entry.operationId)
        }
        // A losing write creates no hot change, and duplicate receipts can name an old winner.
        // Keep the writes retryable until the first bootstrap row and the receipts commit together.
        val settingsReceipt = acknowledgedOther.lastOrNull {
            it.operation.entityType == SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS
        }
        val canonicalSettings = if (settingsReceipt != null &&
            acknowledgements.getValue(settingsReceipt.operationId).status != RemotePushAcknowledgement.APPLIED
        ) {
            val page = remoteService.bootstrapPull(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                body = buildInitialBootstrapPullRequest(cloudSettings.installationId, appVersion, limit = 1)
            )
            checkNotNull(page.entries.singleOrNull {
                it.entityType == SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS && it.entityId == workspaceId && it.action == "upsert"
            }) { "Missing canonical scheduler settings for '$workspaceId' after '${settingsReceipt.operationId}'." }
        } else null
        syncLocalStore.acknowledgeOutboxPush(
            canonicalSettings = canonicalSettings,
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

private data class HotPullResult(
    val cursor: Long, val studyUnavailable: Boolean, val studyComplete: Boolean, val studyRejected: Boolean
)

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
): HotPullResult {
    val unreconciledStatuses = acknowledgedStatusOperations.toMutableMap()
    var lastHotCursor = startingCursor
    var hasMoreHotChanges = true
    var refreshedExpiredCursor = false
    var needsDeferralProbe = probeDeferrals
    val initialStudyState = syncLocalStore.studyState(reviewScope)
    val refreshCards = initialStudyState?.refreshCardsJson?.let { studyJson.decodeFromString<Set<String>>(it) }.orEmpty()
    val needsStudyRefresh = refreshCards.isNotEmpty()
    if (needsStudyRefresh) {
        for (id in refreshCards) unreconciledStatuses.putIfAbsent(id, emptySet())
        lastHotCursor = refreshCanonicalHotStateFromBootstrap(
            cloudSettings, workspaceId, reviewScope, syncSession, appVersion, remoteService, syncLocalStore,
            unreconciledStatuses, refreshAllHotState = true
        )
        syncLocalStore.resetStudyCursor(reviewScope)
        needsDeferralProbe = false
    }
    var studyUnavailable = false
    var studyComplete = true
    while (hasMoreHotChanges) {
        val studyPull = syncLocalStore.beginStudyPull(reviewScope)
        val afterCancellation = studyPull.afterCancellation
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
                    .put("study", JSONObject().put("version", 1).put("afterCancellationSequenceId", afterCancellation))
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
            syncLocalStore.resetStudyCursor(reviewScope)
            refreshedExpiredCursor = true
            needsDeferralProbe = false
            continue
        }
        val study = pullResponse.study?.let { parseStudyPage(it, afterCancellation, syncPullPageLimit) }
        check(study == null || pullResponse.reviewDeferralsIncluded) {
            "Study pull omitted Review holds for '$workspaceId' after $lastHotCursor."
        }
        if (study == null) studyComplete = false
        if (study == null && (syncLocalStore.studyState(reviewScope) != null || syncLocalStore.hasPendingStudy(workspaceId))) {
            studyUnavailable = true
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
            hasMoreHotChanges = pullResponse.hasMore,
            acknowledgedStatusOperations = unreconciledStatuses,
            preservePendingRows = preservePendingRows || studyUnavailable,
            nextHotChangeId = nextCursor.takeUnless { preservePendingRows },
            study = study,
            deviceAheadMillis = pullResponse.deviceAheadMillis,
            studyPull = studyPull,
            reviewDeferralsIncluded = pullResponse.reviewDeferralsIncluded
        )
        unreconciledStatuses.keys.removeAll(observedStatusCards)
        pullResponse.entitlement?.let { entitlement ->
            syncLocalStore.saveEntitlement(entitlement = entitlement)
        }
        lastHotCursor = nextCursor
        hasMoreHotChanges = pullResponse.hasMore || study?.cancellationsHaveMore == true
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

    if (needsStudyRefresh && !studyUnavailable) {
        check(syncLocalStore.hasDeferralSnapshot(reviewScope)) {
            "Missing canonical Review holds while reconciling study actions in '$workspaceId'."
        }
        val reason = syncLocalStore.finishStudyRefresh(reviewScope)
        // Review handles the settlement. Continue to history and let any independent push failure surface.
        if (reason != null) Log.w("ReviewSync", "event=study_reconciled workspaceId=$workspaceId reason=$reason")
    }
    return HotPullResult(
        lastHotCursor, studyUnavailable, studyComplete,
        studyRejected = initialStudyState?.reconciliationError.studyRejection().reason != null
    )
}

private fun RemoteBootstrapPullResponse.nextPageCursor(previous: String?, workspaceId: String): String? {
    if (!hasMore) return null
    check(!nextCursor.isNullOrBlank() && nextCursor != previous) {
        "Cloud bootstrap for workspace '$workspaceId' did not return a new cursor."
    }
    return nextCursor
}

// Check the snapshot before applying even its first page. Keep memory bounded for large workspaces.
private suspend fun findBootstrapEntry(
    settings: CloudSettings,
    workspaceId: String,
    session: CloudSyncSession,
    appVersion: String,
    remote: CloudRemoteGateway,
    firstPage: RemoteBootstrapPullResponse?,
    matches: (RemoteBootstrapEntry) -> Boolean
): RemoteBootstrapEntry? {
    var page = firstPage ?: remote.bootstrapPull(
        session.apiBaseUrl, session.authorizationHeader, workspaceId,
        buildInitialBootstrapPullRequest(settings.installationId, appVersion, bootstrapPageLimit)
    )
    val watermark = page.bootstrapHotChangeId
    var cursor: String? = null
    while (true) {
        page.entries.firstOrNull(matches)?.let { return it }
        cursor = page.nextPageCursor(cursor, workspaceId) ?: return null
        page = remote.bootstrapPull(
            session.apiBaseUrl, session.authorizationHeader, workspaceId,
            buildPagedBootstrapPullRequest(settings.installationId, appVersion, cursor, bootstrapPageLimit)
        )
        check(page.bootstrapHotChangeId == watermark) { "Bootstrap changed while verifying workspace '$workspaceId'." }
    }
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

private enum class BootstrapCaller { FULL_SYNC, SOURCE_REPLAY }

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
    val deferredHistoryCardIds: Set<String>,
    val ownershipCardId: String?,
    val workspaceForkRecoveryState: WorkspaceForkRecoveryState
) {
    val pending: Boolean get() = ownershipCardId != null || deferredHistoryCardIds.isNotEmpty()
}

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
    caller: BootstrapCaller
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
        val reviewScope = syncSession.reviewScope(workspaceId, cloudSettings.installationId)
        val upload = if (hasPendingReviewHistoryImport) syncLocalStore.bootstrapUpload(reviewScope) else null
        // Guest setup can defer the first create and its history past hot hydration.
        val needsOwnershipCheck = hasPendingReviewHistoryImport && upload != BootstrapUpload.Acknowledged
        val bootstrapResponse = if (!hasHydratedHotState || needsOwnershipCheck) {
            remoteService.bootstrapPull(
                apiBaseUrl = syncSession.apiBaseUrl,
                authorizationHeader = syncSession.authorizationHeader,
                workspaceId = workspaceId,
                body = buildInitialBootstrapPullRequest(
                    installationId = cloudSettings.installationId,
                    appVersion = appVersion,
                    limit = bootstrapPageLimit
                )
            )
        } else null

        if (needsOwnershipCheck && bootstrapResponse?.remoteIsEmpty == false) {
            check(upload is BootstrapUpload.Dispatched) {
                "Workspace '$workspaceId' is no longer empty. No matching upload was recorded. Local data was kept."
            }
            val replica = buildClientWorkspaceReplicaId(workspaceId, cloudSettings.installationId)
            val matched = findBootstrapEntry(
                cloudSettings, workspaceId, syncSession, appVersion, remoteService, bootstrapResponse
            ) { entry ->
                val type = entry.entityType
                val id = entry.payload.opt("lastOperationId") as? String
                type is SyncEntityType && (type == SyncEntityType.CARD || type == SyncEntityType.DECK) &&
                    entry.action == "upsert" && id != null &&
                    (id == bootstrapOperationId(upload.nonce, type, entry.entityId) ||
                        (entry.payload.opt("lastModifiedByReplicaId") == replica &&
                            entry.payload.opt(if (type == SyncEntityType.CARD) "cardId" else "deckId") == entry.entityId &&
                            bootstrapWriteKey(type, entry.entityId, id) in upload.ordinaryWrites))
            }
            check(matched != null) {
                "Workspace '$workspaceId' is no longer empty and does not match the pending upload. Local data was kept."
            }
            syncLocalStore.acknowledgeBootstrap(reviewScope, upload.nonce)
        }

        if (!hasHydratedHotState) {
            checkNotNull(bootstrapResponse)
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
                syncLocalStore.prepareReferencedMediaAssetUploads(workspaceId = workspaceId)
                val bootstrapBatch = syncLocalStore.buildBootstrapPushBatch(
                    reviewScope, deferredGuideOwners, bootstrapResponse.entries
                )
                val bootstrapEntries = bootstrapBatch.entries
                if (bootstrapEntries.length() > 0) {
                    try {
                        hasPendingReviewHistoryImport = true
                        syncLocalStore.recordBootstrapDispatch(reviewScope, bootstrapBatch)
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
                        if (bootstrapPushResponse.appliedEntriesCount != bootstrapEntries.length()) {
                            throw CloudContractMismatchException(
                                "Bootstrap for '$workspaceId' reported ${bootstrapPushResponse.appliedEntriesCount} " +
                                    "applied entries for ${bootstrapEntries.length()} submitted. Local data was kept."
                            )
                        }
                        if (bootstrapBatch.hasCardsOrDecks) {
                            syncLocalStore.acknowledgeBootstrap(reviewScope, bootstrapBatch.attempt)
                        }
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
                } else if (!syncState.hasHydratedReviewHistory || hasPendingReviewHistoryImport) {
                    syncLocalStore.markReviewHistoryImportPending(reviewScope)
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
                    check((!hasPendingReviewHistoryImport && !includesDeferrals) ||
                        nextPage.bootstrapHotChangeId == latestBootstrapHotCursor
                    ) {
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
                val importState = importReviewHistoryWithForkRecovery(
                    cloudSettings = cloudSettings,
                    workspaceId = workspaceId,
                    syncSession = syncSession,
                    appVersion = appVersion,
                    remoteService = remoteService,
                    syncLocalStore = syncLocalStore,
                    initialRecoveryState = recoveryState,
                    workspaceForkRecoveryMode = workspaceForkRecoveryMode,
                    deferredGuideOwners = deferredGuideOwners,
                    confirmedCardIds = confirmedCardIds,
                    retryCardIds = null
                )
                pendingHistoryImport = importState.takeIf { it.pending }
                recoveryState = importState.workspaceForkRecoveryState
            } else if (caller == BootstrapCaller.SOURCE_REPLAY) {
                // Full sync needs the personal stack from hot pull to attribute shared history. Replay can end here.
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
    initialRecoveryState: WorkspaceForkRecoveryState,
    workspaceForkRecoveryMode: CloudWorkspaceForkRecoveryMode,
    deferredGuideOwners: Set<String>,
    confirmedCardIds: Set<String>,
    retryCardIds: Set<String>?
): ReviewHistoryImportState {
    var recoveryState = initialRecoveryState

    val scope = syncSession.reviewScope(workspaceId, cloudSettings.installationId)
    while (true) {
        val batch = syncLocalStore.buildReviewHistoryImportBatch(scope, confirmedCardIds, deferredGuideOwners, retryCardIds)
        try {
            if (batch.events.length() > 0) {
                syncLocalStore.clearLocalBootstrapBeforeDispatch(scope)
                remoteService.importReviewHistory(
                    apiBaseUrl = syncSession.apiBaseUrl,
                    authorizationHeader = syncSession.authorizationHeader,
                    workspaceId = workspaceId,
                    body = JSONObject()
                        .put("installationId", cloudSettings.installationId)
                        .put("platform", androidClientPlatform)
                        .put("appVersion", appVersion)
                        .put("reviewEvents", batch.events)
                )
            }
            if (batch.deferredCardIds.isEmpty()) {
                syncLocalStore.markReviewHistoryImportComplete(scope)
            }
            return ReviewHistoryImportState(batch.deferredHistoryCardIds, batch.ownershipCardId, recoveryState)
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
                historyPageStore.applyPage(
                    syncLocalStore.reviewHistoryLocalStore, practiceCursor, lastReviewSequenceId, page
                )
            } else {
                syncLocalStore.applyTransitionReviewHistory(
                    syncSession.reviewScope(workspaceId, cloudSettings.installationId), lastReviewSequenceId, page
                )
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
                            .apply {
                                val payload = entry.operation.payload
                                if (entry.operation.statusOnly) put("statusOnly", true)
                                if (payload is SyncOperationPayload.Card && payload.contentOnly) put("contentOnly", true)
                                if (payload is SyncOperationPayload.Study) {
                                    putNullableString("dependsOnOperationId", payload.dependsOnOperationId)
                                }
                                if (entry.operation.entityType == PersonalSyncEntityType.STUDY_UNDO) {
                                    put("payload", JSONObject().put("version", 1).put("targetActionId", entry.operation.entityId))
                                } else {
                                    put("payload", buildOperationPayload(payload, entry.operationId in cardAdditionIds))
                                }
                            }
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

        is SyncOperationPayload.Study -> JSONObject(studyJson.encodeToString(payload.entry.payload))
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
