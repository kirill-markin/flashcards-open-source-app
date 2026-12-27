package com.flashcardsopensourceapp.feature.settings.workspace.importing

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsAttachmentFormat
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFileOrigin
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsFilePickerKind
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsImportSource
import com.flashcardsopensourceapp.core.ui.AppTechnicalErrorController
import com.flashcardsopensourceapp.core.ui.makeAppTechnicalError
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportConfirmResult
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportPreview
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsStringResolver
import com.flashcardsopensourceapp.feature.settings.cloud.expectedWorkspacePackageImportCloudFailureMessage
import com.flashcardsopensourceapp.feature.settings.createSettingsStringResolver
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

private data class WorkspaceImportPreviewIdentity(
    val activeWorkspaceId: String,
    val installationId: String
)

private data class WorkspaceImportDraftState(
    val selectedFile: WorkspaceImportSelectedFile?,
    val preview: WorkspacePackageImportPreview?,
    val previewIdentity: WorkspaceImportPreviewIdentity?,
    val addImportTagOverride: Boolean?,
    val importTag: String,
    val removedTags: Set<String>,
    val isPreviewing: Boolean,
    val isImporting: Boolean,
    val errorMessage: String,
    val successMessage: String
) {
    val addImportTag: Boolean
        get() = addImportTagOverride ?: preview?.defaultOptions?.addImportTag ?: true
}

class WorkspaceImportViewModel(
    private val analytics: Analytics,
    private val cloudAccountRepository: CloudAccountRepository,
    private val technicalErrorController: AppTechnicalErrorController,
    private val strings: SettingsStringResolver,
    private val currentTimeMillis: () -> Long,
    private val newImportId: () -> String
) : ViewModel() {
    private val cloudSettingsState: StateFlow<CloudSettings> = cloudAccountRepository.observeCloudSettings().stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = CloudSettings(
            installationId = "",
            cloudState = CloudAccountState.DISCONNECTED,
            linkedUserId = null,
            linkedWorkspaceId = null,
            linkedEmail = null,
            activeWorkspaceId = null,
            updatedAtMillis = 0L
        )
    )
    private val draftState = MutableStateFlow(
        value = WorkspaceImportDraftState(
            selectedFile = null,
            preview = null,
            previewIdentity = null,
            addImportTagOverride = null,
            importTag = "",
            removedTags = emptySet(),
            isPreviewing = false,
            isImporting = false,
            errorMessage = "",
            successMessage = ""
        )
    )
    private val isConfirmImportRunning = AtomicBoolean(false)
    private val latestPreviewRequestId = AtomicLong(0L)

    val uiState: StateFlow<WorkspaceImportUiState> = combine(
        cloudSettingsState,
        draftState
    ) { cloudSettings, draft ->
        val currentIdentity: WorkspaceImportPreviewIdentity? = makePreviewIdentity(cloudSettings = cloudSettings)
        val isPreviewCurrent: Boolean = draft.preview != null &&
            draft.selectedFile != null &&
            draft.previewIdentity == currentIdentity
        WorkspaceImportUiState(
            selectedFileName = if (isPreviewCurrent) {
                draft.selectedFile.fileName
            } else {
                null
            },
            preview = if (isPreviewCurrent) draft.preview else null,
            addImportTag = draft.addImportTag,
            importTag = draft.importTag,
            removedTags = draft.removedTags,
            isPreviewing = draft.isPreviewing,
            isImporting = draft.isImporting,
            availabilityMessage = workspaceImportAvailabilityMessage(
                cloudSettings = cloudSettings,
                strings = strings
            ),
            errorMessage = draft.errorMessage,
            successMessage = draft.successMessage
        )
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = WorkspaceImportUiState(
            selectedFileName = null,
            preview = null,
            addImportTag = true,
            importTag = "",
            removedTags = emptySet(),
            isPreviewing = false,
            isImporting = false,
            availabilityMessage = strings.get(R.string.settings_import_cloud_required),
            errorMessage = "",
            successMessage = ""
        )
    )

    internal fun onFilePickerOpened() {
        analytics.track(
            event = AnalyticsEvent.FilePickerOpened(
                origin = AnalyticsFileOrigin.Import(AnalyticsImportSource.NIBOMO),
                kind = AnalyticsFilePickerKind.DOCUMENT
            )
        )
    }

    internal fun selectFile(readFile: suspend () -> WorkspaceImportSelectedFile): Job? {
        val state = draftState.value
        if (state.isPreviewing || state.isImporting) return null
        val previewRequestId = beginPreviewRequest()
        return viewModelScope.launch {
            try {
                val file = readFile()
                previewSelectedFile(previewRequestId = previewRequestId, selectedFile = file)
            } catch (error: WorkspaceImportUserException) {
                showSelectedFileError(
                    previewRequestId = previewRequestId,
                    message = requireNotNull(error.message)
                )
            }
        }
    }

    internal fun reportFileSelectionError(message: String) {
        draftState.update { state -> state.copy(errorMessage = message, successMessage = "") }
    }

    fun beginPreviewRequest(): Long {
        val previewRequestId: Long = latestPreviewRequestId.incrementAndGet()
        draftState.update { state ->
            state.copy(
                isPreviewing = true,
                errorMessage = "",
                successMessage = ""
            )
        }
        return previewRequestId
    }

    internal fun previewSelectedFile(selectedFile: WorkspaceImportSelectedFile) {
        val previewRequestId: Long = beginPreviewRequest()
        previewSelectedFile(
            previewRequestId = previewRequestId,
            selectedFile = selectedFile
        )
    }

    internal fun previewSelectedFile(
        previewRequestId: Long,
        selectedFile: WorkspaceImportSelectedFile
    ) {
        viewModelScope.launch {
            previewSelectedFileAsync(
                previewRequestId = previewRequestId,
                selectedFile = selectedFile
            )
        }
    }

    private suspend fun previewSelectedFileAsync(
        previewRequestId: Long,
        selectedFile: WorkspaceImportSelectedFile
    ) {
        val previewIdentity: WorkspaceImportPreviewIdentity? = makePreviewIdentity(cloudSettings = cloudSettingsState.value)
        if (isCurrentPreviewRequest(previewRequestId = previewRequestId).not()) {
            return
        }
        if (previewIdentity == null) {
            showSelectedFileError(
                previewRequestId = previewRequestId,
                message = workspaceImportAvailabilityMessage(
                    cloudSettings = cloudSettingsState.value,
                    strings = strings
                )
            )
            return
        }

        try {
            val preview: WorkspacePackageImportPreview = cloudAccountRepository.previewCurrentWorkspacePackageImport(
                packageBytes = selectedFile.packageBytes.copyOf()
            )
            updateDraftStateForPreviewRequest(previewRequestId = previewRequestId) { state ->
                state.copy(
                    selectedFile = selectedFile,
                    preview = preview,
                    previewIdentity = previewIdentity,
                    importTag = preview.defaultOptions.suggestedImportTag,
                    removedTags = preview.defaultOptions.removedTags.toSet(),
                    isPreviewing = false,
                    errorMessage = "",
                    successMessage = ""
                )
            }
            if (
                isCurrentPreviewRequest(previewRequestId = previewRequestId) &&
                previewIdentity == makePreviewIdentity(cloudSettings = cloudSettingsState.value)
            ) {
                analytics.track(
                    event = AnalyticsEvent.FileAttached(
                        origin = AnalyticsFileOrigin.Import(AnalyticsImportSource.NIBOMO),
                        format = AnalyticsAttachmentFormat.NIBOMO,
                        sizeBytes = selectedFile.packageBytes.size.toLong()
                    )
                )
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: SyncBlockedException) {
            showSelectedFileError(
                previewRequestId = previewRequestId,
                message = strings.get(R.string.settings_account_status_sync_blocked_body)
            )
        } catch (error: Exception) {
            handlePreviewImportFailure(
                error = error,
                fallbackMessage = strings.get(R.string.settings_import_preview_failed),
                previewRequestId = previewRequestId
            )
        }
    }

    fun showSelectedFileError(
        previewRequestId: Long,
        message: String
    ) {
        updateDraftStateForPreviewRequest(previewRequestId = previewRequestId) { state ->
            state.copy(
                isPreviewing = false,
                errorMessage = message,
                successMessage = ""
            )
        }
    }

    fun updateAddImportTag(isEnabled: Boolean) {
        draftState.update { state ->
            state.copy(
                addImportTagOverride = isEnabled,
                errorMessage = "",
                successMessage = ""
            )
        }
    }

    fun updateImportTag(importTag: String) {
        draftState.update { state ->
            state.copy(
                importTag = importTag,
                errorMessage = "",
                successMessage = ""
            )
        }
    }

    fun toggleTag(tag: String) {
        val preview: WorkspacePackageImportPreview = requireNotNull(uiState.value.preview) {
            "Workspace package import tag toggles require a current preview."
        }
        require(preview.tagCounts.any { tagCount -> tagCount.tag == tag }) {
            "Workspace package import tag toggle requires an existing preview tag."
        }
        draftState.update { state ->
            val nextRemovedTags: Set<String> = if (state.removedTags.contains(tag)) {
                state.removedTags - tag
            } else {
                state.removedTags + tag
            }
            state.copy(
                removedTags = nextRemovedTags,
                errorMessage = "",
                successMessage = ""
            )
        }
    }

    fun confirmImport() {
        if (isConfirmImportRunning.compareAndSet(false, true).not()) {
            return
        }
        viewModelScope.launch {
            try {
                confirmImportAsync()
            } finally {
                isConfirmImportRunning.set(false)
            }
        }
    }

    private suspend fun confirmImportAsync() {
        val currentCloudSettings: CloudSettings = cloudSettingsState.value
        val currentDraftState: WorkspaceImportDraftState = draftState.value
        if (currentDraftState.isPreviewing) return
        val currentIdentity: WorkspaceImportPreviewIdentity? = makePreviewIdentity(cloudSettings = currentCloudSettings)
        val isPreviewCurrent: Boolean = currentDraftState.preview != null &&
            currentDraftState.selectedFile != null &&
            currentDraftState.previewIdentity == currentIdentity
        val selectedFile: WorkspaceImportSelectedFile = currentDraftState.selectedFile ?: run {
            draftState.update { state ->
                state.copy(errorMessage = strings.get(R.string.settings_import_preview_required))
            }
            return
        }
        val currentPreview: WorkspacePackageImportPreview? = if (isPreviewCurrent) {
            currentDraftState.preview
        } else {
            null
        }
        val preview: WorkspacePackageImportPreview = currentPreview ?: run {
            draftState.update { state ->
                state.copy(errorMessage = strings.get(R.string.settings_import_preview_required))
            }
            return
        }
        val availabilityMessage: String = workspaceImportAvailabilityMessage(
            cloudSettings = currentCloudSettings,
            strings = strings
        )
        if (availabilityMessage.isNotEmpty()) {
            draftState.update { state ->
                state.copy(
                    preview = null,
                    selectedFile = null,
                    previewIdentity = null,
                    importTag = "",
                    errorMessage = availabilityMessage,
                    successMessage = ""
                )
            }
            return
        }

        val importedAtMillis: Long = currentTimeMillis()
        val importId: String = newImportId().trim().lowercase(Locale.US)
        val options = try {
            makeWorkspaceImportConfirmOptions(
                preview = preview,
                addImportTag = currentDraftState.addImportTag,
                importTag = currentDraftState.importTag,
                removedTags = currentDraftState.removedTags,
                importedAtMillis = importedAtMillis,
                importId = importId,
                missingImportTagMessage = strings.get(R.string.settings_import_missing_import_tag)
            )
        } catch (error: WorkspaceImportUserException) {
            draftState.update { state ->
                state.copy(
                    errorMessage = error.message ?: strings.get(R.string.settings_import_confirm_failed),
                    successMessage = ""
                )
            }
            return
        }

        draftState.update { state ->
            state.copy(
                isImporting = true,
                errorMessage = "",
                successMessage = ""
            )
        }

        analytics.track(event = AnalyticsEvent.ImportStarted(source = AnalyticsImportSource.NIBOMO, fileCount = 1))
        try {
            val result: WorkspacePackageImportConfirmResult = cloudAccountRepository.confirmCurrentWorkspacePackageImport(
                fileName = selectedFile.fileName,
                packageBytes = selectedFile.packageBytes.copyOf(),
                options = options
            )
            draftState.update { state ->
                state.copy(
                    selectedFile = null,
                    preview = null,
                    previewIdentity = null,
                    addImportTagOverride = null,
                    importTag = "",
                    removedTags = emptySet(),
                    isImporting = false,
                    errorMessage = "",
                    successMessage = workspaceImportSuccessMessage(
                        summary = result.summary,
                        strings = strings
                    )
                )
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: SyncBlockedException) {
            draftState.update { state ->
                state.copy(
                    isImporting = false,
                    errorMessage = strings.get(R.string.settings_account_status_sync_blocked_body),
                    successMessage = ""
                )
            }
        } catch (error: Exception) {
            handleImportFailure(
                error = error,
                fallbackMessage = strings.get(R.string.settings_import_confirm_failed),
                isPreviewing = false
            )
        }
    }

    fun clearErrorMessage() {
        draftState.update { state ->
            state.copy(errorMessage = "")
        }
    }

    private fun handlePreviewImportFailure(
        error: Exception,
        fallbackMessage: String,
        previewRequestId: Long
    ) {
        val expectedErrorMessage: String? = expectedWorkspacePackageImportCloudFailureMessage(
            error = error,
            fallbackMessage = fallbackMessage
        )
        var didHandleCurrentRequest = false
        updateDraftStateForPreviewRequest(previewRequestId = previewRequestId) { state ->
            didHandleCurrentRequest = true
            state.copy(
                isPreviewing = false,
                errorMessage = expectedErrorMessage ?: fallbackMessage,
                successMessage = ""
            )
        }
        if (didHandleCurrentRequest && expectedErrorMessage == null) {
            technicalErrorController.showTechnicalError(
                error = makeAppTechnicalError(
                    title = strings.get(R.string.settings_technical_error_title),
                    message = fallbackMessage,
                    throwable = error
                ),
                throwable = error
            )
        }
    }

    private fun handleImportFailure(
        error: Exception,
        fallbackMessage: String,
        isPreviewing: Boolean
    ) {
        val expectedErrorMessage: String? = expectedWorkspacePackageImportCloudFailureMessage(
            error = error,
            fallbackMessage = fallbackMessage
        )
        draftState.update { state ->
            state.copy(
                selectedFile = if (isPreviewing) null else state.selectedFile,
                preview = if (isPreviewing) null else state.preview,
                previewIdentity = if (isPreviewing) null else state.previewIdentity,
                importTag = if (isPreviewing) "" else state.importTag,
                isPreviewing = false,
                isImporting = false,
                errorMessage = expectedErrorMessage ?: fallbackMessage,
                successMessage = ""
            )
        }
        if (expectedErrorMessage == null) {
            technicalErrorController.showTechnicalError(
                error = makeAppTechnicalError(
                    title = strings.get(R.string.settings_technical_error_title),
                    message = fallbackMessage,
                    throwable = error
                ),
                throwable = error
            )
        }
    }

    private fun updateDraftStateForPreviewRequest(
        previewRequestId: Long,
        transform: (WorkspaceImportDraftState) -> WorkspaceImportDraftState
    ) {
        draftState.update { state ->
            if (isCurrentPreviewRequest(previewRequestId = previewRequestId)) {
                transform(state)
            } else {
                state
            }
        }
    }

    private fun isCurrentPreviewRequest(previewRequestId: Long): Boolean {
        return latestPreviewRequestId.get() == previewRequestId
    }
}

private fun makePreviewIdentity(cloudSettings: CloudSettings): WorkspaceImportPreviewIdentity? {
    if (cloudSettings.cloudState != CloudAccountState.LINKED) {
        return null
    }
    val activeWorkspaceId: String = cloudSettings.activeWorkspaceId?.trim()?.ifEmpty { null } ?: return null
    val installationId: String = cloudSettings.installationId.trim().ifEmpty { null } ?: return null
    return WorkspaceImportPreviewIdentity(
        activeWorkspaceId = activeWorkspaceId,
        installationId = installationId
    )
}

private fun workspaceImportAvailabilityMessage(
    cloudSettings: CloudSettings,
    strings: SettingsStringResolver
): String {
    if (cloudSettings.cloudState != CloudAccountState.LINKED) {
        return strings.get(R.string.settings_import_cloud_required)
    }
    if (cloudSettings.activeWorkspaceId?.trim().isNullOrEmpty()) {
        return strings.get(R.string.settings_import_workspace_unavailable)
    }
    return ""
}

fun createWorkspaceImportViewModelFactory(
    analytics: Analytics,
    cloudAccountRepository: CloudAccountRepository,
    technicalErrorController: AppTechnicalErrorController,
    applicationContext: Context
): ViewModelProvider.Factory {
    return viewModelFactory {
        initializer {
            WorkspaceImportViewModel(
                analytics = analytics,
                cloudAccountRepository = cloudAccountRepository,
                technicalErrorController = technicalErrorController,
                strings = createSettingsStringResolver(context = applicationContext),
                currentTimeMillis = System::currentTimeMillis,
                newImportId = {
                    UUID.randomUUID().toString().lowercase(Locale.US)
                }
            )
        }
    }
}
