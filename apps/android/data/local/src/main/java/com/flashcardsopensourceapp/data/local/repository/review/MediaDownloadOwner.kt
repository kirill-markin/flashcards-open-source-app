package com.flashcardsopensourceapp.data.local.repository.review

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings

internal data class MediaDownloadOwner(
    val server: CloudServiceConfiguration,
    val installationId: String,
    val state: CloudAccountState,
    val userId: String?,
    val workspaceId: String?
) {
    fun requireCurrent(preferences: CloudPreferencesStore) {
        check(this == preferences.mediaOwner()) { "Media account, server or workspace changed." }
    }
}

internal fun CloudSettings.mediaOwner(server: CloudServiceConfiguration) =
    MediaDownloadOwner(server, installationId, cloudState, linkedUserId, activeWorkspaceId ?: linkedWorkspaceId)

internal fun CloudPreferencesStore.mediaOwner() = currentCloudSettings().mediaOwner(currentServerConfiguration())
