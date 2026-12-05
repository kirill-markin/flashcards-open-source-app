package com.flashcardsopensourceapp.feature.settings.cloud.postAuth

import com.flashcardsopensourceapp.feature.settings.workspace.current.CurrentWorkspaceItemUiState

enum class CloudPostAuthMode {
    IDLE,
    READY_TO_AUTO_LINK,
    CHOOSE_WORKSPACE,
    PROCESSING,
    FAILED
}

data class CloudPostAuthUiState(
    val mode: CloudPostAuthMode,
    val verifiedEmail: String?,
    val isGuestUpgrade: Boolean,
    val isGuestLocalRecovery: Boolean,
    val workspaces: List<CurrentWorkspaceItemUiState>,
    val pendingWorkspaceTitle: String?,
    val processingTitle: String,
    val processingMessage: String,
    val errorMessage: String,
    val errorTechnicalDetails: String?,
    val errorTechnicalDetailsReportId: String?,
    val canRetry: Boolean,
    val canLogout: Boolean,
    val failureActionLabel: String,
    val completionToken: Long?,
    val needsGuestUpgradeReselection: Boolean,
    val boundSourceRecoveryMessage: String? = null,
    val canOpenLocalCards: Boolean = false,
    val requiresFreshSignIn: Boolean = false
)
