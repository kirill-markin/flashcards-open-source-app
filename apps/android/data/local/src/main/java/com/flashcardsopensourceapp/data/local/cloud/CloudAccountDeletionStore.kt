package com.flashcardsopensourceapp.data.local.cloud

import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.util.UUID

private const val accountDeletionStatusKey: String = "account-deletion-status"
private const val accountDeletionFailureMessageKey: String = "account-deletion-failure-message"
private const val accountDeletionFailureReportIdKey: String = "account-deletion-failure-report-id"
private const val accountDeletionStatusHidden: String = "hidden"
private const val accountDeletionStatusInProgress: String = "in_progress"
private const val accountDeletionStatusConfirmed: String = "confirmed"
private const val accountDisconnectionPrefix = "disconnect_deleted:"
private const val accountDeletionStatusFailed: String = "failed"

@Serializable
internal data class DeletedAccountDisconnection(
    val apiBaseUrl: String,
    val installationId: String,
    val userId: String,
    val workspaceId: String?
)

internal class CloudAccountDeletionStore(
    private val metadataPreferences: CloudMetadataPreferences
) {
    private val accountDeletionState = MutableStateFlow(loadAccountDeletionState())

    fun observeAccountDeletionState(): StateFlow<AccountDeletionState> {
        return accountDeletionState.asStateFlow()
    }

    fun currentAccountDeletionState(): AccountDeletionState {
        return accountDeletionState.value
    }

    fun markAccountDeletionInProgress() {
        if (hasConfirmedAccountDeletion()) return
        saveAccountDeletionStatus(
            accountDeletionStatusInProgress, AccountDeletionState.InProgress,
            "Could not save the account deletion request. Try again."
        )
    }

    private fun storedAccountDeletionStatus(): String? = metadataPreferences.withWriteLock {
        metadataPreferences.getString(accountDeletionStatusKey, null)
    }

    fun hasConfirmedAccountDeletion(): Boolean = storedAccountDeletionStatus() == accountDeletionStatusConfirmed

    // A passive 410 can interrupt cleanup between Room and the two credential stores. It must never
    // become a request to delete an account or wipe the shared workspace.
    fun pendingDeletedAccountDisconnection(): DeletedAccountDisconnection? {
        val status = storedAccountDeletionStatus() ?: return null
        if (!status.startsWith(accountDisconnectionPrefix)) return null
        return Json.decodeFromString<DeletedAccountDisconnection>(status.removePrefix(accountDisconnectionPrefix))
    }

    fun markDeletedAccountDisconnection(owner: DeletedAccountDisconnection) {
        check(currentAccountDeletionState() == AccountDeletionState.Hidden)
        val status = accountDisconnectionPrefix + Json.encodeToString(owner)
        saveAccountDeletionStatus(
            status, AccountDeletionState.Hidden, "Could not save the deleted account before disconnecting it."
        )
    }

    fun markAccountDeletionConfirmed() {
        saveAccountDeletionStatus(
            accountDeletionStatusConfirmed, AccountDeletionState.InProgress,
            "Could not save confirmation of account deletion. Retry to finish clearing local data."
        )
    }

    fun markAccountDeletionFailed(message: String) {
        saveAccountDeletionStatus(
            accountDeletionStatusFailed, AccountDeletionState.Failed(message, nextAccountDeletionFailureReportId()),
            "Could not save the account deletion failure. $message"
        )
    }

    fun clearAccountDeletionState() {
        saveAccountDeletionStatus(
            accountDeletionStatusHidden, AccountDeletionState.Hidden, "Could not finish saving the account deletion status."
        )
    }

    private fun saveAccountDeletionStatus(status: String, state: AccountDeletionState, failureMessage: String) {
        metadataPreferences.withWriteLock {
            val previousStatus = metadataPreferences.getString(accountDeletionStatusKey, null)
            fun persist(value: String?, failure: AccountDeletionState.Failed?): Boolean = metadataPreferences.edit()
                .putString(accountDeletionStatusKey, value)
                .putString(accountDeletionFailureMessageKey, failure?.message)
                .putString(accountDeletionFailureReportIdKey, failure?.technicalDetailsReportId)
                .commit()

            if (!persist(status, state as? AccountDeletionState.Failed)) {
                // A failed commit still changes the in-memory file that the next editor will write.
                check(persist(previousStatus, accountDeletionState.value as? AccountDeletionState.Failed)) {
                    "$failureMessage Could not restore the previous deletion status on disk."
                }
                error(failureMessage)
            }
            accountDeletionState.value = state
        }
    }

    private fun loadAccountDeletionState(): AccountDeletionState {
        return when (storedAccountDeletionStatus()) {
            accountDeletionStatusInProgress, accountDeletionStatusConfirmed -> AccountDeletionState.InProgress
            accountDeletionStatusFailed -> {
                val message = metadataPreferences.getString(accountDeletionFailureMessageKey, null)
                    ?: "Account deletion failed."
                AccountDeletionState.Failed(
                    message = message,
                    technicalDetailsReportId = metadataPreferences.getString(
                        accountDeletionFailureReportIdKey,
                        null
                    ) ?: legacyAccountDeletionFailureReportId(message = message)
                )
            }
            else -> AccountDeletionState.Hidden
        }
    }

    private fun nextAccountDeletionFailureReportId(): String {
        return "account-deletion-state-failed:${UUID.randomUUID()}"
    }

    private fun legacyAccountDeletionFailureReportId(message: String): String {
        return "account-deletion-state-failed:legacy:${message.hashCode()}"
    }
}
