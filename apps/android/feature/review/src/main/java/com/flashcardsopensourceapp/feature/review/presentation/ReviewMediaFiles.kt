package com.flashcardsopensourceapp.feature.review

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import com.flashcardsopensourceapp.core.ui.R as CoreR
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaFailure
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaRepository
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import java.io.File

internal class ReviewMediaFiles(
    val offline: OfflineMediaRepository,
    val loadFile: suspend (String) -> ReviewMediaAssetFile,
    val loadDownloadUrl: suspend (String) -> MediaAssetDownloadUrl
)

internal fun OfflineMediaFailure.reviewMessage(): Int = when (this) {
    OfflineMediaFailure.OFFLINE -> CoreR.string.offline_media_offline
    OfflineMediaFailure.TEMPORARY, OfflineMediaFailure.RANGE_UNSUPPORTED -> CoreR.string.offline_media_temporary
    OfflineMediaFailure.MISSING -> CoreR.string.offline_media_missing
    OfflineMediaFailure.SPACE -> CoreR.string.offline_media_space
    OfflineMediaFailure.CORRUPT, OfflineMediaFailure.PROTECTED_ORIGINAL -> CoreR.string.offline_media_corrupt
    OfflineMediaFailure.UNREGISTERED, OfflineMediaFailure.SYNCING -> CoreR.string.offline_media_syncing
    OfflineMediaFailure.GENERATION_PENDING -> R.string.review_media_processing
    OfflineMediaFailure.GENERATION_FAILED -> R.string.review_media_processing_failed
}

internal fun openReviewAttachment(context: Context, mediaFile: ReviewMediaAssetFile, label: String) {
    val file = File(requireNotNull(Uri.parse(mediaFile.uri).path))
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file, label)
    val intent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, mediaFile.mediaAsset.mimeType)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    context.startActivity(intent)
}
