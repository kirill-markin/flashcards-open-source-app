package com.flashcardsopensourceapp.feature.ai.input

import android.content.Context
import android.database.Cursor
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsAttachmentFormat
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFileOrigin
import com.flashcardsopensourceapp.data.local.ai.store.AiChatStagedAttachmentStore
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiImportSource
import com.flashcardsopensourceapp.data.local.model.ai.AiImportSourceInput
import com.flashcardsopensourceapp.data.local.model.ai.aiChatMaximumFileAttachmentBytes
import com.flashcardsopensourceapp.data.local.model.ai.aiChatMaximumImageAttachmentBytes
import com.flashcardsopensourceapp.data.local.model.ai.aiChatSupportedFileExtensions
import com.flashcardsopensourceapp.data.local.model.ai.canonicalAiChatAttachmentMediaTypeForExtension
import com.flashcardsopensourceapp.data.local.model.ai.makeAiChatAttachment
import com.flashcardsopensourceapp.feature.ai.R
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiDictationNoSpeechException
import com.flashcardsopensourceapp.feature.ai.strings.AiTextProvider
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

private const val cameraAttachmentFileName: String = "photo.jpg"
private const val cameraAttachmentMediaType: String = "image/jpeg"
// Shared with the `ai_chat_camera_capture` entry in the app's `file_paths.xml`.
private const val cameraCaptureDirectoryName: String = "ai-chat-camera-capture"
private const val imageAttachmentMaxSidePixels: Int = 2_048
private const val imageAttachmentCompressionQuality: Int = 80
private const val imageAttachmentFallbackMaxSidePixels: Int = 1_280
private const val imageAttachmentFallbackCompressionQuality: Int = 55
private const val dictationFileName: String = "chat-dictation.m4a"
private const val dictationMediaType: String = "audio/mp4"
private const val dictationOutputExtension: String = "m4a"
private const val documentAttachmentReadBufferBytes: Int = 64 * 1024
private const val maximumExactJsonInteger: Long = 9_007_199_254_740_991L

data class RecordedAiChatAudio(
    val fileName: String,
    val mediaType: String,
    val audioBytes: ByteArray
)

/** An item this client will not attach, for a reason the person can act on by picking another. */
open class AiAttachmentImportUserException(
    message: String,
    cause: Throwable?
) : Exception(message, cause)

/**
 * The one refusal above that names its own cause: the payload is over the attachment limit even
 * after the fallback compression. Split out so the analytics failure mapping can report `too_large`
 * from a type rather than from a localized message, which would only match in one language.
 */
class AiAttachmentTooLargeUserException(
    message: String,
    cause: Throwable?
) : AiAttachmentImportUserException(message = message, cause = cause)

/** A picked file with no bytes, split out so the import screen can show its own invalid-file text. */
class AiAttachmentEmptyUserException(
    message: String,
    cause: Throwable?
) : AiAttachmentImportUserException(message = message, cause = cause)

/**
 * A JPEG encode the platform refused. Deliberately not an [AiAttachmentImportUserException]: nothing
 * about the picked item is wrong and there is nothing to pick differently. The image compressor wraps
 * it as an unreadable image, so the photo picker keeps the dialog it already showed and the
 * analytics mapping can find it in the cause chain and report `server_error`, which is what iOS
 * reports for the same failure. [makeAiChatAttachmentFromCameraUri] converts it away again,
 * because the camera surfaces the thrown class itself to the person and to Sentry.
 */
class AiAttachmentEncodeFailedException(
    message: String,
    cause: Throwable?
) : Exception(message, cause)

internal class AiChatDocumentSelectionException(
    val sizeBytes: Long?,
    val failure: Exception
) : Exception(failure)

internal fun aiChatSelectedUriSize(context: Context, uri: Uri): Long? {
    val resolver = context.contentResolver
    val reportedSize = readOptionalAiChatFileSize {
        resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
            if (sizeIndex < 0 || cursor.moveToFirst().not() || cursor.isNull(sizeIndex)) {
                null
            } else {
                when (cursor.getType(sizeIndex)) {
                    Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(sizeIndex)
                    Cursor.FIELD_TYPE_STRING -> cursor.getString(sizeIndex)?.toLongOrNull()
                    else -> null
                }
            }
        }
    }
    return reportedSize ?: readOptionalAiChatFileSize {
        resolver.openAssetFileDescriptor(uri, "r")?.use { descriptor -> descriptor.length }
    }
}

private fun readOptionalAiChatFileSize(readSize: () -> Long?): Long? {
    return try {
        readSize()?.takeIf { size -> size in 0L..maximumExactJsonInteger }
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        Log.w("AiChatAttachment", "event=chat_attachment_size_unavailable errorClass=${error.javaClass.simpleName}")
        null
    }
}

internal suspend fun <Attachment : AiChatAttachment> stageAiChatSelectedDocument(
    context: Context,
    uri: Uri,
    stage: suspend () -> Attachment
): Attachment {
    return try {
        stage()
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        val sizeBytes = if (error is AiAttachmentEmptyUserException || error.cause is AiAttachmentEmptyUserException) {
            0L
        } else {
            aiChatSelectedUriSize(context = context, uri = uri)
        }
        throw AiChatDocumentSelectionException(sizeBytes = sizeBytes, failure = error)
    }
}

class AndroidAiChatDictationRecorder(
    private val context: Context,
    private val textProvider: AiTextProvider
) {
    private var mediaRecorder: MediaRecorder? = null
    private var outputFile: File? = null

    fun startRecording() {
        cancelRecording()

        val nextOutputFile = File(
            context.cacheDir,
            "ai-chat-dictation-${UUID.randomUUID()}.$dictationOutputExtension"
        )
        val recorder = createAiDictationMediaRecorder(context = context)

        try {
            recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            recorder.setAudioEncodingBitRate(128_000)
            recorder.setAudioSamplingRate(44_100)
            recorder.setOutputFile(nextOutputFile.absolutePath)
            recorder.prepare()
            recorder.start()
        } catch (error: Exception) {
            recorder.release()
            nextOutputFile.delete()
            throw error
        }

        mediaRecorder = recorder
        outputFile = nextOutputFile
    }

    fun stopRecording(): RecordedAiChatAudio {
        val recorder = requireNotNull(mediaRecorder) {
            textProvider.dictationRecordingNotActive
        }
        val recordedFile = requireNotNull(outputFile) {
            textProvider.dictationRecordingFileMissing
        }

        val stopFailure = try {
            recorder.stop()
            null
        } catch (error: RuntimeException) {
            error
        } finally {
            recorder.release()
            mediaRecorder = null
        }

        outputFile = null
        if (stopFailure != null) {
            recordedFile.delete()
            throw AiDictationNoSpeechException(
                message = textProvider.noSpeechRecorded,
                cause = stopFailure
            )
        }
        val audioBytes = try {
            recordedFile.readBytes()
        } finally {
            recordedFile.delete()
        }
        if (audioBytes.isEmpty()) {
            throw AiDictationNoSpeechException(
                message = textProvider.noSpeechRecorded,
                cause = null
            )
        }

        return RecordedAiChatAudio(
            fileName = dictationFileName,
            mediaType = dictationMediaType,
            audioBytes = audioBytes
        )
    }

    fun cancelRecording() {
        mediaRecorder?.reset()
        mediaRecorder?.release()
        mediaRecorder = null
        outputFile?.delete()
        outputFile = null
    }
}

@Suppress("DEPRECATION")
private fun createAiDictationMediaRecorder(context: Context): MediaRecorder {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        MediaRecorder(context)
    } else {
        MediaRecorder()
    }
}

/**
 * A fresh, not yet created file in the app cache for the camera app to write the full-resolution
 * photo into, as a URI it can be granted. Delete it with [deleteAiChatCameraCapture].
 */
fun makeAiChatCameraCaptureUri(context: Context): Uri {
    val captureDirectory = File(context.cacheDir, cameraCaptureDirectoryName)
    if (captureDirectory.mkdirs().not() && captureDirectory.isDirectory.not()) {
        throw IllegalStateException(
            "AI chat camera capture cache path is not a directory: ${captureDirectory.absolutePath}"
        )
    }

    return FileProvider.getUriForFile(
        context,
        "${context.packageName}.fileprovider",
        File(captureDirectory, "capture-${UUID.randomUUID()}.jpg")
    )
}

/** Deletes a capture file from [makeAiChatCameraCaptureUri]; one the camera never wrote is already absent. */
fun deleteAiChatCameraCapture(
    context: Context,
    uri: Uri
) {
    context.contentResolver.delete(uri, null, null)
}

fun makeAiChatAttachmentFromCameraUri(
    context: Context,
    uri: Uri,
    textProvider: AiTextProvider
): AiChatAttachment {
    // An encode failure leaves this path untyped: the camera renders the thrown class in its
    // technical-details dialog and reports it to Sentry, and the analytics mapping buckets an
    // unmatched throwable as `server_error`, the same reason the typed one carries.
    val bytes = try {
        compressImageUriForAiChatAttachment(
            context = context,
            uri = uri,
            textProvider = textProvider
        )
    } catch (error: AiAttachmentImportUserException) {
        val encodeFailure = error.cause as? AiAttachmentEncodeFailedException ?: throw error
        // Keep the encode site's frames, so Sentry groups this by where the encode failed rather
        // than by this rethrow.
        throw IllegalArgumentException(encodeFailure.message).apply { stackTrace = encodeFailure.stackTrace }
    }
    return makeStagedAiChatAttachment(
        context = context,
        fileName = cameraAttachmentFileName,
        mediaType = cameraAttachmentMediaType,
        bytes = bytes
    )
}

fun makeAiChatImageAttachmentFromUri(
    context: Context,
    uri: Uri,
    textProvider: AiTextProvider
): AiChatAttachment {
    val mediaType = resolveMimeType(context = context, uri = uri)
    if (mediaType.startsWith(prefix = "image/").not()) {
        throw AiAttachmentImportUserException(
            message = textProvider.selectedItemNotImage,
            cause = null
        )
    }
    val displayName = queryDisplayName(context = context, uri = uri)
        ?: "photo.${fileExtensionFromMimeType(mediaType = mediaType) ?: "jpg"}"
    val bytes = compressImageUriForAiChatAttachment(
        context = context,
        uri = uri,
        textProvider = textProvider
    )

    return makeStagedAiChatAttachment(
        context = context,
        fileName = jpegFileName(fileName = displayName),
        mediaType = cameraAttachmentMediaType,
        bytes = bytes
    )
}

/** Copies up to the file limit, so call it off the main thread; cancelling stops it at the next buffer. */
suspend fun makeAiChatDocumentAttachmentFromUri(
    context: Context,
    uri: Uri,
    textProvider: AiTextProvider
): AiChatAttachment {
    val displayName = requireAiChatDocumentDisplayName(context = context, uri = uri, textProvider = textProvider)
    val mediaType = resolveMimeType(context = context, uri = uri)
    val fileExtension = resolveFileExtension(fileName = displayName, mediaType = mediaType)
        ?: throw AiAttachmentImportUserException(
            message = textProvider.selectedFileTypeUnsupported,
            cause = null
        )
    requireSupportedAiChatAttachmentExtension(
        fileExtension = fileExtension,
        textProvider = textProvider
    )
    return makeStagedAiChatDocumentAttachment(
        context = context,
        uri = uri,
        displayName = displayName,
        fileExtension = fileExtension,
        textProvider = textProvider
    )
}

/**
 * Stages one file picked for [source]: only the source's extensions pass, and every refusal names the
 * file so the person can tell which pick to replace.
 */
internal suspend fun makeAiImportFileAttachmentFromUri(
    context: Context,
    uri: Uri,
    source: AiImportSource,
    files: AiImportSourceInput.Files,
    textProvider: AiTextProvider
): AiChatAttachment.Binary {
    val displayName = requireAiChatDocumentDisplayName(context = context, uri = uri, textProvider = textProvider)
    val fileExtension = displayName.substringAfterLast(delimiter = '.', missingDelimiterValue = "").lowercase()
    if (files.fileExtensions.contains(fileExtension).not()) {
        throw AiAttachmentImportUserException(
            message = aiImportInvalidFileMessage(context = context, source = source, files = files, fileName = displayName),
            cause = null
        )
    }
    return try {
        makeStagedAiChatDocumentAttachment(
            context = context,
            uri = uri,
            displayName = displayName,
            fileExtension = fileExtension,
            textProvider = textProvider
        )
    } catch (error: AiAttachmentEmptyUserException) {
        throw AiAttachmentImportUserException(
            message = aiImportInvalidFileMessage(context = context, source = source, files = files, fileName = displayName),
            cause = error
        )
    } catch (error: AiAttachmentTooLargeUserException) {
        throw AiAttachmentImportUserException(
            message = aiImportFileTooLargeMessage(context = context, fileName = displayName),
            cause = error
        )
    } catch (error: AiAttachmentImportUserException) {
        throw AiAttachmentImportUserException(
            message = context.getString(R.string.ai_import_file_error, displayName, error.message),
            cause = error
        )
    } catch (error: SecurityException) {
        throw AiAttachmentImportUserException(
            message = context.getString(R.string.ai_import_file_error, displayName, textProvider.selectedFileReadFailed),
            cause = error
        )
    }
}

/** Stages pasted text as one plain-text attachment; writes to disk, so call it off the main thread. */
internal fun makeAiImportPastedTextAttachment(
    context: Context,
    text: String,
    pastedText: AiImportSourceInput.PastedText
): AiChatAttachment.Binary {
    val bytes = text.toByteArray(charset = Charsets.UTF_8)
    if (bytes.size > aiChatMaximumFileAttachmentBytes) {
        throw AiChatDocumentSelectionException(
            sizeBytes = bytes.size.toLong(),
            failure = AiAttachmentTooLargeUserException(
                message = aiImportFileTooLargeMessage(context = context, fileName = pastedText.attachmentFileName),
                cause = null
            )
        )
    }
    return try {
        makeStagedAiChatAttachment(
            context = context,
            fileName = pastedText.attachmentFileName,
            mediaType = canonicalAiChatAttachmentMediaTypeForExtension(
                fileExtension = pastedText.attachmentFileName.substringAfterLast(delimiter = '.')
            ),
            bytes = bytes
        )
    } catch (error: IOException) {
        throw AiChatDocumentSelectionException(sizeBytes = bytes.size.toLong(), failure = error)
    }
}

private fun aiImportInvalidFileMessage(
    context: Context,
    source: AiImportSource,
    files: AiImportSourceInput.Files,
    fileName: String
): String {
    val brandName = source.brandName
    return if (brandName == null) {
        context.getString(R.string.ai_import_other_invalid_file, fileName, files.formats)
    } else {
        context.getString(R.string.ai_import_brand_invalid_file, fileName, brandName, files.formats)
    }
}

private fun aiImportFileTooLargeMessage(context: Context, fileName: String): String {
    return context.getString(R.string.ai_import_file_too_large, fileName, aiChatMaximumFileAttachmentBytes / (1024L * 1024))
}

private fun requireAiChatDocumentDisplayName(context: Context, uri: Uri, textProvider: AiTextProvider): String {
    return queryDisplayName(context = context, uri = uri)
        ?: throw AiAttachmentImportUserException(
            message = textProvider.selectedFileNameUnavailable,
            cause = null
        )
}

private suspend fun makeStagedAiChatDocumentAttachment(
    context: Context,
    uri: Uri,
    displayName: String,
    fileExtension: String,
    textProvider: AiTextProvider
): AiChatAttachment.Binary {
    val canonicalMediaType = canonicalAiChatAttachmentMediaTypeForExtension(fileExtension = fileExtension)
    val stagedFile = stageAiChatDocumentAttachmentFile(
        context = context,
        uri = uri,
        textProvider = textProvider
    )

    return makeAiChatAttachment(
        fileName = displayName,
        mediaType = canonicalMediaType,
        localFilePath = stagedFile.absolutePath,
        sizeBytes = stagedFile.length()
    )
}

/**
 * Drops the staged copies of attachments no turn will send. A copy left behind elsewhere stays in the
 * app cache, which the OS evicts on its own.
 */
fun deleteAiChatAttachmentStagedFiles(attachments: List<AiChatAttachment>) {
    attachments.filterIsInstance<AiChatAttachment.Binary>().forEach { attachment ->
        File(attachment.localFilePath).delete()
    }
}

/** False once the staged copy is gone, as after an identity reset deletes every staged attachment. */
fun isAiChatAttachmentStaged(attachment: AiChatAttachment): Boolean {
    return attachment !is AiChatAttachment.Binary || File(attachment.localFilePath).isFile
}

private fun makeStagedAiChatAttachment(
    context: Context,
    fileName: String,
    mediaType: String,
    bytes: ByteArray
): AiChatAttachment.Binary {
    val stagedFile = AiChatStagedAttachmentStore(context = context).makeFile()
    stagedFile.writeBytes(bytes)
    return makeAiChatAttachment(
        fileName = fileName,
        mediaType = mediaType,
        localFilePath = stagedFile.absolutePath,
        sizeBytes = bytes.size.toLong()
    )
}

private suspend fun stageAiChatDocumentAttachmentFile(
    context: Context,
    uri: Uri,
    textProvider: AiTextProvider
): File {
    val stagedFile = AiChatStagedAttachmentStore(context = context).makeFile()
    var didStage = false
    return try {
        context.contentResolver.openInputStream(uri)?.use { inputStream ->
            stagedFile.outputStream().use { outputStream ->
                copyAiChatDocumentAttachmentBytesBounded(
                    inputStream = inputStream,
                    outputStream = outputStream,
                    textProvider = textProvider
                )
            }
        } ?: throw AiAttachmentImportUserException(
            message = textProvider.selectedFileReadFailed,
            cause = null
        )
        didStage = true
        stagedFile
    } catch (error: SecurityException) {
        throw error
    } catch (error: FileNotFoundException) {
        throw AiAttachmentImportUserException(
            message = textProvider.selectedFileReadFailed,
            cause = error
        )
    } catch (error: IOException) {
        throw AiAttachmentImportUserException(
            message = textProvider.selectedFileReadFailed,
            cause = error
        )
    } finally {
        if (didStage.not()) {
            stagedFile.delete()
        }
    }
}

/** Stops at the file limit so a huge pick fails as too large instead of filling the cache. */
private suspend fun copyAiChatDocumentAttachmentBytesBounded(
    inputStream: InputStream,
    outputStream: OutputStream,
    textProvider: AiTextProvider
) {
    val buffer = ByteArray(documentAttachmentReadBufferBytes)
    var totalBytes = 0L

    while (true) {
        currentCoroutineContext().ensureActive()
        val readCount: Int = inputStream.read(buffer)
        if (readCount == -1) {
            break
        }
        totalBytes += readCount
        if (totalBytes > aiChatMaximumFileAttachmentBytes) {
            throw AiAttachmentTooLargeUserException(
                message = textProvider.attachmentTooLarge,
                cause = null
            )
        }
        outputStream.write(buffer, 0, readCount)
    }

    // The upload endpoint takes only a positive size.
    if (totalBytes == 0L) {
        throw AiAttachmentEmptyUserException(
            message = textProvider.selectedFileEmpty,
            cause = null
        )
    }
}

fun aiChatDocumentPickerMimeTypes(): Array<String> {
    return arrayOf("*/*")
}

private fun queryDisplayName(
    context: Context,
    uri: Uri
): String? {
    val cursor = context.contentResolver.query(
        uri,
        arrayOf(OpenableColumns.DISPLAY_NAME),
        null,
        null,
        null
    ) ?: return null

    cursor.use {
        if (it.moveToFirst().not()) {
            return null
        }

        val columnIndex = it.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (columnIndex == -1) {
            return null
        }

        return it.getString(columnIndex)?.trim()?.ifEmpty { null }
    }
}

private fun resolveMimeType(
    context: Context,
    uri: Uri
): String {
    return context.contentResolver.getType(uri)?.trim()?.ifEmpty { null }
        ?: "application/octet-stream"
}

internal fun Analytics.trackAiFileAttached(origin: AnalyticsFileOrigin, attachment: AiChatAttachment) {
    if (attachment !is AiChatAttachment.Binary) return
    val format = if (attachment.isImage) {
        AnalyticsAttachmentFormat.IMAGE
    } else {
        val extension = resolveFileExtension(fileName = attachment.fileName, mediaType = attachment.mediaType)
        AnalyticsAttachmentFormat.fromExtension(extension = extension.orEmpty())
    }
    track(event = AnalyticsEvent.FileAttached(origin = origin, format = format, sizeBytes = attachment.sizeBytes))
}

private fun resolveFileExtension(fileName: String, mediaType: String): String? {
    val fileNameExtension = fileName.substringAfterLast(delimiter = '.', missingDelimiterValue = "")
        .trim()
        .lowercase()
    if (fileNameExtension.isNotEmpty()) {
        return fileNameExtension
    }

    return fileExtensionFromMimeType(mediaType = mediaType)
}

private fun requireAiChatImageAttachmentSize(
    byteCount: Int,
    textProvider: AiTextProvider
) {
    if (byteCount > aiChatMaximumImageAttachmentBytes) {
        throw AiAttachmentTooLargeUserException(
            message = textProvider.attachmentTooLarge,
            cause = null
        )
    }
}

private fun compressImageUriForAiChatAttachment(
    context: Context,
    uri: Uri,
    textProvider: AiTextProvider
): ByteArray {
    return try {
        val bitmap = decodeScaledBitmapFromUri(
            context = context,
            uri = uri,
            maxSidePixels = imageAttachmentMaxSidePixels
        )
        compressBitmapForAiChatAttachment(
            bitmap = bitmap,
            textProvider = textProvider
        )
    } catch (error: Exception) {
        if (error is AiAttachmentImportUserException) {
            throw error
        }
        throw AiAttachmentImportUserException(
            message = textProvider.selectedImageReadFailed,
            cause = error
        )
    }
}

private fun decodeScaledBitmapFromUri(
    context: Context,
    uri: Uri,
    maxSidePixels: Int
): Bitmap {
    val source = ImageDecoder.createSource(context.contentResolver, uri)
    return ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        val dimensions = scaledDimensions(
            width = info.size.width,
            height = info.size.height,
            maxSidePixels = maxSidePixels
        )
        decoder.setTargetSize(dimensions.width, dimensions.height)
    }
}

private data class ImageDimensions(
    val width: Int,
    val height: Int
)

private fun scaledDimensions(
    width: Int,
    height: Int,
    maxSidePixels: Int
): ImageDimensions {
    require(width > 0 && height > 0) {
        "Image dimensions must be positive."
    }
    val longestSide = maxOf(width, height)
    if (longestSide <= maxSidePixels) {
        return ImageDimensions(width = width, height = height)
    }

    val scale = maxSidePixels.toDouble() / longestSide.toDouble()
    return ImageDimensions(
        width = maxOf(1, kotlin.math.round(width.toDouble() * scale).toInt()),
        height = maxOf(1, kotlin.math.round(height.toDouble() * scale).toInt())
    )
}

private fun compressBitmapForAiChatAttachment(
    bitmap: Bitmap,
    textProvider: AiTextProvider
): ByteArray {
    val bytes = compressBitmapToJpeg(
        bitmap = scaledBitmap(
            bitmap = bitmap,
            maxSidePixels = imageAttachmentMaxSidePixels
        ),
        quality = imageAttachmentCompressionQuality,
        textProvider = textProvider
    )
    if (bytes.size <= aiChatMaximumImageAttachmentBytes) {
        return bytes
    }

    val fallbackBytes = compressBitmapToJpeg(
        bitmap = scaledBitmap(
            bitmap = bitmap,
            maxSidePixels = imageAttachmentFallbackMaxSidePixels
        ),
        quality = imageAttachmentFallbackCompressionQuality,
        textProvider = textProvider
    )
    requireAiChatImageAttachmentSize(
        byteCount = fallbackBytes.size,
        textProvider = textProvider
    )
    return fallbackBytes
}

private fun scaledBitmap(
    bitmap: Bitmap,
    maxSidePixels: Int
): Bitmap {
    val dimensions = scaledDimensions(
        width = bitmap.width,
        height = bitmap.height,
        maxSidePixels = maxSidePixels
    )
    if (dimensions.width == bitmap.width && dimensions.height == bitmap.height) {
        return bitmap
    }

    return Bitmap.createScaledBitmap(
        bitmap,
        dimensions.width,
        dimensions.height,
        true
    )
}

private fun compressBitmapToJpeg(
    bitmap: Bitmap,
    quality: Int,
    textProvider: AiTextProvider
): ByteArray {
    val outputStream = ByteArrayOutputStream()
    val didCompress = bitmap.compress(
        Bitmap.CompressFormat.JPEG,
        quality,
        outputStream
    )
    if (didCompress.not()) {
        throw AiAttachmentEncodeFailedException(
            message = textProvider.capturedPhotoEncodeFailed,
            cause = null
        )
    }

    return outputStream.toByteArray()
}

private fun jpegFileName(fileName: String): String {
    val baseName = fileName.substringBeforeLast(delimiter = '.', missingDelimiterValue = fileName)
        .trim()
        .ifEmpty { "photo" }
    return "$baseName.jpg"
}

private fun requireSupportedAiChatAttachmentExtension(
    fileExtension: String,
    textProvider: AiTextProvider
) {
    val normalizedExtension = fileExtension.trim().lowercase()
    if (aiChatSupportedFileExtensions.contains(normalizedExtension).not()) {
        throw AiAttachmentImportUserException(
            message = textProvider.unsupportedFileType(extension = normalizedExtension),
            cause = null
        )
    }
}

private fun fileExtensionFromMimeType(
    mediaType: String
): String? {
    return MimeTypeMap.getSingleton().getExtensionFromMimeType(mediaType)?.trim()?.lowercase()
}
