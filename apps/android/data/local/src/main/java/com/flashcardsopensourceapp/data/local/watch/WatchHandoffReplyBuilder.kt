package com.flashcardsopensourceapp.data.local.watch

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.shouldRefreshCloudIdToken
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.loadLinkedCredentials
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Why the phone answered the watch the way it did; logged with every handled request. */
enum class WatchHandoffReplyReason(
    val wireValue: String
) {
    SIGNED_IN(wireValue = "signed_in"),
    SIGNED_OUT(wireValue = "signed_out"),
    GUEST(wireValue = "guest"),

    /**
     * The contract carries no server configuration, so a custom server's tokens never reach the watch,
     * which talks to the official API only.
     */
    CUSTOM_SERVER(wireValue = "custom_server")
}

data class WatchHandoffReplyResult(
    val reply: WatchHandoffReply,
    val reason: WatchHandoffReplyReason,
    val workspaceId: String?
)

class WatchHandoffLinkedUserUnavailableException : IllegalStateException(
    "Watch handoff reply cannot be built: the linked cloud account has no user id"
)

class WatchHandoffLinkedWorkspaceUnavailableException : IllegalStateException(
    "Watch handoff reply cannot be built: the linked cloud account has no active workspace"
)

class WatchHandoffLinkedCredentialsUnavailableException : IllegalStateException(
    "Watch handoff reply cannot be built: the linked cloud account has no stored credentials"
)

class WatchHandoffAccountChangedDuringCredentialRefreshException : IllegalStateException(
    "Watch handoff reply cannot be built: the linked account or workspace changed while its credentials were refreshing"
)

private data class WatchHandoffLinkedAccount(
    val linkedUserId: String,
    val email: String?,
    val workspaceId: String
)

private sealed interface WatchHandoffAccountState {
    data class Linked(
        val account: WatchHandoffLinkedAccount
    ) : WatchHandoffAccountState

    data class SignedOut(
        val reason: WatchHandoffReplyReason
    ) : WatchHandoffAccountState
}

/**
 * Builds the watch's reply from stored state only: it runs while the app may be woken in the background,
 * so it starts no sync and touches no UI state.
 */
class WatchHandoffReplyBuilder(
    private val preferencesStore: CloudPreferencesStore,
    private val reviewPreferencesStore: ReviewPreferencesStore,
    private val remoteService: CloudRemoteGateway,
    private val operationCoordinator: CloudOperationCoordinator
) {
    suspend fun buildReply(): WatchHandoffReplyResult = operationCoordinator.runExclusive {
        val configuration = preferencesStore.currentServerConfiguration()
        val settings = preferencesStore.currentCloudSettings()
        val accountState = accountState(settings, configuration.mode)
        val account = when (accountState) {
            is WatchHandoffAccountState.SignedOut -> return@runExclusive WatchHandoffReplyResult(
                reply = WatchHandoffReply.SignedOut,
                reason = accountState.reason,
                workspaceId = null
            )

            is WatchHandoffAccountState.Linked -> accountState.account
        }

        val stored = withContext(Dispatchers.IO) { preferencesStore.loadCredentials() }
            ?: throw WatchHandoffLinkedCredentialsUnavailableException()
        val credentials = if (shouldRefreshCloudIdToken(stored.idTokenExpiresAtMillis, System.currentTimeMillis())) {
            preferencesStore.loadLinkedCredentials(configuration, settings, remoteService, operationCoordinator)
        } else {
            stored
        }
        val (accent, accentReceipt) = preferencesStore.watchHandoffAccent()
        val (styleAccess, styleAccessReceipt) = preferencesStore.watchHandoffStyleAccess()
        val reviewFilter = reviewPreferencesStore.loadSelectedReviewFilter(workspaceId = account.workspaceId)
        if (preferencesStore.currentCloudSettings() != settings ||
            preferencesStore.currentServerConfiguration() != configuration
        ) {
            throw WatchHandoffAccountChangedDuringCredentialRefreshException()
        }
        requireAvailableLinkedIdentity(settings)

        WatchHandoffReplyResult(
            reply = WatchHandoffReply.SignedIn(
                account = WatchHandoffSignedInAccount(
                    credentials = credentials,
                    linkedUserId = account.linkedUserId,
                    email = account.email,
                    workspaceId = account.workspaceId,
                    reviewFilter = reviewFilter,
                    accentColor = accent.color,
                    accentTextColor = accent.textColor.wireValue,
                    styleAccess = styleAccess,
                    accentReceipt = accentReceipt,
                    styleAccessReceipt = styleAccessReceipt
                )
            ),
            reason = WatchHandoffReplyReason.SIGNED_IN,
            workspaceId = account.workspaceId
        )
    }

    private fun requireAvailableLinkedIdentity(settings: CloudSettings) {
        val recovery = preferencesStore.loadCloudCredentialRecoveryState() ?: return
        if (settings.cloudState == CloudAccountState.LINKED || recovery.previousCloudState == CloudAccountState.LINKED) {
            throw CloudCredentialRecoveryRequiredException(recovery)
        }
    }

    private fun accountState(settings: CloudSettings, mode: CloudServiceConfigurationMode): WatchHandoffAccountState {
        requireAvailableLinkedIdentity(settings)
        if (mode == CloudServiceConfigurationMode.CUSTOM) {
            return WatchHandoffAccountState.SignedOut(reason = WatchHandoffReplyReason.CUSTOM_SERVER)
        }

        when (settings.cloudState) {
            CloudAccountState.GUEST -> {
                return WatchHandoffAccountState.SignedOut(reason = WatchHandoffReplyReason.GUEST)
            }

            CloudAccountState.DISCONNECTED, CloudAccountState.LINKING_READY -> {
                return WatchHandoffAccountState.SignedOut(reason = WatchHandoffReplyReason.SIGNED_OUT)
            }

            CloudAccountState.LINKED -> Unit
        }

        val linkedUserId = settings.linkedUserId
        if (linkedUserId.isNullOrEmpty()) {
            throw WatchHandoffLinkedUserUnavailableException()
        }
        val workspaceId = settings.activeWorkspaceId ?: settings.linkedWorkspaceId
        if (workspaceId.isNullOrEmpty()) {
            throw WatchHandoffLinkedWorkspaceUnavailableException()
        }

        return WatchHandoffAccountState.Linked(
            account = WatchHandoffLinkedAccount(
                linkedUserId = linkedUserId,
                email = settings.linkedEmail,
                workspaceId = workspaceId
            )
        )
    }
}
