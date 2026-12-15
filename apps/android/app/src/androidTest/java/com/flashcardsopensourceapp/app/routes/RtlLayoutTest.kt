package com.flashcardsopensourceapp.app.routes

import android.app.LocaleManager
import android.os.LocaleList
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.app.FirebaseAppInstrumentationTimeoutTest
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsTheme
import com.flashcardsopensourceapp.data.local.model.review.ReviewCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewCardQueueStatus
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.feature.review.PreparedReviewPreviewCardPresentation
import com.flashcardsopensourceapp.feature.review.R as ReviewR
import com.flashcardsopensourceapp.feature.review.ReviewLeaderboardBadgeState
import com.flashcardsopensourceapp.feature.review.ReviewPreviewListItem
import com.flashcardsopensourceapp.feature.review.ReviewPreviewRoute
import com.flashcardsopensourceapp.feature.review.ReviewProgressBadgeState
import com.flashcardsopensourceapp.feature.review.ReviewUiState
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.cloud.CloudSignInCodeRoute
import com.flashcardsopensourceapp.feature.settings.cloud.CloudSignInUiState
import java.util.Locale
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RtlLayoutTest : FirebaseAppInstrumentationTimeoutTest() {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    @After
    fun resetApplicationLocale() {
        composeRule.runOnUiThread {
            val localeManager = composeRule.activity.getSystemService(LocaleManager::class.java)
            localeManager.applicationLocales = LocaleList.getEmptyLocaleList()
        }
    }

    @Test
    fun cloudSignInCodeRoutePlacesBackButtonOnTrailingEdgeInRtl() {
        setArabicLocaleContent {
            CloudSignInCodeRoute(
                uiState = CloudSignInUiState(
                    email = "rtl@example.com",
                    code = "",
                    isGuestUpgrade = false,
                    isSendingCode = false,
                    isVerifyingCode = false,
                    errorMessage = "",
                    errorTechnicalDetails = null,
                    errorTechnicalDetailsReportId = null,
                    challengeEmail = "rtl@example.com"
                ),
                onCodeChange = { _ -> },
                onVerifyCode = {},
                onShown = {},
                onShowTechnicalDetails = { _, _ -> },
                onBack = {}
            )
        }

        composeRule.onNode(
            matcher = hasText(settingsString(SettingsR.string.settings_sign_in_verify_button))
                .and(other = hasClickAction())
        ).assertIsDisplayed()
        composeRule.onNodeWithText("rtl@example.com", substring = true).assertIsDisplayed()
        assertEquals(View.LAYOUT_DIRECTION_RTL, composeRule.activity.window.decorView.layoutDirection)
        assertNodeIsOnRightHalf(
            contentDescription = settingsString(SettingsR.string.settings_back_content_description)
        )
    }

    @Test
    fun reviewPreviewRouteDisplaysMixedDirectionContentInRtl() {
        val previewTitle = "بطاقات SQL"
        val sectionTitle = "اليوم / Today"
        val frontText = "ما هو SQL?"
        val backText = "Answer: SELECT * FROM cards;"
        val tagsLabel = "db, sql"

        setArabicLocaleContent {
            ReviewPreviewRoute(
                uiState = ReviewUiState(
                    isLoading = false,
                    widgetPresentation = null,
                    sessionWorkspaceId = null,
                    requestedFilter = ReviewFilter.AllCards,
                    isRequestedFilterSessionPending = false,
                    selectedFilter = ReviewFilter.AllCards,
                    selectedFilterTitle = previewTitle,
                    remainingCount = 1,
                    totalCount = 1,
                    reviewTimelineCount = 1,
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
                    previewItems = listOf(
                        ReviewPreviewListItem.SectionHeader(
                            itemId = "section-today",
                            title = sectionTitle
                        ),
                        ReviewPreviewListItem.CardEntry(
                            presentation = PreparedReviewPreviewCardPresentation(
                                card = ReviewCard(
                                    cardId = "card-rtl-preview",
                                    frontText = frontText,
                                    backText = backText,
                                    tags = listOf("db", "sql"),
                                    dueAtMillis = null,
                                    updatedAtMillis = 1L,
                                    createdAtMillis = 1L,
                                    reps = 0,
                                    lapses = 0,
                                    queueStatus = ReviewCardQueueStatus.ACTIVE
                                ),
                                tagsLabel = tagsLabel,
                                dueLabel = "Today",
                                backText = backText
                            ),
                            isCurrent = true
                        )
                    ),
                    hasMorePreviewCards = false,
                    emptyState = null,
                    previewErrorMessage = "",
                    errorMessage = "",
                    isNotificationPermissionPromptVisible = false,
                    isHardAnswerReminderVisible = false
                ),
                onLoadNextPreviewPageIfNeeded = { _ -> },
                onRetryPreview = {},
                onOpenCard = { _ -> },
                onBack = {}
            )
        }

        assertEquals(View.LAYOUT_DIRECTION_RTL, composeRule.activity.window.decorView.layoutDirection)
        assertTextIsDisplayed(previewTitle)
        assertTextIsDisplayed(sectionTitle)
        assertTextIsDisplayed(frontText)
        assertTextIsDisplayed(backText)
        assertTextIsDisplayed(tagsLabel)
        assertNodeIsOnRightHalf(
            contentDescription = reviewString(ReviewR.string.review_preview_back_content_description)
        )
    }

    private fun setArabicLocaleContent(content: @Composable () -> Unit) {
        applyApplicationLocale(locale = arabicLocale)
        composeRule.setContent {
            FlashcardsTheme {
                content()
            }
        }
    }

    private fun applyApplicationLocale(locale: Locale) {
        composeRule.runOnUiThread {
            val localeManager = composeRule.activity.getSystemService(LocaleManager::class.java)
            localeManager.applicationLocales = LocaleList.forLanguageTags(locale.toLanguageTag())
        }
        composeRule.waitUntil(timeoutMillis = 5_000L) {
            val configuration = composeRule.activity.resources.configuration
            val currentLocale = configuration.locales[0]
            currentLocale.language == locale.language
        }
    }

    private fun assertTextIsDisplayed(text: String) {
        composeRule.onNodeWithText(text, useUnmergedTree = true).assertIsDisplayed()
    }

    private fun assertNodeIsOnRightHalf(contentDescription: String) {
        val rootBounds = composeRule.onRoot().fetchSemanticsNode().boundsInRoot
        val nodeBounds = composeRule
            .onNodeWithContentDescription(contentDescription)
            .fetchSemanticsNode()
            .boundsInRoot
        val rootCenterX = (rootBounds.left + rootBounds.right) / 2f

        assertTrue(
            "Expected node \"$contentDescription\" to render on the right half in RTL. Bounds=$nodeBounds root=$rootBounds",
            nodeBounds.right > rootCenterX
        )
    }

    private fun reviewString(resourceId: Int): String {
        return composeRule.activity.getString(resourceId)
    }

    private fun settingsString(resourceId: Int): String {
        return composeRule.activity.getString(resourceId)
    }

    private companion object {
        val arabicLocale: Locale = Locale.forLanguageTag("ar")
    }
}
