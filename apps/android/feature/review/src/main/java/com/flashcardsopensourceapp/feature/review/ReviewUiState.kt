package com.flashcardsopensourceapp.feature.review

import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardWindowKey
import com.flashcardsopensourceapp.data.local.model.review.ReviewDeckFilterOption
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewTagFilterOption

data class ReviewScreenState(
    val uiState: ReviewUiState,
    val mode: AnalyticsReviewMode,
    val presentationId: String?,
    val isLaterEnabled: Boolean,
    val imagesToPrepare: List<MediaAsset>
) {
    constructor(presentation: ReviewPresentationState) : this(
        uiState = presentation.uiState,
        mode = presentation.mode,
        presentationId = presentation.presentationId,
        isLaterEnabled = presentation.isLaterEnabled,
        imagesToPrepare = reviewImageAssetsToPrepare(presentation)
    )
}

data class ReviewProgressBadgeState(
    val streakDays: Int,
    val hasReviewedToday: Boolean,
    val isInteractive: Boolean
)

data class ReviewLeaderboardBadgeState(
    val rank: Int?,
    val windowKey: ProgressLeaderboardWindowKey?,
    val isInteractive: Boolean
)

data class ReviewEmptyState(
    val isWorkspaceEmpty: Boolean,
    val nextDueAtMillis: Long?,
    val allCardsDueCount: Int
)

enum class ReviewRelocationTarget {
    FRONT,
    BACK,
    RETURN_TO_FRONT
}

enum class NotificationPermissionPromptContinueAction {
    REQUEST_PERMISSION,
    OPEN_NOTIFICATION_SETTINGS
}

data class ReviewWidgetPresentation(
    val requestId: Long,
    val workspaceId: String,
    val cardId: String?,
    val needsAnswerPosition: Boolean,
    val didRevealAnswer: Boolean
)

data class ReviewUiState(
    val isLoading: Boolean,
    val widgetPresentation: ReviewWidgetPresentation?,
    val sessionWorkspaceId: String?,
    val requestedFilter: ReviewFilter,
    /** True until the session for [requestedFilter] loads; the shown session is still the previous filter's. */
    val isRequestedFilterSessionPending: Boolean,
    val selectedFilter: ReviewFilter,
    val selectedFilterTitle: String,
    val remainingCount: Int,
    val totalCount: Int,
    val reviewTimelineCount: Int,
    val reviewedInSessionCount: Int,
    val isAnswerVisible: Boolean,
    val currentCardIdForEditing: String?,
    val preparedCurrentCard: PreparedReviewCardPresentation?,
    val preparedNextCard: PreparedReviewCardPresentation?,
    val availableDeckFilters: List<ReviewDeckFilterOption>,
    val availableTagFilters: List<ReviewTagFilterOption>,
    /** False until the open filter sheet's first options load. */
    val areFilterOptionsLoaded: Boolean,
    val reviewLeaderboardBadge: ReviewLeaderboardBadgeState,
    val reviewProgressBadge: ReviewProgressBadgeState,
    val previewGeneration: Long,
    val isPreviewLoading: Boolean,
    val previewItems: List<ReviewPreviewListItem>,
    val hasMorePreviewCards: Boolean,
    val emptyState: ReviewEmptyState?,
    val previewErrorMessage: String,
    val errorMessage: String,
    val isNotificationPermissionPromptVisible: Boolean,
    /** Shows the non-blocking reminder about choosing Again instead of Hard. */
    val isHardAnswerReminderVisible: Boolean
)
