package com.flashcardsopensourceapp.data.local.repository.billing

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PaywallStateStore
import com.flashcardsopensourceapp.data.local.cloud.paywallIdentity
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteService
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
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

sealed interface PaywallClaimResult {
    data object NotReady : PaywallClaimResult
    data object Declined : PaywallClaimResult
}

class PaywallReservation(
    val expiresAt: Instant,
    val confirm: suspend (CloudPaywallImpression) -> Unit,
    val release: suspend () -> Unit
) : PaywallClaimResult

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

    fun recordShown(identity: String, impression: CloudPaywallImpression) {
        check(currentIdentity() == identity) { "Account changed before the paywall became visible." }
        updateIdentity(preferencesStore.currentCloudSettings())
        store.record(identity, impression)
    }

    suspend fun claim(identity: String, claim: CloudPaywallClaim): PaywallClaimResult = withContext(Dispatchers.IO) {
        val settings = preferencesStore.requirePersistedCloudSettings()
        val userId = settings.linkedUserId ?: return@withContext PaywallClaimResult.NotReady
        val configuration = preferencesStore.currentServerConfiguration()
        if (identity != currentIdentity() || preferencesStore.currentAccountDeletionState() != AccountDeletionState.Hidden ||
            preferencesStore.loadCloudCredentialRecoveryState() != null
        ) return@withContext PaywallClaimResult.NotReady
        val authorization = when (settings.cloudState) {
            CloudAccountState.LINKED -> {
                // A launch must never start a token refresh that can hold up startup reconciliation.
                fun activeToken() = preferencesStore.loadCredentials()
                    ?.takeIf { it.idTokenExpiresAtMillis > System.currentTimeMillis() }?.idToken
                val token = activeToken() ?: operationCoordinator.runExclusive { activeToken() }
                    ?: return@withContext PaywallClaimResult.NotReady
                "Bearer $token"
            }
            CloudAccountState.GUEST -> {
                val workspaceId = settings.activeWorkspaceId ?: return@withContext PaywallClaimResult.NotReady
                val session = guestCoordinator.loadWorkspaceGuestSession(workspaceId)
                    ?: return@withContext PaywallClaimResult.NotReady
                if (session.userId != userId || session.isAnalyticsOnly) return@withContext PaywallClaimResult.NotReady
                "Guest " + session.guestToken
            }
            else -> return@withContext PaywallClaimResult.NotReady
        }
        if (identity != currentIdentity()) return@withContext PaywallClaimResult.NotReady
        val url = configuration.apiBaseUrl
        val expiry = remoteService.paywallApi.claim(url, authorization, userId, claim)
            ?: return@withContext PaywallClaimResult.Declined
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
