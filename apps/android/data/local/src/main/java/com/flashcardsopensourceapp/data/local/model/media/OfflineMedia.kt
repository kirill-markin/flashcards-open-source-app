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
    private val fileDownloads: Int,
    val failed: Int,
    private val fileFailures: Map<OfflineMediaFailure, Int>,
    val scanFailure: OfflineMediaFailure?,
    val downloading: Boolean,
    val online: Boolean,
    val metered: Boolean,
    val allowCellular: Boolean
) {
    val downloadable: Int get() = if (scanFailure == null) fileDownloads else 0
    val failures: Map<OfflineMediaFailure, Int> = if (scanFailure == null) fileFailures else
        fileFailures + (scanFailure to (fileFailures.getOrDefault(scanFailure, 0) + 1))
    val ready: Boolean get() = workspaceId != null && !checking && total == available && failures.isEmpty()
    val syncing: Int get() = (failures[OfflineMediaFailure.SYNCING] ?: 0) +
        (failures[OfflineMediaFailure.GENERATION_PENDING] ?: 0)
    val waitingForWifi: Boolean get() = metered && !allowCellular &&
        downloadable > (failures[OfflineMediaFailure.MISSING] ?: 0) +
            (failures[OfflineMediaFailure.RANGE_UNSUPPORTED] ?: 0) + (failures[OfflineMediaFailure.SPACE] ?: 0)
    val canDownload: Boolean get() = downloadable > 0 && online && (!metered || allowCellular) &&
        !checking && !downloading
}

enum class ReviewImageDecode { READABLE, UNREADABLE }

sealed interface ReviewMediaAvailability {
    data object Checking : ReviewMediaAvailability
    data object Pending : ReviewMediaAvailability
    data object WaitingForWifi : ReviewMediaAvailability
    data class Available(val sha256: String) : ReviewMediaAvailability
    data class Unavailable(val reason: OfflineMediaFailure) : ReviewMediaAvailability
    data class ScanFailed(val reason: OfflineMediaFailure, val scope: Scope, val online: Boolean) : ReviewMediaAvailability {
        interface Scope
    }
}

interface OfflineMediaRepository {
    val status: StateFlow<OfflineMediaStatus>
    fun setAllowCellular(allowed: Boolean)
    fun downloadAll()
    fun prioritizeReview(workspaceId: String, currentCardId: String?, nextCardId: String?)
    fun observeReload(workspaceId: String, mediaAssetId: String): Flow<ReviewMediaAvailability>
    fun imageDecodeReporter(file: ReviewMediaAssetFile): (ReviewImageDecode) -> Unit
    fun classify(error: Throwable): OfflineMediaFailure
}
