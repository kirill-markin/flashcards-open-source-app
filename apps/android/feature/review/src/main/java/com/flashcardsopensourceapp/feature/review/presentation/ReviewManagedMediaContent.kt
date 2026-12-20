package com.flashcardsopensourceapp.feature.review

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.ImageDecoder
import android.util.Log
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Audiotrack
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Movie
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil3.compose.SubcomposeAsyncImage
import coil3.compose.SubcomposeAsyncImageContent
import com.flashcardsopensourceapp.core.ui.R as CoreR
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaFailure
import com.flashcardsopensourceapp.data.local.model.media.ReviewImageDecode
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAvailability
import com.flashcardsopensourceapp.data.local.model.media.ManagedMediaReferenceState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

private const val reviewMediaDownloadTimeoutMillis = 120_000L
private val reviewManagedMediaIconSize = 22.dp
private val reviewManagedMediaCompactIconSize = 18.dp
private val reviewManagedMediaActionIconSize = 18.dp
internal val reviewManagedMediaImageMaxWidth = 520.dp
private const val reviewManagedMediaImagePlaceholderAspectRatio = 4f / 3f
private val reviewManagedMediaImagePlaceholderHeight = 180.dp
private val reviewManagedMediaSurfaceCornerRadius = 12.dp
private val reviewManagedMediaImageCornerRadius = 6.dp

private enum class ReviewManagedMediaCategory {
    IMAGE,
    AUDIO,
    VIDEO,
    ATTACHMENT
}

/** A gallery cell is narrow, so its image placeholders use a compact layout. */
internal enum class ReviewManagedMediaPresentation {
    BLOCK,
    GALLERY_CELL
}

private enum class ReviewManagedMediaImageStateStyle {
    PROGRESS,
    WARNING
}

private sealed interface ReviewManagedMediaFileState {
    data object Loading : ReviewManagedMediaFileState

    data class Ready(
        val imageFile: ReviewResolvedImageFile
    ) : ReviewManagedMediaFileState

    data class Unavailable(val reason: OfflineMediaFailure) : ReviewManagedMediaFileState
}

private enum class ReviewManagedMediaAttachmentActionState {
    IDLE,
    OPENING,
    COPYING
}

/** [sideHasText]: the card side holds text, formulas, or image alt text besides this reference. */
@Composable
internal fun ReviewManagedMediaContent(
    reference: ReviewManagedMediaReference,
    sideHasText: Boolean,
    reviewImagePreparer: ReviewImagePreparer,
    reviewAudioPlayback: ReviewAudioPlayback,
    mediaFiles: ReviewMediaFiles,
    presentation: ReviewManagedMediaPresentation
) {
    val mediaAsset = reference.mediaAsset
    val category = classifyReviewManagedMediaCategory(
        mimeType = mediaAsset?.mimeType,
        isImageSyntax = reference.isImageSyntax
    )
    val isUnavailable = mediaAsset == null || mediaAsset.deletedAtMillis != null
    val categoryLabel = stringResource(id = reviewManagedMediaCategoryLabelResId(category = category))
    val label = reviewManagedMediaDisplayLabel(
        reference = reference,
        mediaAsset = mediaAsset,
        categoryLabel = categoryLabel
    )
    // Like any Android image without a description, an image without alt text stays silent next to
    // other text; only a side that is nothing but such images keeps the spoken label.
    val imageContentDescription: String? = if (reference.label == null && sideHasText) null else label
    when (reference.state) {
        ManagedMediaReferenceState.PENDING -> {
            val supportingText = stringResource(id = R.string.review_media_processing)
            ReviewManagedMediaImageState(
                label = label,
                supportingText = supportingText,
                accessibilityLabel = stringResource(
                    id = R.string.review_media_status_content_description,
                    label,
                    supportingText
                ),
                style = ReviewManagedMediaImageStateStyle.PROGRESS,
                presentation = presentation,
                modifier = Modifier.reviewManagedMediaImageFrame(
                    sizeModifier = Modifier.aspectRatio(ratio = reviewManagedMediaImagePlaceholderAspectRatio),
                    presentation = presentation
                )
            )
            return
        }

        ManagedMediaReferenceState.FAILED -> {
            val supportingText = stringResource(id = R.string.review_media_processing_failed)
            ReviewManagedMediaImageState(
                label = label,
                supportingText = supportingText,
                accessibilityLabel = stringResource(
                    id = R.string.review_media_status_content_description,
                    label,
                    supportingText
                ),
                style = ReviewManagedMediaImageStateStyle.WARNING,
                presentation = presentation,
                modifier = Modifier.reviewManagedMediaImageFrame(
                    sizeModifier = Modifier.aspectRatio(ratio = reviewManagedMediaImagePlaceholderAspectRatio),
                    presentation = presentation
                )
            )
            return
        }

        ManagedMediaReferenceState.READY -> Unit
    }
    if (isUnavailable) {
        ReviewFileProblem(label, CoreR.string.offline_media_syncing, null)
        return
    }

    checkNotNull(mediaAsset)
    key(mediaAsset) {
        val observation = remember(mediaFiles.offline) {
            mediaFiles.offline.observeReload(mediaAsset.workspaceId, mediaAsset.mediaAssetId)
        }
        val prepared = remember(reviewImagePreparer) { reviewImagePreparer.resolvedImageFile(mediaAsset) }
        val availability by observation.collectAsStateWithLifecycle(
            initialValue = if (prepared == null) {
                ReviewMediaAvailability.Checking
            } else {
                ReviewMediaAvailability.Available(mediaAsset.sha256)
            }
        )
        val scope = rememberCoroutineScope()
        var requesting by remember { mutableStateOf(false) }
        val scanFailure = availability as? ReviewMediaAvailability.ScanFailed
        var requestError by remember(scanFailure?.scope ?: availability) { mutableStateOf<OfflineMediaFailure?>(null) }
        fun retry() {
            if (requesting) return
            val pendingDownload = availability == ReviewMediaAvailability.Pending
            requesting = true
            scope.launch {
                try {
                    val file = if (pendingDownload) {
                        withTimeoutOrNull(reviewMediaDownloadTimeoutMillis) {
                            mediaFiles.loadFile(mediaAsset.mediaAssetId)
                        }
                    } else {
                        mediaFiles.loadFile(mediaAsset.mediaAssetId)
                    }
                    requestError = if (file == null) OfflineMediaFailure.TEMPORARY else null
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    requestError = mediaFiles.offline.classify(error)
                } finally {
                    requesting = false
                }
            }
        }
        val state = availability
        val error = requestError?.takeUnless { it == OfflineMediaFailure.OFFLINE && scanFailure?.online == true }
            ?: (state as? ReviewMediaAvailability.Unavailable)?.reason ?: scanFailure?.reason
        val available = state is ReviewMediaAvailability.Available && state.sha256.equals(mediaAsset.sha256, true)
        val message = when {
            requesting -> null
            error != null -> error.reviewMessage()
            state == ReviewMediaAvailability.WaitingForWifi -> CoreR.string.offline_media_wifi_waiting
            else -> null
        }
        val pending = state == ReviewMediaAvailability.Pending && !requesting && message == null
        val onRetry = when (error) {
            OfflineMediaFailure.PROTECTED_ORIGINAL, OfflineMediaFailure.UNREGISTERED,
            OfflineMediaFailure.SYNCING, OfflineMediaFailure.MISSING -> null
            else -> if (message != null || pending) ::retry else null
        }
        when {
            category == ReviewManagedMediaCategory.VIDEO || category == ReviewManagedMediaCategory.ATTACHMENT ->
                ReviewManagedMediaAttachment(
                    mediaAsset.mediaAssetId, label, categoryLabel, mediaFiles,
                    icon = if (category == ReviewManagedMediaCategory.VIDEO) Icons.Outlined.Movie else Icons.Outlined.AttachFile,
                    available = available,
                    message = message,
                    onRetry = onRetry
                )
            message != null -> ReviewFileProblem(label, message, onRetry)
            pending -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                ReviewFileLoading(label, category, presentation)
                ReviewDownloadButton(enabled = true, onClick = ::retry)
            }
            requesting || !available -> ReviewFileLoading(label, category, presentation)
            category == ReviewManagedMediaCategory.IMAGE -> ReviewManagedMediaImageFile(
                mediaAsset, label, imageContentDescription, reviewImagePreparer, presentation, mediaFiles, ::retry
            )
            else -> ReviewManagedMediaAudio(mediaAsset, label, categoryLabel, reviewAudioPlayback)
        }
    }
}

@Composable
private fun ReviewDownloadButton(enabled: Boolean, onClick: () -> Unit) {
    TextButton(enabled = enabled, onClick = onClick, modifier = Modifier.testTag("review_media_download")) {
        Text(stringResource(R.string.review_media_download))
    }
}

@Composable
private fun ReviewFileLoading(
    label: String,
    category: ReviewManagedMediaCategory,
    presentation: ReviewManagedMediaPresentation
) {
    val supportingText = stringResource(R.string.review_media_loading)
    if (category == ReviewManagedMediaCategory.IMAGE) {
        ReviewManagedMediaImageState(
            label = label,
            supportingText = supportingText,
            accessibilityLabel = stringResource(R.string.review_media_status_content_description, label, supportingText),
            style = ReviewManagedMediaImageStateStyle.PROGRESS,
            presentation = presentation,
            modifier = Modifier.reviewManagedMediaImageFrame(
                sizeModifier = Modifier.aspectRatio(reviewManagedMediaImagePlaceholderAspectRatio),
                presentation = presentation
            )
        )
    } else {
        ReviewManagedMediaStatusRow(label, supportingText, Icons.Outlined.AttachFile) {
            CircularProgressIndicator(modifier = Modifier.size(reviewManagedMediaActionIconSize), strokeWidth = 2.dp)
        }
    }
}

@Composable
private fun ReviewFileProblem(label: String, message: Int, onRetry: (() -> Unit)?) {
    Column(
        modifier = Modifier.fillMaxWidth()
            .background(MaterialTheme.colorScheme.surfaceContainerHighest, RoundedCornerShape(reviewManagedMediaSurfaceCornerRadius))
            .padding(12.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }
    ) {
        Text(label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
        Text(stringResource(message), style = MaterialTheme.typography.bodySmall)
        if (onRetry != null) {
            TextButton(onClick = onRetry, modifier = Modifier.testTag("review_media_retry")) {
                Text(stringResource(CoreR.string.offline_media_retry))
            }
        }
    }
}

@Composable
private fun ReviewManagedMediaImageFile(
    mediaAsset: MediaAsset,
    label: String,
    imageContentDescription: String?,
    reviewImagePreparer: ReviewImagePreparer,
    presentation: ReviewManagedMediaPresentation,
    mediaFiles: ReviewMediaFiles,
    onRetryDownload: () -> Unit
) {
    var attempt by remember { mutableStateOf(0) }
    key(attempt) {
        val prepared = remember { reviewImagePreparer.resolvedImageFile(mediaAsset) }
        val mediaFileState by produceState<ReviewManagedMediaFileState>(
            initialValue = prepared?.let { ReviewManagedMediaFileState.Ready(it) } ?: ReviewManagedMediaFileState.Loading
        ) {
            if (prepared != null) return@produceState
            value = try {
                ReviewManagedMediaFileState.Ready(reviewImagePreparer.resolveImageFile(mediaAsset.mediaAssetId))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                ReviewManagedMediaFileState.Unavailable(mediaFiles.offline.classify(error))
            }
        }

        when (val state = mediaFileState) {
            ReviewManagedMediaFileState.Loading -> ReviewFileLoading(label, ReviewManagedMediaCategory.IMAGE, presentation)
            is ReviewManagedMediaFileState.Unavailable -> ReviewFileProblem(label, state.reason.reviewMessage(), onRetryDownload)
            is ReviewManagedMediaFileState.Ready -> ReviewManagedMediaImage(
                label = label,
                imageContentDescription = imageContentDescription,
                imageFile = state.imageFile,
                presentation = presentation,
                reportDecode = remember(mediaFiles.offline, state.imageFile) {
                    mediaFiles.offline.imageDecodeReporter(state.imageFile.mediaFile)
                },
                onImageLoadFailed = { reviewImagePreparer.forgetResolvedImageFile(mediaAsset) },
                onRetry = { attempt++ }
            )
        }
    }
}

@Composable
private fun ReviewManagedMediaImage(
    label: String,
    imageContentDescription: String?,
    imageFile: ReviewResolvedImageFile,
    presentation: ReviewManagedMediaPresentation,
    reportDecode: (ReviewImageDecode) -> Unit,
    onImageLoadFailed: () -> Unit,
    onRetry: () -> Unit
) {
    val context = LocalContext.current
    var decodeFailed by remember(imageFile) { mutableStateOf(false) }
    if (decodeFailed) {
        ReviewFileProblem(label, CoreR.string.offline_media_corrupt, onRetry)
        return
    }
    val mediaFile = imageFile.mediaFile
    val imageAspectRatio = imageFile.imageAspectRatio

    key(reviewManagedMediaImageMemoryCacheKey(mediaAsset = mediaFile.mediaAsset)) {
        val imageSizeModifier: Modifier = if (imageAspectRatio != null) {
            Modifier.aspectRatio(ratio = imageAspectRatio)
        } else {
            Modifier.height(reviewManagedMediaImagePlaceholderHeight)
        }
        val imageRequest = remember(context, mediaFile) {
            reviewManagedMediaImageRequestBuilder(context = context, mediaFile = mediaFile).build()
        }
        SubcomposeAsyncImage(
            model = imageRequest,
            contentDescription = imageContentDescription,
            contentScale = ContentScale.Fit,
            loading = {
                val supportingText = stringResource(id = R.string.review_media_loading)
                ReviewManagedMediaImageState(
                    label = label,
                    supportingText = supportingText,
                    accessibilityLabel = stringResource(
                        id = R.string.review_media_status_content_description,
                        label,
                        supportingText
                    ),
                    style = ReviewManagedMediaImageStateStyle.PROGRESS,
                    presentation = presentation,
                    modifier = Modifier.fillMaxSize()
                )
            },
            success = {
                SubcomposeAsyncImageContent(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(shape = RoundedCornerShape(reviewManagedMediaImageCornerRadius))
                )
            },
            onSuccess = { reportDecode(ReviewImageDecode.READABLE) },
            onError = { state ->
                val error = state.result.throwable
                if (error !is CancellationException) {
                    if (error.isConfirmedImageDecodeFailure()) reportDecode(ReviewImageDecode.UNREADABLE)
                    onImageLoadFailed()
                    decodeFailed = true
                }
            },
            modifier = Modifier.reviewManagedMediaImageFrame(
                sizeModifier = imageSizeModifier,
                presentation = presentation
            )
        )
    }
}

private fun Throwable.isConfirmedImageDecodeFailure(): Boolean = when (this) {
    is ImageDecoder.DecodeException ->
        error == ImageDecoder.DecodeException.SOURCE_MALFORMED_DATA || error == ImageDecoder.DecodeException.SOURCE_INCOMPLETE
    // Coil's BitmapFactoryDecoder throws this only after checking for source read errors.
    is IllegalStateException -> message?.startsWith("BitmapFactory returned a null bitmap.") == true
    else -> false
}

private fun Modifier.reviewManagedMediaImageFrame(
    sizeModifier: Modifier,
    presentation: ReviewManagedMediaPresentation
): Modifier {
    val maxWidth: Dp = when (presentation) {
        ReviewManagedMediaPresentation.BLOCK -> reviewManagedMediaImageMaxWidth
        // A cell already bounds the image; it fills the cell.
        ReviewManagedMediaPresentation.GALLERY_CELL -> Dp.Unspecified
    }
    return fillMaxWidth()
        .wrapContentWidth(
            align = Alignment.CenterHorizontally,
            unbounded = false
        )
        .widthIn(max = maxWidth)
        .fillMaxWidth()
        .then(sizeModifier)
}

@Composable
private fun ReviewManagedMediaImageState(
    label: String,
    supportingText: String,
    accessibilityLabel: String,
    style: ReviewManagedMediaImageStateStyle,
    presentation: ReviewManagedMediaPresentation,
    modifier: Modifier
) {
    val containerColor = when (style) {
        ReviewManagedMediaImageStateStyle.PROGRESS -> MaterialTheme.colorScheme.surfaceContainerHighest
        ReviewManagedMediaImageStateStyle.WARNING -> MaterialTheme.colorScheme.errorContainer
    }
    val contentColor = when (style) {
        ReviewManagedMediaImageStateStyle.PROGRESS -> MaterialTheme.colorScheme.onSurfaceVariant
        ReviewManagedMediaImageStateStyle.WARNING -> MaterialTheme.colorScheme.onErrorContainer
    }
    val isCompact = presentation == ReviewManagedMediaPresentation.GALLERY_CELL
    val iconSize = if (isCompact) reviewManagedMediaCompactIconSize else reviewManagedMediaIconSize
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = if (isCompact) {
            Arrangement.spacedBy(space = 4.dp, alignment = Alignment.CenterVertically)
        } else {
            Arrangement.spacedBy(8.dp)
        },
        modifier = modifier
            .clearAndSetSemantics {
                contentDescription = accessibilityLabel
                if (style == ReviewManagedMediaImageStateStyle.PROGRESS) {
                    progressBarRangeInfo = ProgressBarRangeInfo.Indeterminate
                }
            }
            .background(
                color = containerColor,
                shape = RoundedCornerShape(reviewManagedMediaSurfaceCornerRadius)
            )
            .padding(if (isCompact) 8.dp else 16.dp)
    ) {
        when (style) {
            ReviewManagedMediaImageStateStyle.PROGRESS -> CircularProgressIndicator(
                color = contentColor,
                modifier = Modifier.size(iconSize)
            )

            ReviewManagedMediaImageStateStyle.WARNING -> Icon(
                imageVector = Icons.Outlined.WarningAmber,
                contentDescription = null,
                tint = contentColor,
                modifier = Modifier.size(iconSize)
            )
        }
        if (isCompact) {
            // The supporting text stays in the accessibility label.
            Text(
                text = label,
                style = MaterialTheme.typography.bodySmall,
                color = contentColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        } else {
            Text(
                text = label,
                style = MaterialTheme.typography.bodyMedium,
                color = contentColor
            )
            Text(
                text = supportingText,
                style = MaterialTheme.typography.bodySmall,
                color = contentColor
            )
        }
    }
}

@Composable
private fun ReviewManagedMediaAttachment(
    mediaAssetId: String,
    label: String,
    categoryLabel: String,
    mediaFiles: ReviewMediaFiles,
    icon: ImageVector,
    available: Boolean,
    message: Int?,
    onRetry: (() -> Unit)?
) {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()
    val online by remember(mediaFiles.offline) {
        mediaFiles.offline.status.map { it.online }.distinctUntilChanged()
    }.collectAsStateWithLifecycle(initialValue = mediaFiles.offline.status.value.online)
    var actionState by remember { mutableStateOf(ReviewManagedMediaAttachmentActionState.IDLE) }
    var failureMessage by remember(online) { mutableStateOf<Int?>(null) }
    val isActionRunning = actionState != ReviewManagedMediaAttachmentActionState.IDLE
    val supportingText = when {
        message != null -> stringResource(message)
        available -> categoryLabel
        else -> stringResource(R.string.review_media_loading)
    }

    fun runAction(action: ReviewManagedMediaAttachmentActionState, block: suspend () -> Unit) {
        if (actionState != ReviewManagedMediaAttachmentActionState.IDLE) return
        actionState = action
        failureMessage = null
        coroutineScope.launch {
            try {
                block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failureMessage = mediaFiles.offline.classify(error).reviewMessage()
            } finally {
                actionState = ReviewManagedMediaAttachmentActionState.IDLE
            }
        }
    }

    val openAttachment = {
        runAction(ReviewManagedMediaAttachmentActionState.OPENING) {
            val file = mediaFiles.loadFile(mediaAssetId)
            currentCoroutineContext().ensureActive()
            try {
                openReviewAttachment(context, file, label)
            } catch (error: RuntimeException) {
                Log.w("ReviewMedia", "event=open_failed mediaAssetId=$mediaAssetId", error)
                failureMessage = if (error is ActivityNotFoundException) {
                    R.string.review_media_no_viewer
                } else {
                    OfflineMediaFailure.CORRUPT.reviewMessage()
                }
            }
        }
    }
    val copyAttachmentLink = {
        runAction(ReviewManagedMediaAttachmentActionState.COPYING) {
            val url = mediaFiles.loadDownloadUrl(mediaAssetId)
            currentCoroutineContext().ensureActive()
            val clipboard = checkNotNull(context.getSystemService(ClipboardManager::class.java))
            clipboard.setPrimaryClip(ClipData.newPlainText(label, url.url))
        }
    }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .background(
                color = MaterialTheme.colorScheme.surfaceContainerHighest,
                shape = RoundedCornerShape(reviewManagedMediaSurfaceCornerRadius)
            )
            .padding(12.dp)
    ) {
        Icon(
            imageVector = if (failureMessage != null || message != null) {
                Icons.Outlined.WarningAmber
            } else {
                icon
            },
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(reviewManagedMediaIconSize)
        )
        Column(
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(weight = 1f)
        ) {
            Column(
                verticalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurface
                )
                Text(
                    text = supportingText,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            failureMessage?.let { messageId ->
                Text(stringResource(messageId), style = MaterialTheme.typography.bodySmall)
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                if (available) {
                    TextButton(
                        enabled = isActionRunning.not(),
                        modifier = Modifier.testTag("review_media_open_attachment"),
                        onClick = openAttachment
                    ) {
                        if (actionState == ReviewManagedMediaAttachmentActionState.OPENING) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(reviewManagedMediaActionIconSize),
                                strokeWidth = 2.dp
                            )
                        } else {
                            Icon(
                                imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                                contentDescription = null,
                                modifier = Modifier.size(reviewManagedMediaActionIconSize)
                            )
                        }
                        Spacer(modifier = Modifier.size(4.dp))
                        Text(text = stringResource(id = R.string.review_media_open_attachment))
                    }
                } else if (onRetry != null && message == null) {
                    ReviewDownloadButton(enabled = !isActionRunning, onClick = onRetry)
                } else if (onRetry != null) {
                    TextButton(
                        enabled = !isActionRunning,
                        onClick = onRetry,
                        modifier = Modifier.testTag("review_media_retry")
                    ) {
                        Text(stringResource(CoreR.string.offline_media_retry))
                    }
                } else if (message == null) {
                    CircularProgressIndicator(modifier = Modifier.size(reviewManagedMediaActionIconSize), strokeWidth = 2.dp)
                }
                TextButton(
                    enabled = online && !isActionRunning,
                    modifier = Modifier.testTag("review_media_copy_link"),
                    onClick = copyAttachmentLink
                ) {
                    if (actionState == ReviewManagedMediaAttachmentActionState.COPYING) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(reviewManagedMediaActionIconSize),
                            strokeWidth = 2.dp
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Outlined.ContentCopy,
                            contentDescription = null,
                            modifier = Modifier.size(reviewManagedMediaActionIconSize)
                        )
                    }
                    Spacer(modifier = Modifier.size(4.dp))
                    Text(text = stringResource(id = R.string.review_media_copy_link))
                }
            }
        }
    }
}

@Composable
private fun ReviewManagedMediaAudio(
    mediaAsset: MediaAsset,
    label: String,
    categoryLabel: String,
    playback: ReviewAudioPlayback
) {
    val control = remember(mediaAsset.mediaAssetId, mediaAsset.sha256) {
        ReviewAudioControl(mediaAssetId = mediaAsset.mediaAssetId)
    }
    DisposableEffect(playback, control) {
        onDispose { playback.stopIfOwnedBy(control = control) }
    }
    val state = playback.stateFor(control = control)
    val isPlaying = state == ReviewAudioPlaybackState.PLAYING
    val hasError = state == ReviewAudioPlaybackState.FAILED || state == ReviewAudioPlaybackState.FOCUS_DENIED
    val locale = currentResourceLocale(resources = LocalContext.current.resources)
    val actionLabel = stringResource(
        id = if (isPlaying) R.string.review_media_audio_stop else R.string.review_media_audio_play,
        bidiWrap(text = label, locale = locale)
    )
    val supportingText = when (state) {
        ReviewAudioPlaybackState.LOADING -> stringResource(id = R.string.review_media_loading)
        ReviewAudioPlaybackState.FOCUS_DENIED -> stringResource(R.string.review_media_audio_focus_denied)
        ReviewAudioPlaybackState.FAILED -> stringResource(checkNotNull(playback.failureFor(control)).reviewMessage())
        ReviewAudioPlaybackState.IDLE, ReviewAudioPlaybackState.PLAYING -> categoryLabel
    }
    ReviewManagedMediaStatusRow(
        label = label,
        supportingText = supportingText,
        icon = if (hasError) Icons.Outlined.WarningAmber else Icons.Outlined.Audiotrack,
        action = {
            FilledTonalIconButton(
                onClick = { playback.toggle(control = control) },
                enabled = state != ReviewAudioPlaybackState.LOADING,
                modifier = Modifier
                    .testTag(reviewMediaAudioPlaybackButtonTag)
                    .semantics {
                        contentDescription = actionLabel
                        if (state == ReviewAudioPlaybackState.LOADING || hasError) {
                            stateDescription = supportingText
                        }
                        liveRegion = LiveRegionMode.Polite
                    }
            ) {
                if (state == ReviewAudioPlaybackState.LOADING) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(reviewManagedMediaActionIconSize),
                        strokeWidth = 2.dp
                    )
                } else {
                    Icon(
                        imageVector = if (isPlaying) Icons.Filled.Stop else Icons.Filled.PlayArrow,
                        contentDescription = null
                    )
                }
            }
        }
    )
}

@Composable
private fun ReviewManagedMediaStatusRow(
    label: String,
    supportingText: String,
    icon: ImageVector,
    action: @Composable () -> Unit
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .background(
                color = MaterialTheme.colorScheme.surfaceContainerHighest,
                shape = RoundedCornerShape(reviewManagedMediaSurfaceCornerRadius)
            )
            .padding(12.dp)
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(reviewManagedMediaIconSize)
        )
        Column(
            verticalArrangement = Arrangement.spacedBy(2.dp),
            modifier = Modifier.weight(weight = 1f)
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = MaterialTheme.colorScheme.onSurface
            )
            Text(
                text = supportingText,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        action()
    }
}

private fun classifyReviewManagedMediaCategory(
    mimeType: String?,
    isImageSyntax: Boolean
): ReviewManagedMediaCategory {
    val normalizedMimeType = mimeType?.lowercase()
    return when {
        normalizedMimeType == null -> {
            if (isImageSyntax) {
                ReviewManagedMediaCategory.IMAGE
            } else {
                ReviewManagedMediaCategory.ATTACHMENT
            }
        }
        normalizedMimeType.startsWith(prefix = "image/") -> ReviewManagedMediaCategory.IMAGE
        normalizedMimeType.startsWith(prefix = "audio/") -> ReviewManagedMediaCategory.AUDIO
        normalizedMimeType.startsWith(prefix = "video/") -> ReviewManagedMediaCategory.VIDEO
        else -> ReviewManagedMediaCategory.ATTACHMENT
    }
}

/** The asset [ReviewManagedMediaContent] renders as an image file, or null for any other state. */
internal fun reviewManagedMediaImageFileAsset(reference: ReviewManagedMediaReference): MediaAsset? {
    val mediaAsset: MediaAsset = reference.mediaAsset ?: return null
    if (reference.state != ManagedMediaReferenceState.READY || mediaAsset.deletedAtMillis != null) {
        return null
    }
    val category = classifyReviewManagedMediaCategory(
        mimeType = mediaAsset.mimeType,
        isImageSyntax = reference.isImageSyntax
    )
    return if (category == ReviewManagedMediaCategory.IMAGE) mediaAsset else null
}

private fun reviewManagedMediaCategoryLabelResId(category: ReviewManagedMediaCategory): Int {
    return when (category) {
        ReviewManagedMediaCategory.IMAGE -> R.string.review_media_image_label
        ReviewManagedMediaCategory.AUDIO -> R.string.review_media_audio_label
        ReviewManagedMediaCategory.VIDEO -> R.string.review_media_video_label
        ReviewManagedMediaCategory.ATTACHMENT -> R.string.review_media_attachment_label
    }
}

private fun reviewManagedMediaDisplayLabel(
    reference: ReviewManagedMediaReference,
    mediaAsset: MediaAsset?,
    categoryLabel: String
): String {
    val explicitLabel = reference.label?.trim()
    if (explicitLabel != null && explicitLabel.isNotEmpty()) {
        return explicitLabel
    }

    val sourceUrl = mediaAsset?.sourceUrl
    if (sourceUrl != null) {
        val fileName = reviewManagedMediaFileName(sourceUrl = sourceUrl)
        if (fileName != null) {
            return fileName
        }
    }

    return categoryLabel
}

private fun reviewManagedMediaFileName(sourceUrl: String): String? {
    val lastPathComponent = sourceUrl
        .substringBefore(delimiter = "?")
        .substringBefore(delimiter = "#")
        .substringAfterLast(delimiter = "/")
        .trim()
    return lastPathComponent.ifEmpty { null }
}
