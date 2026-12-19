package com.flashcardsopensourceapp.data.local.repository.billing

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PaywallStateStore
import com.flashcardsopensourceapp.data.local.cloud.paywallIdentity
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteService
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.database.review.ReviewLogDao
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallClaim
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallImpression
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallTrigger
import com.flashcardsopensourceapp.data.local.model.cloud.emptyCloudPaywallState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudPaywallState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.CloudGuestSessionCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudSessionProvider
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import com.flashcardsopensourceapp.data.local.review.prompts.reviewPromptDayOf
import com.flashcardsopensourceapp.data.local.review.prompts.reviewPromptDayStartMillis
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

class PaywallReservation(
    val expiresAt: Instant,
    val confirm: suspend (CloudPaywallImpression) -> Unit,
    val release: suspend () -> Unit
)

class LocalPaywallRepository(
    private val preferencesStore: CloudPreferencesStore,
    private val store: PaywallStateStore,
    private val remoteService: CloudRemoteService,
    private val operationCoordinator: CloudOperationCoordinator,
    resetCoordinator: CloudIdentityResetCoordinator,
    private val guestCoordinator: CloudGuestSessionCoordinator
) {
    private val uploads = Mutex()
    private val sessionProvider = CloudSessionProvider(preferencesStore, remoteService, operationCoordinator, resetCoordinator)

    fun updateIdentity(settings: CloudSettings) {
        store.updateIdentity(settings, preferencesStore.currentServerConfiguration().apiBaseUrl)
    }

    fun currentIdentity(): String? = paywallIdentity(
        preferencesStore.currentCloudSettings(),
        preferencesStore.currentServerConfiguration().apiBaseUrl
    )

    fun state(identity: String): CloudPaywallState = store.state(identity)

    suspend fun previousStudyDays(logs: ReviewLogDao, zone: ZoneId): List<LocalDate> {
        val settings = preferencesStore.currentCloudSettings()
        if (settings.linkedUserId.isNullOrBlank() || settings.installationId.isBlank()) return emptyList()
        val owner = reviewModeOwnerKey(settings, preferencesStore.currentServerConfiguration().apiBaseUrl)
        // Local ratings use the installation ID until a pull replaces it with the workspace replica.
        val replicas = logs.reviewWorkspaceIds().map { workspaceId ->
            buildClientWorkspaceReplicaId(workspaceId, settings.installationId)
        } + settings.installationId
        var day = reviewPromptDayOf(System.currentTimeMillis(), zone)
        return buildList {
            repeat(2) {
                val latest = logs.latestPersonalAnswerBefore(
                    replicas, owner, reviewPromptDayStartMillis(day, zone)
                ) ?: return@buildList
                day = reviewPromptDayOf(latest, zone)
                add(day)
            }
        }
    }

    fun recordShown(identity: String, impression: CloudPaywallImpression) {
        check(currentIdentity() == identity) { "Account changed before the paywall became visible." }
        updateIdentity(preferencesStore.currentCloudSettings())
        store.record(identity, impression)
    }

    suspend fun claim(identity: String, claim: CloudPaywallClaim): PaywallReservation? = withContext(Dispatchers.IO) {
        val settings = preferencesStore.requirePersistedCloudSettings()
        val userId = settings.linkedUserId ?: return@withContext null
        val configuration = preferencesStore.currentServerConfiguration()
        if (identity != currentIdentity() || preferencesStore.currentAccountDeletionState() != AccountDeletionState.Hidden ||
            preferencesStore.loadCloudCredentialRecoveryState() != null
        ) return@withContext null
        val authorization = when (settings.cloudState) {
            CloudAccountState.LINKED -> {
                // A launch must never start a token refresh that can hold up startup reconciliation.
                fun activeToken() = preferencesStore.loadCredentials()
                    ?.takeIf { it.idTokenExpiresAtMillis > System.currentTimeMillis() }?.idToken
                val token = activeToken() ?: operationCoordinator.runExclusive { activeToken() } ?: return@withContext null
                "Bearer $token"
            }
            CloudAccountState.GUEST -> {
                val workspaceId = settings.activeWorkspaceId ?: return@withContext null
                val session = guestCoordinator.loadWorkspaceGuestSession(workspaceId) ?: return@withContext null
                if (session.userId != userId || session.isAnalyticsOnly) return@withContext null
                "Guest " + session.guestToken
            }
            else -> return@withContext null
        }
        if (identity != currentIdentity()) return@withContext null
        val url = configuration.apiBaseUrl
        val expiry = remoteService.paywallApi.claim(url, authorization, userId, claim) ?: return@withContext null
        // Confirm on the session that won the short claim, without waiting behind unrelated cloud operations.
        PaywallReservation(
            expiresAt = expiry,
            confirm = { impression -> upload(identity, url, authorization, impression) },
            release = { remoteService.paywallApi.release(url, authorization, claim.presentationId) }
        )
    }

    suspend fun synchronize(): Unit = withContext(Dispatchers.IO) {
        operationCoordinator.runExclusive {
            val identity = currentIdentity() ?: return@runExclusive
            check(preferencesStore.currentAccountDeletionState() == AccountDeletionState.Hidden) {
                "Finish account deletion before synchronizing paywall state."
            }
            check(preferencesStore.loadCloudCredentialRecoveryState() == null) {
                "Recover account credentials before synchronizing paywall state."
            }
            val reconciliation = guestCoordinator.reconcilePersistedCloudStateLocked()
            val authorization = when (reconciliation.cloudSettings.cloudState) {
                CloudAccountState.LINKED -> "Bearer " + sessionProvider.authenticatedSession().credentials.idToken
                CloudAccountState.GUEST -> "Guest " + requireNotNull(reconciliation.restoredGuestSession) {
                    "Guest session is unavailable for paywall state sync."
                }.guestToken
                else -> return@runExclusive
            }
            check(currentIdentity() == identity) { "Account changed during paywall state sync." }
            updateIdentity(preferencesStore.currentCloudSettings())
            val apiBaseUrl = preferencesStore.currentServerConfiguration().apiBaseUrl
            val pending = store.pending(identity).sortedByDescending { it.isClaimConfirmation() }
            if (pending.isEmpty()) {
                val server = remoteService.paywallApi.load(apiBaseUrl, authorization)
                check(currentIdentity() == identity) { "Account changed while loading paywall state." }
                store.merge(identity, server, null)
            }
            for (impression in pending) upload(identity, apiBaseUrl, authorization, impression)
        }
    }

    private suspend fun upload(
        identity: String,
        apiBaseUrl: String,
        authorization: String,
        impression: CloudPaywallImpression
    ) = uploads.withLock {
        if (currentIdentity() != identity || store.pending(identity).none { it.key == impression.key }) return@withLock
        val response = try {
            remoteService.paywallApi.record(apiBaseUrl, authorization, impression)
        } catch (error: CloudRemoteException) {
            if (!impression.isClaimConfirmation() || error.statusCode != 409 ||
                error.errorCode != "PAYWALL_CLAIM_INVALID"
            ) throw error
            // Retain the local impression and let manual prices drain even if the claim expired.
            emptyCloudPaywallState
        }
        check(currentIdentity() == identity) { "Account changed while saving paywall state." }
        store.merge(identity, response, impression)
    }
}

private fun CloudPaywallImpression.isClaimConfirmation(): Boolean =
    reviewTrigger == CloudPaywallTrigger.APP_OPEN || reviewTrigger == CloudPaywallTrigger.CHAT_RESULT
