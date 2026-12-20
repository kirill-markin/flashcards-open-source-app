package com.flashcardsopensourceapp.data.local.model.media

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow

enum class OfflineMediaFailure {
    OFFLINE, TEMPORARY, MISSING, SPACE, CORRUPT, PROTECTED_ORIGINAL, RANGE_UNSUPPORTED,
    SYNCING, UNREGISTERED, GENERATION_PENDING, GENERATION_FAILED
}

data class OfflineMediaStatus(
    val workspaceId: String?,
    val checking: Boolean,
    val total: Int,
    val available: Int,
    val bytes: Long,
    val failures: Map<OfflineMediaFailure, Int>,
    val downloading: Boolean,
    val online: Boolean,
    val waitingForWifi: Boolean,
    val allowCellular: Boolean
) {
    val ready: Boolean get() = workspaceId != null && !checking && total == available && failures.isEmpty()
    val syncing: Int get() = (failures[OfflineMediaFailure.SYNCING] ?: 0) +
        (failures[OfflineMediaFailure.UNREGISTERED] ?: 0) + (failures[OfflineMediaFailure.GENERATION_PENDING] ?: 0)
    val failed: Int get() = failures.values.sum() - syncing - (failures[OfflineMediaFailure.OFFLINE] ?: 0)
}

interface OfflineMediaRepository {
    val status: StateFlow<OfflineMediaStatus>
    fun setAllowCellular(allowed: Boolean)
    fun downloadAll()
    fun prioritizeReview(workspaceId: String, currentCardId: String?, nextCardId: String?)
    fun observeReload(workspaceId: String, mediaAssetId: String): Flow<Unit>
    fun classify(error: Throwable): OfflineMediaFailure
}
