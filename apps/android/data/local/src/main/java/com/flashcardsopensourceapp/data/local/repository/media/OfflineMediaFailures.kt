package com.flashcardsopensourceapp.data.local.repository.media

import android.database.sqlite.SQLiteFullException
import android.system.ErrnoException
import android.system.OsConstants
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.database.entities.MediaTransferQueueEntity
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaFailure
import com.flashcardsopensourceapp.data.local.repository.review.ReviewMediaAssetDownloadHttpException
import com.flashcardsopensourceapp.data.local.repository.review.ReviewMediaAssetDownloadValidationException
import java.io.IOException

internal class MediaStorageFullException : IOException("Insufficient storage for managed media.")
internal class ProtectedMediaOriginalException : IOException("Cannot replace an unreadable unsent media original.")
internal class MediaStillSyncingException : IOException("Media is waiting for sync.")

internal fun Throwable.isMediaStorageFull(): Boolean = generateSequence(this) { it.cause }.any {
    it is MediaStorageFullException || it is SQLiteFullException ||
        (it is ErrnoException && it.errno == OsConstants.ENOSPC) ||
        (it is IOException && it.message?.contains("ENOSPC") == true)
}

internal fun mediaFailure(error: Throwable, online: Boolean): OfflineMediaFailure {
    if (error.isMediaStorageFull()) return OfflineMediaFailure.SPACE
    return when {
        error is ProtectedMediaOriginalException -> OfflineMediaFailure.PROTECTED_ORIGINAL
        error is MediaRangeUnsupportedException -> OfflineMediaFailure.RANGE_UNSUPPORTED
        error is MediaStillSyncingException -> OfflineMediaFailure.SYNCING
        error is ReviewMediaAssetDownloadValidationException -> OfflineMediaFailure.CORRUPT
        error is CloudRemoteException && error.statusCode == 404 && error.errorCode == "MEDIA_ASSET_NOT_FOUND" ->
            OfflineMediaFailure.MISSING
        error is ReviewMediaAssetDownloadHttpException && error.statusCode == 404 -> OfflineMediaFailure.MISSING
        !online -> OfflineMediaFailure.OFFLINE
        else -> OfflineMediaFailure.TEMPORARY
    }
}

// Download rows keep the one outstanding full-window retry in the diagnostic alongside
// the latest error. attemptCount remains the independent exponential backoff counter.
private const val freshWorkerSuffix = " (one full window exhausted)"

internal val MediaTransferQueueEntity.needsFreshWorker: Boolean
    get() = lastError?.endsWith(freshWorkerSuffix) == true

internal val MediaTransferQueueEntity.downloadFailure: OfflineMediaFailure?
    get() {
        val name = lastError?.removeSuffix(freshWorkerSuffix) ?: return null
        return OfflineMediaFailure.entries.find { it.name == name }
    }

internal fun OfflineMediaFailure.downloadError(previous: MediaTransferQueueEntity?, budget: MediaDownloadBudget): String {
    val progress = budget.resumed && this != OfflineMediaFailure.CORRUPT
    val retryPending = previous?.needsFreshWorker == true && !progress
    val needsFreshWorker = if (this == OfflineMediaFailure.RANGE_UNSUPPORTED) !retryPending else retryPending
    return if (needsFreshWorker) name + freshWorkerSuffix else name
}
