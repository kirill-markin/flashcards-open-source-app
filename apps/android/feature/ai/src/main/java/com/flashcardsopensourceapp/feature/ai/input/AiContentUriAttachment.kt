package com.flashcardsopensourceapp.feature.ai.input

import android.content.Context
import android.net.Uri
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.feature.ai.runtime.errors.AiAlertState
import com.flashcardsopensourceapp.feature.ai.strings.AiTextProvider
import com.flashcardsopensourceapp.feature.settings.access.AccessCapability

class AiAttachmentImport internal constructor(
    internal val draftKey: String?,
    internal val items: List<AiAttachmentImportItem>,
    internal val photoEvents: AiPhotoPickerEvents?
)

internal class AiPhotoPickerEvents(
    val onAttached: () -> Unit,
    val onFailure: (Throwable) -> Unit
)

internal class AiAttachmentImportItem(
    val sizeBytes: () -> Long?,
    val stage: suspend () -> AiChatAttachment
)

internal fun aiChatDocumentImport(
    context: Context,
    uri: Uri,
    textProvider: AiTextProvider
): suspend () -> AiChatAttachment {
    val applicationContext = context.applicationContext
    return {
        stageAiChatSelectedDocument(context = applicationContext, uri = uri) {
            makeAiChatDocumentAttachmentFromUri(
                context = applicationContext,
                uri = uri,
                textProvider = textProvider
            )
        }
    }
}

private fun attachAiChatContentUri(
    context: Context,
    uri: Uri,
    textProvider: AiTextProvider,
    onAddPendingAttachment: (AiChatAttachment) -> Unit,
    onImportPendingAttachment: (suspend () -> AiChatAttachment) -> Unit,
    onShowAlert: (AiAlertState) -> Unit
) {
    if (isAiChatImageContentUri(context = context, uri = uri)) {
        addAiChatImageAttachmentFromUri(
            context = context,
            uri = uri,
            textProvider = textProvider,
            onAddPendingAttachment = onAddPendingAttachment,
            onShowAlert = onShowAlert
        )
        return
    }

    onImportPendingAttachment(aiChatDocumentImport(context = context, uri = uri, textProvider = textProvider))
}

// Paste and drop read images before handing the drag permissions to document staging.
internal fun attachAiChatContentUris(
    context: Context,
    uris: List<Uri>,
    textProvider: AiTextProvider,
    onAddPendingAttachment: (AiChatAttachment) -> Unit,
    onImportPendingAttachment: (suspend () -> AiChatAttachment) -> Unit,
    onShowAlert: (AiAlertState) -> Unit
) {
    val (imageUris, documentUris) = uris.partition { uri ->
        isAiChatImageContentUri(context = context, uri = uri)
    }
    (imageUris + documentUris).forEach { uri ->
        attachAiChatContentUri(
            context = context,
            uri = uri,
            textProvider = textProvider,
            onAddPendingAttachment = onAddPendingAttachment,
            onImportPendingAttachment = onImportPendingAttachment,
            onShowAlert = onShowAlert
        )
    }
}

/** The same type the image path checks, so an image routed there is never refused there. */
internal fun isAiChatImageContentUri(context: Context, uri: Uri): Boolean {
    return context.contentResolver.getType(uri)?.trim()?.startsWith(prefix = "image/") == true
}

private fun addAiChatImageAttachmentFromUri(
    context: Context,
    uri: Uri,
    textProvider: AiTextProvider,
    onAddPendingAttachment: (AiChatAttachment) -> Unit,
    onShowAlert: (AiAlertState) -> Unit
) {
    try {
        onAddPendingAttachment(
            makeAiChatImageAttachmentFromUri(
                context = context,
                uri = uri,
                textProvider = textProvider
            )
        )
    } catch (error: Exception) {
        onShowAlert(
            aiAttachmentImportAlert(
                capability = AccessCapability.PHOTOS,
                error = error,
                textProvider = textProvider
            )
        )
    }
}
