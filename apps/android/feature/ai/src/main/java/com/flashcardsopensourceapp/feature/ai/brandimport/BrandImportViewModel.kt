package com.flashcardsopensourceapp.feature.ai.brandimport

import android.content.Context
import android.net.Uri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsChatFileUploadOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFileOrigin
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFilePickerKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsImportSource
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.ai.diagnostics.AiChatDiagnosticsLogger
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiImportSource
import com.flashcardsopensourceapp.data.local.model.ai.AiImportSourceInput
import com.flashcardsopensourceapp.data.local.model.ai.aiChatMaximumUploadedAttachmentsPerMessage
import com.flashcardsopensourceapp.data.local.model.ai.findAiChatAttachmentLimitViolation
import com.flashcardsopensourceapp.feature.ai.AiImport
import com.flashcardsopensourceapp.feature.ai.AiImportOrigin
import com.flashcardsopensourceapp.feature.ai.R
import com.flashcardsopensourceapp.feature.ai.input.AiAttachmentImportUserException
import com.flashcardsopensourceapp.feature.ai.input.AiChatDocumentSelectionException
import com.flashcardsopensourceapp.feature.ai.input.aiChatSelectedUriSize
import com.flashcardsopensourceapp.feature.ai.input.deleteAiChatAttachmentStagedFiles
import com.flashcardsopensourceapp.feature.ai.input.makeAiImportFileAttachmentFromUri
import com.flashcardsopensourceapp.feature.ai.input.makeAiImportPastedTextAttachment
import com.flashcardsopensourceapp.feature.ai.input.stageAiChatSelectedDocument
import com.flashcardsopensourceapp.feature.ai.input.trackAiFileAttached
import com.flashcardsopensourceapp.feature.ai.strings.aiTextProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

fun AiImportSource.analyticsSource(): AnalyticsImportSource = when (this) {
    AiImportSource.QUIZLET -> AnalyticsImportSource.QUIZLET
    AiImportSource.ANKI -> AnalyticsImportSource.ANKI
    AiImportSource.NOJI -> AnalyticsImportSource.NOJI
    AiImportSource.KNOWT -> AnalyticsImportSource.KNOWT
    AiImportSource.REMNOTE -> AnalyticsImportSource.REMNOTE
    AiImportSource.BRAINSCAPE -> AnalyticsImportSource.BRAINSCAPE
    AiImportSource.STUDYSMARTER -> AnalyticsImportSource.STUDYSMARTER
    AiImportSource.CRAM -> AnalyticsImportSource.CRAM
    AiImportSource.MOCHI -> AnalyticsImportSource.MOCHI
    AiImportSource.SUPERMEMO -> AnalyticsImportSource.SUPERMEMO
    AiImportSource.ANKIAPP -> AnalyticsImportSource.ANKIAPP
    AiImportSource.GIZMO -> AnalyticsImportSource.GIZMO
    AiImportSource.OTHER -> AnalyticsImportSource.OTHER
}

internal data class BrandImportFile(val uri: Uri, val attachment: AiChatAttachment.Binary)

internal data class BrandImportUiState(
    val origin: AiImportOrigin?,
    val files: List<BrandImportFile>,
    val pastedText: String,
    val isPreparing: Boolean,
    val isPickerOpen: Boolean,
    val isCheckingFiles: Boolean,
    val isStarting: Boolean,
    val errorMessage: String?
) {
    val isBusy: Boolean
        get() = isPreparing || isPickerOpen || isCheckingFiles || isStarting
    val uploadCount: Int = files.size + if (pastedText.isBlank()) 0 else 1
    val canChooseFiles: Boolean
        get() = origin != null && !isBusy && uploadCount < aiChatMaximumUploadedAttachmentsPerMessage
    val canStart: Boolean
        get() = origin != null && !isBusy && uploadCount in 1..aiChatMaximumUploadedAttachmentsPerMessage
}

class BrandImportViewModel(
    private val applicationContext: Context,
    val source: AiImportSource,
    private val analytics: Analytics,
    captureImportOrigin: suspend () -> AiImportOrigin?
) : ViewModel() {
    private val fileOrigin = AnalyticsFileOrigin.Import(source.analyticsSource())
    private val uiStateMutable = MutableStateFlow(
        BrandImportUiState(
            origin = null,
            files = emptyList(),
            pastedText = "",
            isPreparing = true,
            isPickerOpen = false,
            isCheckingFiles = false,
            isStarting = false,
            errorMessage = null
        )
    )
    internal val uiState: StateFlow<BrandImportUiState> = uiStateMutable.asStateFlow()

    init {
        viewModelScope.launch {
            val origin = captureImportOrigin()
            uiStateMutable.value = uiStateMutable.value.copy(
                origin = origin,
                isPreparing = false,
                errorMessage = uiStateMutable.value.errorMessage ?: if (origin == null) {
                    applicationContext.getString(R.string.ai_import_workspace_unavailable)
                } else {
                    null
                }
            )
        }
    }

    internal fun beginFilePicker(): Boolean {
        val state = uiStateMutable.value
        if (!state.canChooseFiles) {
            return false
        }

        uiStateMutable.value = state.copy(isPickerOpen = true, errorMessage = null)
        return true
    }

    internal fun onFilePickerOpened() {
        analytics.track(
            event = AnalyticsEvent.FilePickerOpened(origin = fileOrigin, kind = AnalyticsFilePickerKind.DOCUMENT)
        )
    }

    internal fun onFilePickerUnavailable() {
        uiStateMutable.value = uiStateMutable.value.copy(
            isPickerOpen = false,
            errorMessage = applicationContext.getString(R.string.ai_import_picker_unavailable)
        )
    }

    internal fun onFilePickerResult(uris: List<Uri>) {
        val state = uiStateMutable.value
        if (state.isPickerOpen.not()) {
            if (uris.isNotEmpty()) {
                showError(message = applicationContext.getString(R.string.ai_import_choose_files_again))
            }
            return
        }

        uiStateMutable.value = state.copy(isPickerOpen = false)
        stageFiles(uris = uris)
    }

    internal fun onFilesDropped(uris: List<Uri>): Job? {
        return stageFiles(uris = uris)
    }

    internal fun updatePastedText(text: String) {
        val state = uiStateMutable.value
        if (state.isBusy || source.input !is AiImportSourceInput.PastedText) {
            return
        }
        val updated = state.copy(pastedText = text, errorMessage = null)
        uiStateMutable.value = if (updated.uploadCount > aiChatMaximumUploadedAttachmentsPerMessage) {
            updated.copy(errorMessage = tooManyFilesMessage())
        } else {
            updated
        }
    }

    private fun stageFiles(uris: List<Uri>): Job? {
        val state = uiStateMutable.value
        if (state.origin == null || state.isBusy) return null
        val existingUris = state.files.map { file -> file.uri }.toSet()
        val newUris = uris.distinct().filterNot(existingUris::contains)
        if (newUris.isEmpty()) {
            return null
        }

        if (state.uploadCount + newUris.size > aiChatMaximumUploadedAttachmentsPerMessage) {
            showError(message = tooManyFilesMessage())
            viewModelScope.launch(Dispatchers.IO) {
                for (uri in newUris) {
                    reportSelectionFailure(sizeBytes = aiChatSelectedUriSize(context = applicationContext, uri = uri))
                }
            }
            return null
        }

        uiStateMutable.value = state.copy(isCheckingFiles = true, errorMessage = null)
        return viewModelScope.launch {
            val stagedFiles = mutableListOf<BrandImportFile>()
            try {
                val textProvider = aiTextProvider(context = applicationContext)
                withContext(Dispatchers.IO) {
                    for (uri in newUris) {
                        ensureActive()
                        val attachment = stageAiChatSelectedDocument(context = applicationContext, uri = uri) {
                            makeAiImportFileAttachmentFromUri(
                                context = applicationContext,
                                uri = uri,
                                textProvider = textProvider
                            )
                        }
                        stagedFiles.add(BrandImportFile(uri = uri, attachment = attachment))
                        val violation = findAiChatAttachmentLimitViolation(
                            pendingAttachments = (state.files + stagedFiles).map(BrandImportFile::attachment)
                        )
                        if (violation != null) {
                            throw AiChatDocumentSelectionException(
                                sizeBytes = attachment.sizeBytes,
                                failure = AiAttachmentImportUserException(
                                    message = textProvider.attachmentLimitAlert(violation = violation).message,
                                    cause = null
                                )
                            )
                        }
                    }
                }
                uiStateMutable.value = uiStateMutable.value.copy(
                    files = state.files + stagedFiles,
                    isCheckingFiles = false
                )
                for (file in stagedFiles) {
                    analytics.trackAiFileAttached(origin = fileOrigin, attachment = file.attachment)
                }
            } catch (error: CancellationException) {
                deleteAiChatAttachmentStagedFiles(attachments = stagedFiles.map(BrandImportFile::attachment))
                throw error
            } catch (error: Exception) {
                deleteAiChatAttachmentStagedFiles(attachments = stagedFiles.map(BrandImportFile::attachment))
                uiStateMutable.value = state.copy(errorMessage = selectionFailureMessage(error = error))
            }
        }
    }

    private fun tooManyFilesMessage(): String {
        return applicationContext.getString(R.string.ai_import_too_many_files, aiChatMaximumUploadedAttachmentsPerMessage)
    }

    private fun showError(message: String) {
        uiStateMutable.value = uiStateMutable.value.copy(errorMessage = message)
    }

    internal fun removeFile(file: BrandImportFile) {
        val state = uiStateMutable.value
        if (state.isBusy) {
            return
        }

        uiStateMutable.value = state.copy(files = state.files - file, errorMessage = null)
        deleteAiChatAttachmentStagedFiles(attachments = listOf(file.attachment))
    }

    internal suspend fun takeImport(message: String): AiImport? {
        val state = uiStateMutable.value
        if (!state.canStart) {
            return null
        }
        uiStateMutable.value = state.copy(isStarting = true, errorMessage = null)
        analytics.track(event = AnalyticsEvent.ImportStarted(source = fileOrigin.source, fileCount = state.uploadCount))
        val attachments = state.files.map(BrandImportFile::attachment)
        var stagedText: AiChatAttachment.Binary? = null
        try {
            val input = source.input
            if (input is AiImportSourceInput.PastedText && state.pastedText.isNotBlank()) {
                withContext(Dispatchers.IO) {
                    stagedText = makeAiImportPastedTextAttachment(
                        context = applicationContext,
                        text = state.pastedText,
                        pastedText = input
                    )
                }
            }
        } catch (error: CancellationException) {
            deleteAiChatAttachmentStagedFiles(attachments = listOfNotNull(stagedText))
            uiStateMutable.value = state
            throw error
        } catch (error: Exception) {
            uiStateMutable.value = state.copy(errorMessage = selectionFailureMessage(error = error))
            return null
        }
        stagedText?.let { attachment ->
            analytics.trackAiFileAttached(origin = fileOrigin, attachment = attachment)
        }
        uiStateMutable.value = uiStateMutable.value.copy(files = emptyList(), pastedText = "")
        return AiImport(message = message, attachments = attachments + listOfNotNull(stagedText))
    }

    private fun selectionFailureMessage(error: Exception): String {
        val selection = error as? AiChatDocumentSelectionException
        val failure = selection?.failure ?: error
        reportSelectionFailure(sizeBytes = selection?.sizeBytes)
        if (failure !is AiAttachmentImportUserException && failure !is SecurityException) {
            AiChatDiagnosticsLogger.error(
                event = "anki_import_staging_failed",
                fields = listOf("sourceId" to source.id),
                throwable = failure
            )
        }
        return (failure as? AiAttachmentImportUserException)?.message
            ?: applicationContext.getString(R.string.ai_selected_file_read_failed)
    }

    private fun reportSelectionFailure(sizeBytes: Long?) {
        analytics.track(
            event = AnalyticsEvent.ChatFileUploadAttempted(
                outcome = AnalyticsChatFileUploadOutcome.SELECTION_FAILED,
                sizeBytes = sizeBytes,
                screen = AnalyticsSurface.LIBRARY_IMPORT_SOURCE
            )
        )
    }

    override fun onCleared() {
        deleteAiChatAttachmentStagedFiles(attachments = uiStateMutable.value.files.map(BrandImportFile::attachment))
    }
}

fun createBrandImportViewModelFactory(
    applicationContext: Context,
    source: AiImportSource,
    analytics: Analytics,
    captureImportOrigin: suspend () -> AiImportOrigin?
): ViewModelProvider.Factory {
    return viewModelFactory {
        initializer {
            BrandImportViewModel(
                applicationContext = applicationContext,
                source = source,
                analytics = analytics,
                captureImportOrigin = captureImportOrigin
            )
        }
    }
}
