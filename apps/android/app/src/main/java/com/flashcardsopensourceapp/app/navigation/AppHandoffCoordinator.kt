package com.flashcardsopensourceapp.app.navigation

import com.flashcardsopensourceapp.app.notifications.AppNotificationTapRequest
import com.flashcardsopensourceapp.app.widget.ReviewWidgetTapRequest
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.LocalGuestWorkspaceMigration
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeScope
import com.flashcardsopensourceapp.feature.ai.AiEntryPrefill
import com.flashcardsopensourceapp.feature.ai.AiImport
import com.flashcardsopensourceapp.feature.ai.AiImportOrigin
import com.flashcardsopensourceapp.feature.ai.input.deleteAiChatAttachmentStagedFiles
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

internal sealed interface AiEntryPrefillRequest {
    val requestId: Long

    data class CreateCard(
        override val requestId: Long,
        val prefill: AiEntryPrefill.CreateCard,
        val destinationEntryId: String,
        val origin: CreateCardAiPrefillOrigin
    ) : AiEntryPrefillRequest

    data class CatalogDeck(
        override val requestId: Long,
        val prefill: AiEntryPrefill.CatalogDeck,
        val origin: AiPrefillWorkspace
    ) : AiEntryPrefillRequest
}

internal data class CreateCardAiPrefillOrigin(
    val workspace: AiPrefillWorkspace,
    val previousGuestMigration: LocalGuestWorkspaceMigration?
) {
    fun matches(current: CloudSettings, guestMigration: LocalGuestWorkspaceMigration?): Boolean {
        val currentWorkspace = current.aiPrefillWorkspace() ?: return false
        if (workspace == currentWorkspace) return true
        if (workspace.cloudState != CloudAccountState.DISCONNECTED) return false

        val newGuestMigration = guestMigration.takeUnless { it === previousGuestMigration }
        if (currentWorkspace.cloudState == CloudAccountState.DISCONNECTED) {
            // Reconciliation can publish the migrated workspace before the guest owner is committed.
            return workspace.installationId == currentWorkspace.installationId &&
                workspace.linkedUserId == null &&
                currentWorkspace.linkedUserId == null &&
                newGuestMigration?.sourceWorkspaceId == workspace.workspaceId &&
                newGuestMigration.guestWorkspaceId == currentWorkspace.workspaceId
        }
        return currentWorkspace.linkedUserId != null && workspace.matches(currentWorkspace, newGuestMigration)
    }
}

internal data class AiPrefillWorkspace(
    val installationId: String,
    val workspaceId: String,
    val cloudState: CloudAccountState,
    val linkedUserId: String?
) {
    fun matches(current: AiPrefillWorkspace, guestMigration: LocalGuestWorkspaceMigration?): Boolean {
        if (this == current) {
            return true
        }
        if (installationId != current.installationId || current.cloudState != CloudAccountState.GUEST) {
            return false
        }

        // Accepting consent can bind a local guest to a cloud workspace in the same installation.
        return when (cloudState) {
            CloudAccountState.DISCONNECTED ->
                linkedUserId == null && (
                    workspaceId == current.workspaceId ||
                        (guestMigration?.sourceWorkspaceId == workspaceId &&
                            guestMigration.guestWorkspaceId == current.workspaceId &&
                            guestMigration.guestUserId == current.linkedUserId)
                    )
            CloudAccountState.GUEST -> workspaceId == current.workspaceId && linkedUserId == null
            CloudAccountState.LINKED, CloudAccountState.LINKING_READY -> false
        }
    }
}

internal fun CloudSettings.aiPrefillWorkspace(): AiPrefillWorkspace? {
    val workspaceId = activeWorkspaceId ?: return null
    return AiPrefillWorkspace(
        installationId = installationId,
        workspaceId = workspaceId,
        cloudState = cloudState,
        linkedUserId = linkedUserId
    )
}

data class AiCardHandoffRequest(
    val requestId: Long,
    val cardId: String,
    val frontText: String,
    val backText: String,
    val tags: List<String>
)

data class AiImportRequest(
    val requestId: Long,
    val aiImport: AiImport,
    val origin: AiImportOrigin
)

data class CardEditorRequest(
    val requestId: Long,
    val cardId: String?
)

data class ReviewFilterRequest(
    val requestId: Long,
    val reviewFilter: ReviewFilter,
    val studyOrigin: RecentTagBadgeScope?
)

enum class ProgressNavigationTarget {
    STREAK,
    LEADERBOARD
}

data class ProgressNavigationRequest(
    val requestId: Long,
    val target: ProgressNavigationTarget
)

data class AppNotificationTapHandoffRequest(
    val requestId: Long,
    val request: AppNotificationTapRequest
)

data class ReviewWidgetTapHandoffRequest(
    val requestId: Long,
    val request: ReviewWidgetTapRequest
)

enum class LibraryNavigationTarget {
    DECKS,
    TAGS,
    CATALOG
}

data class LibraryNavigationRequest(
    val requestId: Long,
    val target: LibraryNavigationTarget
)

class AppHandoffCoordinator {
    private val nextRequestId = AtomicLong(0L)
    private val aiEntryPrefillState = MutableStateFlow<AiEntryPrefillRequest?>(value = null)
    private val aiCardHandoffState = MutableStateFlow<AiCardHandoffRequest?>(value = null)
    private val aiImportState = MutableStateFlow<AiImportRequest?>(value = null)
    private val cardEditorState = MutableStateFlow<CardEditorRequest?>(value = null)
    private val reviewFilterState = MutableStateFlow<ReviewFilterRequest?>(value = null)
    private val progressNavigationState = MutableStateFlow<ProgressNavigationRequest?>(value = null)
    private val libraryNavigationState = MutableStateFlow<LibraryNavigationRequest?>(value = null)

    internal fun observeAiEntryPrefill(): StateFlow<AiEntryPrefillRequest?> {
        return aiEntryPrefillState.asStateFlow()
    }

    fun observeAiCardHandoff(): StateFlow<AiCardHandoffRequest?> {
        return aiCardHandoffState.asStateFlow()
    }

    fun observeAiImport(): StateFlow<AiImportRequest?> {
        return aiImportState.asStateFlow()
    }

    fun observeCardEditor(): StateFlow<CardEditorRequest?> {
        return cardEditorState.asStateFlow()
    }

    fun observeReviewFilter(): StateFlow<ReviewFilterRequest?> {
        return reviewFilterState.asStateFlow()
    }

    fun observeProgressNavigation(): StateFlow<ProgressNavigationRequest?> {
        return progressNavigationState.asStateFlow()
    }

    fun observeLibraryNavigation(): StateFlow<LibraryNavigationRequest?> {
        return libraryNavigationState.asStateFlow()
    }

    internal fun requestCreateCardPrefill(
        promptPrefix: String,
        destinationEntryId: String,
        origin: CreateCardAiPrefillOrigin
    ) {
        discardPendingAiImport()
        aiEntryPrefillState.value = AiEntryPrefillRequest.CreateCard(
            requestId = nextRequestId.incrementAndGet(),
            prefill = AiEntryPrefill.CreateCard(promptPrefix = promptPrefix),
            destinationEntryId = destinationEntryId,
            origin = origin
        )
    }

    internal fun requestCatalogAiPrefill(prefill: AiEntryPrefill.CatalogDeck, origin: AiPrefillWorkspace) {
        aiEntryPrefillState.value = AiEntryPrefillRequest.CatalogDeck(
            requestId = nextRequestId.incrementAndGet(),
            prefill = prefill,
            origin = origin
        )
    }

    internal fun discardCreateCardPrefillOutside(destinationEntryId: String?) {
        aiEntryPrefillState.update { request ->
            request.takeUnless {
                it is AiEntryPrefillRequest.CreateCard && it.destinationEntryId != destinationEntryId
            }
        }
    }

    internal fun clearAiEntryPrefillForIdentityReset() {
        aiEntryPrefillState.value = null
    }

    fun consumeAiEntryPrefill(requestId: Long) {
        aiEntryPrefillState.update { request ->
            request.takeUnless { it?.requestId == requestId }
        }
    }

    fun requestAiCardHandoff(
        cardId: String,
        frontText: String,
        backText: String,
        tags: List<String>
    ) {
        discardPendingAiImport()
        aiCardHandoffState.value = AiCardHandoffRequest(
            requestId = nextRequestId.incrementAndGet(),
            cardId = cardId,
            frontText = frontText,
            backText = backText,
            tags = tags
        )
    }

    fun consumeAiCardHandoff(requestId: Long) {
        if (aiCardHandoffState.value?.requestId != requestId) {
            return
        }

        aiCardHandoffState.value = null
    }

    fun requestAiImport(
        aiImport: AiImport,
        origin: AiImportOrigin
    ) {
        discardPendingAiImport()
        aiEntryPrefillState.update { request ->
            request as? AiEntryPrefillRequest.CatalogDeck
        }
        aiCardHandoffState.value = null
        aiImportState.value = AiImportRequest(
            requestId = nextRequestId.incrementAndGet(),
            aiImport = aiImport,
            origin = origin
        )
    }

    fun consumeAiImport(requestId: Long) {
        if (aiImportState.value?.requestId == requestId) {
            aiImportState.value = null
        }
    }

    fun cancelAiImport(requestId: Long) {
        if (aiImportState.value?.requestId == requestId) {
            discardPendingAiImport()
        }
    }

    private fun discardPendingAiImport() {
        val request = aiImportState.value ?: return
        aiImportState.value = null
        deleteAiChatAttachmentStagedFiles(attachments = request.aiImport.attachments)
    }

    fun requestCardEditor(cardId: String?) {
        cardEditorState.value = CardEditorRequest(
            requestId = nextRequestId.incrementAndGet(),
            cardId = cardId
        )
    }

    fun consumeCardEditor(requestId: Long) {
        if (cardEditorState.value?.requestId != requestId) {
            return
        }

        cardEditorState.value = null
    }

    fun requestReviewFilter(reviewFilter: ReviewFilter) {
        reviewFilterState.value = ReviewFilterRequest(
            requestId = nextRequestId.incrementAndGet(),
            reviewFilter = reviewFilter,
            studyOrigin = null
        )
    }

    fun requestStudyReview(origin: RecentTagBadgeScope) {
        reviewFilterState.value = ReviewFilterRequest(
            requestId = nextRequestId.incrementAndGet(),
            reviewFilter = ReviewFilter.AllCards,
            studyOrigin = origin
        )
    }

    fun consumeReviewFilter(requestId: Long) {
        if (reviewFilterState.value?.requestId != requestId) {
            return
        }

        reviewFilterState.value = null
    }

    fun requestProgressNavigation(target: ProgressNavigationTarget) {
        progressNavigationState.value = ProgressNavigationRequest(
            requestId = nextRequestId.incrementAndGet(),
            target = target
        )
    }

    fun consumeProgressNavigation(requestId: Long) {
        if (progressNavigationState.value?.requestId != requestId) {
            return
        }

        progressNavigationState.value = null
    }

    fun requestLibraryNavigation(target: LibraryNavigationTarget) {
        libraryNavigationState.value = LibraryNavigationRequest(
            requestId = nextRequestId.incrementAndGet(),
            target = target
        )
    }

    fun consumeLibraryNavigation(requestId: Long) {
        if (libraryNavigationState.value?.requestId != requestId) {
            return
        }

        libraryNavigationState.value = null
    }
}
