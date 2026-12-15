package com.flashcardsopensourceapp.app.routes

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.app.FirebaseAppInstrumentationTimeoutTest
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsTheme
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.feature.review.R as ReviewStringResources
import com.flashcardsopensourceapp.feature.review.ReviewLeaderboardBadgeState
import com.flashcardsopensourceapp.feature.review.ReviewPreviewRoute
import com.flashcardsopensourceapp.feature.review.ReviewProgressBadgeState
import com.flashcardsopensourceapp.feature.review.ReviewUiState
import com.flashcardsopensourceapp.feature.review.reviewPreviewBackButtonTag
import com.flashcardsopensourceapp.feature.review.reviewPreviewErrorTag
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ReviewPreviewRouteTest : FirebaseAppInstrumentationTimeoutTest() {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private fun reviewString(resourceId: Int): String =
        composeRule.activity.getString(resourceId)

    @Test
    fun loadingStateDoesNotShowEmptyOrErrorState() {
        val emptyTitle = reviewString(ReviewStringResources.string.review_preview_empty_title)

        composeRule.setContent {
            FlashcardsTheme {
                ReviewPreviewRoute(
                    uiState = ReviewUiState(
                        isLoading = false,
                        widgetPresentation = null,
                        sessionWorkspaceId = null,
                        requestedFilter = ReviewFilter.AllCards,
                        isRequestedFilterSessionPending = false,
                        selectedFilter = ReviewFilter.AllCards,
                        selectedFilterTitle = "All cards",
                        remainingCount = 0,
                        totalCount = 0,
                        reviewTimelineCount = 0,
                        reviewedInSessionCount = 0,
                        isAnswerVisible = false,
                        currentCardIdForEditing = null,
                        preparedCurrentCard = null,
                        preparedNextCard = null,
                        availableDeckFilters = emptyList(),
                        availableTagFilters = emptyList(),
                        areFilterOptionsLoaded = true,
                        reviewLeaderboardBadge = ReviewLeaderboardBadgeState(
                            rank = null,
                            windowKey = null,
                            isInteractive = true
                        ),
                        reviewProgressBadge = ReviewProgressBadgeState(
                            streakDays = 0,
                            hasReviewedToday = false,
                            isInteractive = true
                        ),
                        previewGeneration = 0L,
                        isPreviewLoading = true,
                        previewItems = emptyList(),
                        hasMorePreviewCards = false,
                        emptyState = null,
                        previewErrorMessage = "",
                        errorMessage = "",
                        isNotificationPermissionPromptVisible = false,
                        isHardAnswerReminderVisible = false
                    ),
                    onLoadNextPreviewPageIfNeeded = {},
                    onRetryPreview = {},
                    onOpenCard = {},
                    onBack = {}
                )
            }
        }

        composeRule.onNodeWithTag(reviewPreviewBackButtonTag).assertIsDisplayed()
        composeRule.onNodeWithText("All cards").assertIsDisplayed()
        assertEquals(
            0,
            composeRule.onAllNodesWithText(emptyTitle).fetchSemanticsNodes().size
        )
        assertEquals(
            0,
            composeRule.onAllNodesWithText("Queue couldn't be loaded").fetchSemanticsNodes().size
        )
    }

    @Test
    fun emptyStateShowsNoMatchingCardsMessage() {
        val emptyTitle = reviewString(ReviewStringResources.string.review_preview_empty_title)
        val emptyBody = reviewString(ReviewStringResources.string.review_preview_empty_body)

        composeRule.setContent {
            FlashcardsTheme {
                ReviewPreviewRoute(
                    uiState = ReviewUiState(
                        isLoading = false,
                        widgetPresentation = null,
                        sessionWorkspaceId = null,
                        requestedFilter = ReviewFilter.AllCards,
                        isRequestedFilterSessionPending = false,
                        selectedFilter = ReviewFilter.AllCards,
                        selectedFilterTitle = "All cards",
                        remainingCount = 0,
                        totalCount = 0,
                        reviewTimelineCount = 0,
                        reviewedInSessionCount = 0,
                        isAnswerVisible = false,
                        currentCardIdForEditing = null,
                        preparedCurrentCard = null,
                        preparedNextCard = null,
                        availableDeckFilters = emptyList(),
                        availableTagFilters = emptyList(),
                        areFilterOptionsLoaded = true,
                        reviewLeaderboardBadge = ReviewLeaderboardBadgeState(
                            rank = null,
                            windowKey = null,
                            isInteractive = true
                        ),
                        reviewProgressBadge = ReviewProgressBadgeState(
                            streakDays = 0,
                            hasReviewedToday = false,
                            isInteractive = true
                        ),
                        previewGeneration = 0L,
                        isPreviewLoading = false,
                        previewItems = emptyList(),
                        hasMorePreviewCards = false,
                        emptyState = null,
                        previewErrorMessage = "",
                        errorMessage = "",
                        isNotificationPermissionPromptVisible = false,
                        isHardAnswerReminderVisible = false
                    ),
                    onLoadNextPreviewPageIfNeeded = {},
                    onRetryPreview = {},
                    onOpenCard = {},
                    onBack = {}
                )
            }
        }

        composeRule.onNodeWithText(emptyTitle).assertIsDisplayed()
        composeRule.onNodeWithText(emptyBody).assertIsDisplayed()
    }

    @Test
    fun errorStateShowsRetryAndInvokesCallback() {
        var retryCalls = 0

        composeRule.setContent {
            FlashcardsTheme {
                ReviewPreviewRoute(
                    uiState = ReviewUiState(
                        isLoading = false,
                        widgetPresentation = null,
                        sessionWorkspaceId = null,
                        requestedFilter = ReviewFilter.AllCards,
                        isRequestedFilterSessionPending = false,
                        selectedFilter = ReviewFilter.AllCards,
                        selectedFilterTitle = "All cards",
                        remainingCount = 0,
                        totalCount = 0,
                        reviewTimelineCount = 0,
                        reviewedInSessionCount = 0,
                        isAnswerVisible = false,
                        currentCardIdForEditing = null,
                        preparedCurrentCard = null,
                        preparedNextCard = null,
                        availableDeckFilters = emptyList(),
                        availableTagFilters = emptyList(),
                        areFilterOptionsLoaded = true,
                        reviewLeaderboardBadge = ReviewLeaderboardBadgeState(
                            rank = null,
                            windowKey = null,
                            isInteractive = true
                        ),
                        reviewProgressBadge = ReviewProgressBadgeState(
                            streakDays = 0,
                            hasReviewedToday = false,
                            isInteractive = true
                        ),
                        previewGeneration = 0L,
                        isPreviewLoading = false,
                        previewItems = emptyList(),
                        hasMorePreviewCards = false,
                        emptyState = null,
                        previewErrorMessage = "Preview failed to load.",
                        errorMessage = "",
                        isNotificationPermissionPromptVisible = false,
                        isHardAnswerReminderVisible = false
                    ),
                    onLoadNextPreviewPageIfNeeded = {},
                    onRetryPreview = {
                        retryCalls += 1
                    },
                    onOpenCard = {},
                    onBack = {}
                )
            }
        }

        composeRule.onNodeWithText("Queue couldn't be loaded").assertIsDisplayed()
        composeRule.onNodeWithText("Preview failed to load.").assertIsDisplayed()
        composeRule.onNode(hasClickAction().and(hasAnyAncestor(hasTestTag(reviewPreviewErrorTag)))).performClick()
        composeRule.waitUntil(timeoutMillis = 5_000L) {
            retryCalls == 1
        }
        assertEquals(1, retryCalls)
    }
}
