package com.flashcardsopensourceapp.app

import android.view.WindowInsets
import androidx.annotation.PluralsRes
import androidx.annotation.StringRes
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.espresso.Espresso.pressBack
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.app.navigation.AiDestination
import com.flashcardsopensourceapp.app.navigation.LibraryDestination
import com.flashcardsopensourceapp.app.navigation.ReviewDestination
import com.flashcardsopensourceapp.app.navigation.SettingsDestination
import com.flashcardsopensourceapp.app.support.AppStateResetRule
import com.flashcardsopensourceapp.app.widget.ReviewWidgetSize
import com.flashcardsopensourceapp.app.widget.ReviewWidgetTapRequest
import com.flashcardsopensourceapp.app.widget.WidgetKind
import com.flashcardsopensourceapp.app.widget.WidgetTapDestination
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewTimingControl
import com.flashcardsopensourceapp.data.local.model.cards.CardFilter
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.feature.ai.R as AiFeatureR
import com.flashcardsopensourceapp.feature.cards.R as CardsFeatureR
import com.flashcardsopensourceapp.feature.review.R as ReviewFeatureR
import com.flashcardsopensourceapp.feature.ai.aiConversationSurfaceTag
import com.flashcardsopensourceapp.feature.cards.cardEditorBackSummaryCardTag
import com.flashcardsopensourceapp.feature.cards.cardEditorBackTextFieldTag
import com.flashcardsopensourceapp.feature.cards.cardEditorFrontSummaryCardTag
import com.flashcardsopensourceapp.feature.cards.cardEditorFrontTextFieldTag
import com.flashcardsopensourceapp.feature.cards.cardEditorSaveButtonTag
import com.flashcardsopensourceapp.feature.cards.cardTagsAddButtonTag
import com.flashcardsopensourceapp.feature.cards.cardTagsInputFieldTag
import com.flashcardsopensourceapp.feature.cards.catalogScreenTag
import com.flashcardsopensourceapp.feature.cards.libraryCardsRowTag
import com.flashcardsopensourceapp.feature.cards.libraryDecksRowTag
import com.flashcardsopensourceapp.feature.cards.libraryExportAnkiRowTag
import com.flashcardsopensourceapp.feature.cards.libraryExportNibomoRowTag
import com.flashcardsopensourceapp.feature.cards.libraryExportRowTag
import com.flashcardsopensourceapp.feature.cards.libraryExportScreenTag
import com.flashcardsopensourceapp.feature.cards.libraryImportNibomoRowTag
import com.flashcardsopensourceapp.feature.cards.libraryImportRowTag
import com.flashcardsopensourceapp.feature.cards.libraryImportScreenTag
import com.flashcardsopensourceapp.feature.cards.libraryScreenTag
import com.flashcardsopensourceapp.feature.cards.libraryTagsRowTag
import com.flashcardsopensourceapp.feature.review.reviewAiCardButtonTag
import com.flashcardsopensourceapp.feature.review.reviewCurrentCardFrontContentTag
import com.flashcardsopensourceapp.feature.review.reviewEditBackCardButtonTag
import com.flashcardsopensourceapp.feature.review.reviewEditCardButtonTag
import com.flashcardsopensourceapp.feature.review.reviewEmptyBrowsePublicDecksButtonTag
import com.flashcardsopensourceapp.feature.review.reviewEmptyCreateManuallyButtonTag
import com.flashcardsopensourceapp.feature.review.reviewEmptyCreateWithAiButtonTag
import com.flashcardsopensourceapp.feature.review.reviewEmptyStateContentTag
import com.flashcardsopensourceapp.feature.review.reviewEmptyStateTag
import com.flashcardsopensourceapp.feature.review.reviewEmptyStateTitleTag
import com.flashcardsopensourceapp.feature.review.reviewFilterButtonTag
import com.flashcardsopensourceapp.feature.review.reviewFirstCardAdditionOverlayTag
import com.flashcardsopensourceapp.feature.review.reviewFilterAllCardsOptionTag
import com.flashcardsopensourceapp.feature.review.reviewFilterSheetTag
import com.flashcardsopensourceapp.feature.review.reviewFilterTagOptionTag
import com.flashcardsopensourceapp.feature.review.reviewLaterButtonTag
import com.flashcardsopensourceapp.feature.review.reviewLaterSettingsButtonTag
import com.flashcardsopensourceapp.feature.review.reviewModePracticeTag
import com.flashcardsopensourceapp.feature.review.reviewModeReviewTag
import com.flashcardsopensourceapp.feature.review.reviewModeTitleTag
import com.flashcardsopensourceapp.feature.review.reviewOptionsButtonTag
import com.flashcardsopensourceapp.feature.review.reviewOptionsCloseButtonTag
import com.flashcardsopensourceapp.feature.review.reviewOptionsSheetTag
import com.flashcardsopensourceapp.feature.review.reviewPracticeSettingsButtonTag
import com.flashcardsopensourceapp.feature.review.reviewPreviewBackButtonTag
import com.flashcardsopensourceapp.feature.review.reviewRateGoodButtonTag
import com.flashcardsopensourceapp.feature.review.reviewQueueButtonTag
import com.flashcardsopensourceapp.feature.review.reviewShowAnswerButtonTag
import com.flashcardsopensourceapp.feature.review.reviewTagsButtonTag
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.deck.deckCardRowTag
import com.flashcardsopensourceapp.feature.settings.deck.deckEditorNameFieldTag
import com.flashcardsopensourceapp.feature.settings.deck.deckEditorSaveButtonTag
import com.flashcardsopensourceapp.feature.settings.deck.deckEditorScreenTag
import com.flashcardsopensourceapp.feature.settings.deck.deckEditorTagOptionTag
import com.flashcardsopensourceapp.feature.settings.review.settingsReviewDurationFieldTag
import com.flashcardsopensourceapp.feature.settings.settingsAccessRowTag
import com.flashcardsopensourceapp.feature.settings.settingsAccountStatusRowTag
import com.flashcardsopensourceapp.feature.settings.settingsAgentConnectionsRowTag
import com.flashcardsopensourceapp.feature.settings.settingsCurrentWorkspaceRowTag
import com.flashcardsopensourceapp.feature.settings.settingsDeleteAccountRowTag
import com.flashcardsopensourceapp.feature.settings.settingsDeviceDiagnosticsRowTag
import com.flashcardsopensourceapp.feature.settings.settingsRootScreenTag
import com.flashcardsopensourceapp.feature.settings.settingsSchedulingRowTag
import com.flashcardsopensourceapp.feature.settings.workspaceExportScreenTag
import com.flashcardsopensourceapp.feature.settings.workspacePackageExportPreviewButtonTag
import com.flashcardsopensourceapp.feature.settings.scheduler.schedulerApplyButtonTag
import com.flashcardsopensourceapp.feature.settings.scheduler.schedulerDesiredRetentionFieldTag
import com.flashcardsopensourceapp.feature.settings.scheduler.schedulerLearningStepsFieldTag
import com.flashcardsopensourceapp.feature.settings.scheduler.schedulerMaximumIntervalFieldTag
import com.flashcardsopensourceapp.feature.settings.scheduler.schedulerRelearningStepsFieldTag
import com.flashcardsopensourceapp.feature.settings.scheduler.schedulerSaveButtonTag
import com.flashcardsopensourceapp.feature.settings.scheduler.schedulerSettingsScreenTag
import com.flashcardsopensourceapp.feature.settings.workspace.current.currentWorkspaceChangeActionTag
import com.flashcardsopensourceapp.feature.settings.workspace.current.currentWorkspaceNameTag
import com.flashcardsopensourceapp.feature.settings.workspace.current.currentWorkspaceRenameActionTag
import com.flashcardsopensourceapp.feature.settings.workspaceImportChooseFileButtonTag
import com.flashcardsopensourceapp.feature.settings.workspaceImportScreenTag
import com.flashcardsopensourceapp.feature.settings.workspace.tags.workspaceTagCardsCountTag
import com.flashcardsopensourceapp.feature.settings.workspace.tags.workspaceTagRowTag
import com.flashcardsopensourceapp.feature.settings.workspace.tags.workspaceTagsSearchFieldTag
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MainActivityTest : FirebaseAppInstrumentationTimeoutTest() {
    companion object {
        private const val uiTimeoutMillis: Long = 20_000L
        private const val backStackPopLimit: Int = 6
        private const val emptyCardsMessage: String = "No cards yet. Tap the add button to create the first card."
        private const val reviewOverlayFixtureFrontText: String = "Visible review contract"
    }

    private val appStateResetRule = AppStateResetRule()

    private val composeRule = createAndroidComposeRule<MainHostActivity>()

    @get:Rule
    val ruleChain: TestRule = RuleChain
        .outerRule(appStateResetRule)
        .around(composeRule)

    @Test
    fun topLevelNavigationShowsCardsSettingsAndReviewEmptyState() {
        waitForCardsEmptyState()
        composeRule.onNodeWithText("Search cards").fetchSemanticsNode()

        openSettingsTab()
        composeRule.onNodeWithTag(settingsCurrentWorkspaceRowTag).fetchSemanticsNode()

        openReviewTabAndAssertEmptyState()
    }

    @Test
    fun appGraphCanBeRecreatedWhileActivityRemainsOpen() {
        waitForCardsEmptyState()
        val application = composeRule.activity.application as FlashcardsApplication

        runBlocking {
            application.recreateAppGraphAndAwaitStartup()
        }
        composeRule.waitForIdle()

        waitForCardsEmptyState()
        composeRule.onNodeWithText("Search cards").fetchSemanticsNode()
    }

    @Test
    fun workspaceSettingsShowsTitleAndVisibleBackButton() {
        waitForCardsEmptyState()

        openSettingsTab()
        composeRule.onNodeWithTag(settingsCurrentWorkspaceRowTag).fetchSemanticsNode()

        openSettingsRow(rowTag = settingsCurrentWorkspaceRowTag)
        composeRule.onNodeWithTag(currentWorkspaceNameTag).fetchSemanticsNode()
        composeRule.onNodeWithContentDescription(settingsString(SettingsR.string.settings_back_content_description)).fetchSemanticsNode()
        tapVisibleBackButton()
        composeRule.onNodeWithTag(settingsCurrentWorkspaceRowTag).fetchSemanticsNode()
    }

    @Test
    fun accountStatusAndSignInShowTitlesAndVisibleBackButton() {
        waitForCardsEmptyState()

        openSettingsRow(rowTag = settingsAccountStatusRowTag)
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_account_status_screen_title)).fetchSemanticsNode()
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_account_status_sign_in_button)).performClick()
        waitForTagToExist(tag = "cloud_sign_in_methods")
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_auth_entry_title)).fetchSemanticsNode()
        composeRule.onNodeWithContentDescription(settingsString(SettingsR.string.settings_back_content_description)).assertIsDisplayed()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag("cloud_sign_in_method_email")
                .fetchSemanticsNodes()
                .singleOrNull()
                ?.config
                ?.contains(SemanticsProperties.Disabled)
                ?.not()
                ?: false
        }
        composeRule.onNodeWithTag("cloud_sign_in_method_email").performScrollTo().performClick()
        waitForTagToExist(tag = "cloud_sign_in_email_field")
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_sign_in_title)).fetchSemanticsNode()
        composeRule.onNodeWithContentDescription(settingsString(SettingsR.string.settings_back_content_description)).assertIsDisplayed()
        tapVisibleBackButton()
        waitForTagToExist(tag = "cloud_sign_in_methods")
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_auth_entry_title)).fetchSemanticsNode()
        composeRule.onNodeWithContentDescription(settingsString(SettingsR.string.settings_back_content_description)).assertIsDisplayed()
        tapVisibleBackButton()
        waitForTagToExist(tag = "account_status_screen")
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_account_status_screen_title)).fetchSemanticsNode()
    }

    @Test
    fun reviewEmptyStateShowsPrimaryHandoffs() {
        waitForCardsEmptyState()

        openReviewTabAndAssertEmptyState()
        composeRule.onNodeWithTag(reviewEmptyCreateManuallyButtonTag).assertIsDisplayed()
        composeRule.onNodeWithTag(reviewEmptyCreateWithAiButtonTag).assertIsDisplayed()
        composeRule.onNodeWithTag(reviewEmptyBrowsePublicDecksButtonTag).performClick()
        waitForTagToExist(tag = catalogScreenTag)
    }

    @Test
    fun reviewEmptyStateCreateCardOpensEditor() {
        waitForCardsEmptyState()

        openReviewTabAndAssertEmptyState()
        composeRule.onNodeWithTag(reviewEmptyCreateManuallyButtonTag).performClick()
        composeRule.onNodeWithText("New card").fetchSemanticsNode()
        tapVisibleBackButton()
        openReviewTabAndAssertEmptyState()
    }

    @Test
    fun reviewEmptyStateCreateWithAiOpensConsentGate() {
        waitForCardsEmptyState()

        openReviewTabAndAssertEmptyState()
        waitForTagToExist(tag = reviewFirstCardAdditionOverlayTag)
        composeRule.onNodeWithTag(reviewEmptyCreateWithAiButtonTag).performTouchInput { click() }
        assertAiConsentGateIsVisible()
    }

    @Test
    fun aiConsentAcceptanceOpensConversationSurface() {
        waitForCardsEmptyState()

        openAiTabAndAssertConsentGate()
        acceptAiConsentAndWaitForConversationSurface()
        composeRule.onNodeWithTag(aiConversationSurfaceTag).fetchSemanticsNode()
    }

    @Test
    fun cardsCreateFilterEditDeleteFlowWorksFromEmptyState() {
        waitForCardsEmptyState()

        createCard(
            frontText = "Android card",
            backText = "This came from the Android app.",
            tags = listOf("draft", "android")
        )

        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("Android card").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("This came from the Android app.").fetchSemanticsNodes().isEmpty()
        }

        openCardFilter()
        composeRule.onNodeWithText("draft (1)").performClick()
        composeRule.onNodeWithText("Apply").performClick()
        composeRule.onNodeWithText("Android card").fetchSemanticsNode()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("No cards match the current filters.").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Clear").performClick()

        composeRule.onNodeWithText("Android card").performClick()
        updateCardText(
            summaryTag = cardEditorFrontSummaryCardTag,
            editorFieldTag = cardEditorFrontTextFieldTag,
            value = "Updated Android card"
        )
        saveCard()

        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("Updated Android card").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("This came from the Android app.").fetchSemanticsNodes().isEmpty()
        }
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("Search cards").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Updated Android card").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Updated Android card").performClick()
        scrollToText(text = "Delete card")
        composeRule.onNodeWithText("Delete card").performClick()

        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("Updated Android card").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText(emptyCardsMessage).fetchSemanticsNode()
    }

    @Test
    fun nestedNavigationChildRoutesSurviveActivityRecreation() {
        waitForCardsEmptyState()
        createCard(
            frontText = "Restorable navigation card",
            backText = "Back text survives navigation recreation.",
            tags = emptyList()
        )

        composeRule.onNodeWithText("Restorable navigation card").performClick()
        composeRule.onNodeWithTag(cardEditorFrontSummaryCardTag).performScrollTo()
        composeRule.onNodeWithTag(cardEditorFrontSummaryCardTag).performClick()
        waitForTagToExist(tag = cardEditorFrontTextFieldTag)
        recreateActivity()
        waitForTagToExist(tag = cardEditorFrontTextFieldTag)
        replaceTextFieldValue(tag = cardEditorFrontTextFieldTag, value = "Restored navigation card")
        tapVisibleBackButton()

        composeRule.onNodeWithText("Tags").performClick()
        waitForTextToExist(text = "Add a tag")
        recreateActivity()
        waitForTextToExist(text = "Add a tag")
        replaceTextFieldValue(tag = cardTagsInputFieldTag, value = "restored")
        composeRule.onNodeWithTag(cardTagsAddButtonTag).performScrollTo().performClick()
        tapVisibleBackButton()

        saveCard()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("Search cards").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Restored navigation card").fetchSemanticsNodes().isNotEmpty()
        }

        openReviewTabAndWaitForCard()
        openReviewOptions()
        composeRule.onNodeWithTag(reviewQueueButtonTag).performScrollTo().performClick()
        waitForTagToExist(reviewPreviewBackButtonTag)
        composeRule.onNodeWithTag(reviewPreviewBackButtonTag).performClick()
        waitForTagToExist(reviewOptionsSheetTag)
        composeRule.onNodeWithTag(reviewQueueButtonTag).performScrollTo().performClick()
        waitForReviewPreviewCard(frontText = "Restored navigation card")
        recreateActivity()
        waitForReviewPreviewCard(frontText = "Restored navigation card")
        composeRule.onNodeWithTag(reviewPreviewBackButtonTag).performClick()
        waitForTagToExist(reviewOptionsSheetTag)
        composeRule.onNodeWithTag(reviewModeReviewTag).assertIsSelected()
        closeReviewOptions()
        waitForTagToExist(tag = reviewShowAnswerButtonTag)

        val application = composeRule.activity.application as FlashcardsApplication
        val staleTap = ReviewWidgetTapRequest(
            destination = WidgetTapDestination.REVIEW,
            workspaceId = "other-workspace",
            size = ReviewWidgetSize.MEDIUM,
            kind = WidgetKind.QUESTION,
            cardId = "missing-card",
            revealAnswer = true
        )
        val emptyTap = staleTap.copy(workspaceId = null, cardId = null, revealAnswer = false)
        for (tap in listOf(staleTap, emptyTap)) {
            openReviewOptions()
            composeRule.onNodeWithTag(reviewModePracticeTag).performClick()
            closeReviewOptions()
            waitForTagToExist(reviewShowAnswerButtonTag)
            composeRule.onNodeWithTag(reviewModeTitleTag).assertTextEquals(
                composeRule.activity.getString(ReviewFeatureR.string.review_practice_title)
            )
            composeRule.runOnIdle { application.requestReviewWidgetTap(tap) }
            composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) { application.reviewWidgetTapState.value == null }
            waitForTagToExist(reviewShowAnswerButtonTag)
            composeRule.onNodeWithTag(reviewModeTitleTag).assertTextEquals(
                composeRule.activity.getString(ReviewFeatureR.string.review_title)
            )
            composeRule.onNodeWithTag(reviewRateGoodButtonTag).assertDoesNotExist()
        }
        composeRule.onNodeWithTag(reviewLaterButtonTag).performClick()
        waitForTagToExist(reviewEmptyStateTitleTag)
        openReviewOptions()
        val emptyQueueDescription = reviewQueueContentDescription(0)
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodes(
                hasTestTag(reviewQueueButtonTag).and(hasContentDescription(emptyQueueDescription))
            ).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag(reviewQueueButtonTag).performScrollTo()
            .assertContentDescriptionEquals(emptyQueueDescription)
        composeRule.onNodeWithTag(reviewModePracticeTag).performClick()
        composeRule.onNodeWithTag(reviewQueueButtonTag).performScrollTo()
            .assertContentDescriptionEquals(reviewQueueContentDescription(1))
        closeReviewOptions()
    }

    @Test
    fun workspaceDecksFlowCreatesDeckAndOpensMatchingCardAfterCreatingCards() {
        waitForCardsEmptyState()
        createCardsForWorkspaceSettingsFlows()

        val deckTitle: String = "Storage deck"
        val matchingCardFrontText: String = "SQLite note"
        val matchingCardId: String = requireCardId(frontText = matchingCardFrontText)

        openLibraryRow(rowTag = libraryDecksRowTag)

        composeRule.onNodeWithContentDescription(settingsString(SettingsR.string.settings_decks_add_content_description)).performClick()
        waitForTagToExist(tag = deckEditorScreenTag)
        scrollToTag(containerTag = deckEditorScreenTag, nodeTag = deckEditorNameFieldTag)
        composeRule.onNodeWithTag(deckEditorNameFieldTag).performTextInput(deckTitle)
        val storageTagOption: String = deckEditorTagOptionTag(tag = "storage")
        scrollToTag(containerTag = deckEditorScreenTag, nodeTag = storageTagOption)
        composeRule.onNodeWithTag(storageTagOption).performClick()
        scrollToTag(containerTag = deckEditorScreenTag, nodeTag = deckEditorSaveButtonTag)
        composeRule.onNodeWithTag(deckEditorSaveButtonTag).performClick()

        waitForTagToExist(tag = deckCardRowTag(cardId = matchingCardId))
        composeRule.onNodeWithTag(testTag = deckCardRowTag(cardId = matchingCardId)).performClick()
        composeRule.onNodeWithText("Edit card").fetchSemanticsNode()
        composeRule.onNodeWithText("Stored locally.").fetchSemanticsNode()
    }

    @Test
    fun workspaceTagsFlowShowsMatchingCardCountAfterCreatingCards() {
        waitForCardsEmptyState()
        createCardsForWorkspaceSettingsFlows()

        openLibraryRow(rowTag = libraryTagsRowTag)
        waitForWorkspaceTagsScreen()
        composeRule.onNodeWithTag(workspaceTagsSearchFieldTag).performClick()
        composeRule.onNodeWithTag(workspaceTagsSearchFieldTag).performTextReplacement("ui")
        waitForWorkspaceTagsFilteredResult(tag = "ui", cardsCount = 1, excludedTag = "storage")
        composeRule.onNodeWithTag(workspaceTagRowTag(tag = "ui")).fetchSemanticsNode()
        composeRule.onNodeWithTag(
            testTag = workspaceTagCardsCountTag(tag = "ui"),
            useUnmergedTree = true
        ).fetchSemanticsNode()
    }

    @Test
    fun schedulerSettingsFlowUpdatesWorkspaceSummaryFromEmptyState() {
        waitForCardsEmptyState()

        openSettingsRow(rowTag = settingsSchedulingRowTag, destinationTag = schedulerSettingsScreenTag)
        scrollToTag(containerTag = schedulerSettingsScreenTag, nodeTag = schedulerDesiredRetentionFieldTag)
        composeRule.onNodeWithTag(schedulerDesiredRetentionFieldTag).performTextReplacement("0.85")
        scrollToTag(containerTag = schedulerSettingsScreenTag, nodeTag = schedulerLearningStepsFieldTag)
        composeRule.onNodeWithTag(schedulerLearningStepsFieldTag).performTextReplacement("1, 10")
        scrollToTag(containerTag = schedulerSettingsScreenTag, nodeTag = schedulerRelearningStepsFieldTag)
        composeRule.onNodeWithTag(schedulerRelearningStepsFieldTag).performTextReplacement("10")
        scrollToTag(containerTag = schedulerSettingsScreenTag, nodeTag = schedulerMaximumIntervalFieldTag)
        composeRule.onNodeWithTag(schedulerMaximumIntervalFieldTag).performTextReplacement("36500")
        scrollToTag(containerTag = schedulerSettingsScreenTag, nodeTag = schedulerSaveButtonTag)
        composeRule.onNodeWithTag(schedulerSaveButtonTag).performClick()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(schedulerApplyButtonTag).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag(schedulerApplyButtonTag).performClick()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText(settingsString(SettingsR.string.settings_scheduling_title)).fetchSemanticsNodes().isNotEmpty()
        }
        openSettingsRow(rowTag = settingsSchedulingRowTag, destinationTag = schedulerSettingsScreenTag)
        scrollToTag(containerTag = schedulerSettingsScreenTag, nodeTag = schedulerDesiredRetentionFieldTag)
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("0.85").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun currentWorkspaceShowsActionsAndSignInGuidanceFromEmptyState() {
        waitForCardsEmptyState()

        openSettingsRow(rowTag = settingsCurrentWorkspaceRowTag)
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            listOf(
                currentWorkspaceChangeActionTag,
                currentWorkspaceRenameActionTag
            ).all { tag: String ->
                composeRule.onAllNodesWithTag(tag)
                    .fetchSemanticsNodes()
                    .singleOrNull()
                    ?.config
                    ?.contains(SemanticsProperties.Disabled)
                    ?.not()
                    ?: false
            }
        }
        composeRule.onNodeWithTag(currentWorkspaceChangeActionTag).fetchSemanticsNode()
        composeRule.onNodeWithTag(currentWorkspaceRenameActionTag).fetchSemanticsNode()
        composeRule.onNodeWithText(
            settingsString(SettingsR.string.settings_current_workspace_load_sign_in_message)
        ).fetchSemanticsNode()
    }

    @Test
    fun accountStatusShowsCloudStatusFromEmptyState() {
        waitForCardsEmptyState()

        openSettingsRow(rowTag = settingsAccountStatusRowTag)
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_account_status_cloud_status_label)).fetchSemanticsNode()
    }

    @Test
    fun accountAgentConnectionsShowsSignInGuidanceFromEmptyState() {
        waitForCardsEmptyState()

        openSettingsRow(rowTag = settingsAgentConnectionsRowTag)
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_agent_connections_title)).fetchSemanticsNode()
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_agent_connections_sign_in_guidance)).fetchSemanticsNode()
    }

    @Test
    fun accountDangerZoneShowsDeleteActionFromEmptyState() {
        waitForCardsEmptyState()

        openSettingsRow(rowTag = settingsDeleteAccountRowTag)
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_account_danger_zone_title)).fetchSemanticsNode()
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_account_danger_zone_delete_button)).fetchSemanticsNode()
    }

    @Test
    fun deviceDiagnosticsShowWorkspaceIdFromEmptyState() {
        waitForCardsEmptyState()

        openSettingsRow(rowTag = settingsDeviceDiagnosticsRowTag)
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText(settingsString(SettingsR.string.settings_device_workspace_id_label)).fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun accessCameraUsageDetailsOpenFromEmptyState() {
        waitForCardsEmptyState()

        openSettingsRow(rowTag = settingsAccessRowTag)
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_access_camera_title)).fetchSemanticsNode()
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_access_camera_title)).performClick()
        composeRule.onNodeWithText(settingsString(SettingsR.string.settings_access_usage_label)).fetchSemanticsNode()
    }

    @Test
    fun libraryExportOpensBothFormatsAndBackReturnsToLibrary() {
        waitForCardsEmptyState()

        openLibraryRow(rowTag = libraryExportRowTag, destinationTag = libraryExportScreenTag)
        openScrollableRow(containerTag = libraryExportScreenTag, rowTag = libraryExportNibomoRowTag)
        waitForTagToExist(tag = workspaceExportScreenTag)
        waitForTagToExist(tag = workspacePackageExportPreviewButtonTag)
        composeRule.onNodeWithTag(workspacePackageExportPreviewButtonTag).assertIsNotEnabled()
        waitForTextToExist(text = settingsString(SettingsR.string.settings_export_package_cloud_required))

        pressBack()
        waitForTagToExist(tag = libraryExportScreenTag)
        openScrollableRow(containerTag = libraryExportScreenTag, rowTag = libraryExportAnkiRowTag)
        waitForTagToExist(tag = workspaceExportScreenTag)
        waitForTagToExist(tag = workspacePackageExportPreviewButtonTag)
        composeRule.onNodeWithTag(workspacePackageExportPreviewButtonTag).assertIsNotEnabled()

        pressBack()
        waitForTagToExist(tag = libraryExportScreenTag)
        pressBack()
        waitForTagToExist(tag = libraryScreenTag)
    }

    @Test
    fun workspaceImportShowsCloudRequiredStateFromEmptyState() {
        waitForCardsEmptyState()

        openLibraryRow(rowTag = libraryImportRowTag, destinationTag = libraryImportScreenTag)
        composeRule.onNodeWithTag(libraryImportNibomoRowTag).performClick()
        waitForTagToExist(tag = workspaceImportScreenTag)
        waitForTagToExist(tag = workspaceImportChooseFileButtonTag)
        composeRule.onNodeWithTag(workspaceImportChooseFileButtonTag).assertIsNotEnabled()
        waitForTextToExist(text = settingsString(SettingsR.string.settings_import_cloud_required))
    }

    @Test
    fun reviewShowsAndRatesCardCreatedFromEmptyState() {
        waitForCardsEmptyState()
        createCard(
            frontText = "Review me",
            backText = "Rated from the review screen.",
            tags = listOf("review")
        )

        openReviewTab()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewShowAnswerButtonTag).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag(reviewShowAnswerButtonTag).performClick()
        composeRule.onNodeWithTag(reviewRateGoodButtonTag).performClick()

        waitForTagToExist(tag = reviewEmptyStateTitleTag)
        composeRule.onNodeWithTag(reviewEmptyStateTitleTag).assertTextEquals(
            composeRule.activity.getString(ReviewFeatureR.string.review_empty_nothing_due_title)
        )

        openReviewOptions()
        composeRule.onNodeWithTag(reviewQueueButtonTag).performScrollTo()
            .assertContentDescriptionEquals(reviewQueueContentDescription(1))
        composeRule.onNodeWithTag(reviewModePracticeTag).performClick()
        composeRule.onNodeWithTag(reviewQueueButtonTag).performScrollTo().performClick()
        waitForReviewPreviewCard(frontText = "Review me")
        pressBack()
        waitForTagToExist(reviewOptionsSheetTag)
        composeRule.onNodeWithTag(reviewModePracticeTag).assertIsSelected()
        composeRule.onNodeWithTag(reviewModeTitleTag).assertTextEquals(
            composeRule.activity.getString(ReviewFeatureR.string.review_title)
        )

        composeRule.onNodeWithTag(reviewLaterSettingsButtonTag).performScrollTo().performClick()
        val later = settingsReviewDurationFieldTag(AnalyticsReviewTimingControl.PRACTICE_LATER_IN_LATER_SETTINGS)
        waitForTagToExist(later)
        composeRule.onNodeWithTag(later).performScrollTo()
        replaceTextFieldValue(later, "7:99")
        tapVisibleBackButton()
        assertEquals("7:99", textFieldValue(later))
        pressBack()
        waitForTagToExist(reviewOptionsSheetTag)
        composeRule.onNodeWithTag(reviewLaterSettingsButtonTag).performScrollTo().performClick()
        waitForTagToExist(later)
        assertEquals("7:99", textFieldValue(later))
        replaceTextFieldValue(later, "7:01")
        tapVisibleBackButton()
        waitForTagToExist(reviewOptionsSheetTag)
        composeRule.onNodeWithTag(reviewPracticeSettingsButtonTag).performScrollTo().performClick()
        val practice = settingsReviewDurationFieldTag(AnalyticsReviewTimingControl.PRACTICE_LATER_IN_PRACTICE_SETTINGS)
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) { textFieldValue(practice) == "7:01" }
        tapVisibleBackButton()
        waitForTagToExist(reviewOptionsSheetTag)
        composeRule.onNodeWithTag(reviewModePracticeTag).assertIsSelected()
        closeReviewOptions()
        recreateActivity()

        waitForTagToExist(reviewShowAnswerButtonTag)
        composeRule.onNodeWithTag(reviewModeTitleTag).assertTextEquals(
            composeRule.activity.getString(ReviewFeatureR.string.review_practice_title)
        )
        val firstFront = composeRule.onNodeWithTag(reviewShowAnswerButtonTag).fetchSemanticsNode().id
        composeRule.onNodeWithTag(reviewLaterButtonTag).assertIsDisplayed().performClick()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewShowAnswerButtonTag).fetchSemanticsNodes().any { it.id != firstFront }
        }
        composeRule.onNodeWithTag(reviewShowAnswerButtonTag).performClick()
        composeRule.onNodeWithTag(reviewLaterButtonTag).assertDoesNotExist()
        composeRule.onNodeWithTag(reviewRateGoodButtonTag).performClick()
        waitForTagToExist(reviewShowAnswerButtonTag)
        composeRule.onNodeWithTag(reviewRateGoodButtonTag).assertDoesNotExist()
        composeRule.onNodeWithTag(reviewLaterButtonTag).assertIsDisplayed()
    }

    @Test
    fun reviewScreenShowsFilterAndEditActionsBeforeReveal() {
        waitForCardsEmptyState()
        createReviewOverlayFixtureCard()

        openReviewTab()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewFilterButtonTag).fetchSemanticsNodes().isNotEmpty()
                && composeRule.onAllNodesWithTag(reviewCurrentCardFrontContentTag, useUnmergedTree = true)
                    .fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag(reviewCurrentCardFrontContentTag, useUnmergedTree = true).assertIsDisplayed()
        if (!composeRule.onNodeWithTag(reviewShowAnswerButtonTag).isDisplayed()) {
            composeRule.onNode(hasScrollToNodeAction()).performScrollToNode(hasTestTag(reviewShowAnswerButtonTag))
        }
        composeRule.onNodeWithTag(reviewLaterButtonTag).assertIsDisplayed()
        composeRule.onNodeWithTag(reviewShowAnswerButtonTag).assertIsDisplayed()

        composeRule.onNodeWithTag(reviewFilterButtonTag).fetchSemanticsNode()
        composeRule.onNodeWithText("All cards").fetchSemanticsNode()
        composeRule.onNodeWithTag(reviewEditCardButtonTag).fetchSemanticsNode()
        composeRule.onNodeWithTag(reviewEditBackCardButtonTag).assertDoesNotExist()
        assertTrue(composeRule.onAllNodesWithTag(reviewAiCardButtonTag).fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("Edit card").fetchSemanticsNodes().isEmpty())

        composeRule.onNodeWithTag(reviewFilterButtonTag).performClick()
        composeRule.onNodeWithText("Review scope").fetchSemanticsNode()
        composeRule.onNodeWithText("Review the full local queue").performClick()
        waitForReviewFilterSheetToClose()

        composeRule.onNodeWithTag(reviewTagsButtonTag).performScrollTo().assertIsDisplayed().performClick()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(workspaceTagsSearchFieldTag).fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag(workspaceTagRowTag(tag = "android")).fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun reviewFilterStagesTagsUntilDismissAndAppliesAllCardsAtOnce() {
        waitForCardsEmptyState()
        createCard(frontText = "Alpha review", backText = "Alpha answer", tags = listOf("Alpha"))
        createCard(frontText = "Beta review", backText = "Beta answer", tags = listOf("Beta"))
        createCard(frontText = "Gamma review", backText = "Gamma answer", tags = listOf("Gamma"))

        openReviewTab()
        waitForTagToExist(tag = reviewFilterButtonTag)
        composeRule.onNodeWithTag(reviewFilterButtonTag).performClick()
        waitForTagToExist(tag = reviewFilterSheetTag)
        waitForReviewFilterTagOptions(tags = listOf("Alpha", "Beta", "Gamma"))
        composeRule.onNodeWithTag(reviewFilterAllCardsOptionTag).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Beta")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Gamma")).assertIsOff()

        // Tapping the selected All cards row keeps All cards and closes the sheet.
        composeRule.onNodeWithTag(reviewFilterAllCardsOptionTag).performClick()
        waitForReviewFilterSheetToClose()
        waitForReviewFilterState(
            filterTitle = "All cards",
            count = 3
        )

        // Removing the last selected tag selects All cards instead of an empty selection.
        composeRule.onNodeWithTag(reviewFilterButtonTag).performClick()
        waitForTagToExist(tag = reviewFilterSheetTag)
        waitForReviewFilterTagOptions(tags = listOf("Alpha", "Beta", "Gamma"))
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).performClick()
        composeRule.onNodeWithTag(reviewFilterAllCardsOptionTag).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).performClick()
        composeRule.onNodeWithTag(reviewFilterSheetTag).assertIsDisplayed()
        composeRule.onNodeWithTag(reviewFilterAllCardsOptionTag).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).assertIsOff()

        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).performClick()
        composeRule.onNodeWithTag(reviewFilterSheetTag).assertIsDisplayed()
        composeRule.onNodeWithTag(reviewFilterAllCardsOptionTag).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Beta")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Gamma")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterButtonTag).assertTextEquals("Alpha")
        composeRule.onNodeWithTag(reviewQueueButtonTag).assertDoesNotExist()

        recreateActivity()
        waitForTagToExist(tag = reviewFilterSheetTag)
        waitForReviewFilterTagOptions(tags = listOf("Alpha", "Beta", "Gamma"))
        composeRule.onNodeWithTag(reviewFilterAllCardsOptionTag).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Beta")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Gamma")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterButtonTag).assertTextEquals("Alpha")
        composeRule.onNodeWithTag(reviewQueueButtonTag).assertDoesNotExist()

        val restoredSheet = composeRule.onNodeWithTag(reviewFilterSheetTag)
        val expandedTop = restoredSheet.fetchSemanticsNode().boundsInRoot.top
        pressBack()
        // Back on an expanded Material sheet first collapses it to half height.
        if (restoredSheet.isDisplayed()) {
            assertTrue(restoredSheet.fetchSemanticsNode().boundsInRoot.top > expandedTop)
            pressBack()
        }
        waitForReviewFilterSheetToClose()
        waitForReviewFilterState(
            filterTitle = "Alpha",
            count = 1
        )

        composeRule.onNodeWithTag(reviewFilterButtonTag).performClick()
        waitForTagToExist(tag = reviewFilterSheetTag)
        waitForReviewFilterTagOptions(tags = listOf("Alpha", "Beta", "Gamma"))
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Beta")).performClick()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Beta")).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Gamma")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterButtonTag).assertTextEquals("2 tags")
        composeRule.onNodeWithTag(reviewQueueButtonTag).assertDoesNotExist()

        pressBack()
        waitForReviewFilterSheetToClose()
        waitForReviewFilterState(
            filterTitle = "2 tags",
            count = 2
        )

        openCardsTab()
        openReviewTab()
        waitForReviewFilterState(
            filterTitle = "2 tags",
            count = 2
        )

        // Choosing All cards applies it and closes the sheet without a dismiss gesture.
        composeRule.onNodeWithTag(reviewFilterButtonTag).performClick()
        waitForTagToExist(tag = reviewFilterSheetTag)
        waitForReviewFilterTagOptions(tags = listOf("Alpha", "Beta", "Gamma"))
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Beta")).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Gamma")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterAllCardsOptionTag).performClick()
        waitForReviewFilterSheetToClose()
        waitForReviewFilterState(
            filterTitle = "All cards",
            count = 3
        )

        composeRule.onNodeWithTag(reviewFilterButtonTag).performClick()
        waitForReviewFilterTagOptions(tags = listOf("Alpha", "Beta", "Gamma"))
        composeRule.onNodeWithTag(reviewFilterAllCardsOptionTag).assertIsOn()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Alpha")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Beta")).assertIsOff()
        composeRule.onNodeWithTag(reviewFilterTagOptionTag(tag = "Gamma")).assertIsOff()
    }

    @Test
    fun reviewScreenShowsRatingAndAiActionsAfterReveal() {
        waitForCardsEmptyState()
        createReviewOverlayFixtureCard()

        openReviewTab()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewShowAnswerButtonTag).fetchSemanticsNodes().isNotEmpty()
        }

        composeRule.onNodeWithTag(reviewShowAnswerButtonTag).performClick()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("Again").fetchSemanticsNodes().isNotEmpty()
                && composeRule.onAllNodesWithText("Hard").fetchSemanticsNodes().isNotEmpty()
                && composeRule.onAllNodesWithText("Good").fetchSemanticsNodes().isNotEmpty()
                && composeRule.onAllNodesWithText("Easy").fetchSemanticsNodes().isNotEmpty()
                && composeRule.onAllNodesWithTag(reviewAiCardButtonTag).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag(reviewRateGoodButtonTag).fetchSemanticsNode()
        composeRule.onNodeWithTag(reviewAiCardButtonTag).fetchSemanticsNode()

        for (editButtonTag in listOf(reviewEditBackCardButtonTag, reviewEditCardButtonTag)) {
            composeRule.onNodeWithTag(editButtonTag).performScrollTo().performClick()
            waitForTagToExist(tag = cardEditorFrontSummaryCardTag)
            composeRule.onNodeWithTag(cardEditorFrontSummaryCardTag).performScrollTo().performClick()
            waitForTagToExist(tag = cardEditorFrontTextFieldTag)
            assertEquals(reviewOverlayFixtureFrontText, textFieldValue(tag = cardEditorFrontTextFieldTag))

            tapVisibleBackButton(contentDescriptionResId = CardsFeatureR.string.cards_editor_back_content_description)
            waitForTagToExist(tag = cardEditorFrontSummaryCardTag)
            tapVisibleBackButton(contentDescriptionResId = CardsFeatureR.string.cards_editor_back_content_description)
            waitForTagToExist(tag = reviewRateGoodButtonTag)
            composeRule.onNodeWithTag(reviewRateGoodButtonTag).assertIsDisplayed()
            composeRule.onNodeWithTag(reviewCurrentCardFrontContentTag, useUnmergedTree = true)
                .assertTextEquals(reviewOverlayFixtureFrontText)
        }
    }

    private fun waitForCardsEmptyState() {
        openCardsTab()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("Search cards").fetchSemanticsNodes().isNotEmpty()
                && composeRule.onAllNodesWithText(emptyCardsMessage).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun openReviewTabAndAssertEmptyState() {
        openReviewTab()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewEmptyStateTag).fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag(reviewEmptyStateContentTag).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag(reviewEmptyStateTitleTag).assertTextEquals(
            composeRule.activity.getString(ReviewFeatureR.string.review_empty_no_cards_title)
        )
    }

    private fun openAiTabAndAssertConsentGate() {
        openAiTab()
        assertAiConsentGateIsVisible()
    }

    private fun assertAiConsentGateIsVisible() {
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText(aiString(AiFeatureR.string.ai_consent_title)).fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText(aiString(AiFeatureR.string.ai_consent_accept)).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText(aiString(AiFeatureR.string.ai_consent_title)).fetchSemanticsNode()
    }

    private fun acceptAiConsentAndWaitForConversationSurface() {
        composeRule.onNodeWithText(aiString(AiFeatureR.string.ai_consent_accept)).performClick()
        waitForAiConversationSurface()
    }

    private fun waitForAiConversationSurface() {
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText(aiString(AiFeatureR.string.ai_consent_title)).fetchSemanticsNodes().isEmpty() &&
                countNodesWithTagInAnySemanticsTree(tag = aiConversationSurfaceTag) > 0
        }
    }

    private fun countNodesWithTagInAnySemanticsTree(tag: String): Int {
        val mergedCount: Int = composeRule.onAllNodesWithTag(tag).fetchSemanticsNodes().size
        val unmergedCount: Int = composeRule.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().size
        return maxOf(mergedCount, unmergedCount)
    }

    private fun waitForWorkspaceTagsScreen() {
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(workspaceTagsSearchFieldTag).fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag(workspaceTagRowTag(tag = "storage")).fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag(workspaceTagRowTag(tag = "ui")).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun waitForWorkspaceTagsFilteredResult(tag: String, cardsCount: Int, excludedTag: String) {
        val expectedCardsCountText: String = settingsQuantityString(
            SettingsR.plurals.settings_tag_cards_count,
            cardsCount,
            cardsCount
        )
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            textFieldValue(tag = workspaceTagsSearchFieldTag) == tag &&
                composeRule.onAllNodesWithTag(workspaceTagRowTag(tag = tag)).fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag(
                    testTag = workspaceTagCardsCountTag(tag = tag),
                    useUnmergedTree = true
                )
                    .fetchSemanticsNodes()
                    .any { node ->
                        node.config.getOrNull(SemanticsProperties.Text)?.any { text ->
                            text.text == expectedCardsCountText
                        } == true
                    } &&
                composeRule.onAllNodesWithTag(workspaceTagRowTag(tag = excludedTag)).fetchSemanticsNodes().isEmpty()
        }
    }

    private fun textFieldValue(tag: String): String? {
        return composeRule.onAllNodesWithTag(tag)
            .fetchSemanticsNodes()
            .firstOrNull()
            ?.config
            ?.getOrNull(SemanticsProperties.EditableText)
            ?.text
    }

    private fun createCard(frontText: String, backText: String, tags: List<String>) {
        openCardsTab()
        composeRule.onNodeWithContentDescription("Add card").performClick()
        updateCardText(
            summaryTag = cardEditorFrontSummaryCardTag,
            editorFieldTag = cardEditorFrontTextFieldTag,
            value = frontText
        )
        updateCardText(
            summaryTag = cardEditorBackSummaryCardTag,
            editorFieldTag = cardEditorBackTextFieldTag,
            value = backText
        )
        if (tags.isNotEmpty()) {
            composeRule.onNodeWithText("Tags").performClick()
            tags.forEach { tag ->
                replaceTextFieldValue(tag = cardTagsInputFieldTag, value = tag)
                composeRule.onNodeWithTag(cardTagsAddButtonTag).performScrollTo().performClick()
            }
            tapVisibleBackButton()
        }
        saveCard()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText("Search cards").fetchSemanticsNodes().isNotEmpty()
                && composeRule.onAllNodesWithText(frontText).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun requireCardId(frontText: String): String {
        val application = composeRule.activity.application as FlashcardsApplication
        val cards: List<CardSummary> = runBlocking {
            application.appGraph.cardsRepository.observeCards(
                searchQuery = "",
                filter = CardFilter(tags = emptyList())
            ).first()
        }
        val matchingCards: List<CardSummary> = cards.filter { card ->
            card.frontText == frontText
        }
        require(matchingCards.size == 1) {
            "Expected exactly one test card with front text '$frontText' but found ${matchingCards.size}."
        }
        return matchingCards.single().cardId
    }

    private fun createCardsForWorkspaceSettingsFlows() {
        createCard(
            frontText = "SQLite note",
            backText = "Stored locally.",
            tags = listOf("storage")
        )
        createCard(
            frontText = "Compose note",
            backText = "Rendered declaratively.",
            tags = listOf("ui")
        )
    }

    private fun createReviewOverlayFixtureCard() {
        createCard(
            frontText = reviewOverlayFixtureFrontText,
            backText = "First line.\n\nSecond line that is long enough to require scrolling behind the action overlay.",
            tags = listOf("review", "android")
        )
    }

    private fun openCardsTab() {
        openLibraryRow(rowTag = libraryCardsRowTag)
    }

    private fun openReviewTab() {
        openTopLevelDestination(destinationTag = ReviewDestination.testTag)
    }

    private fun openReviewTabAndWaitForCard() {
        openReviewTab()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewOptionsButtonTag).fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag(reviewShowAnswerButtonTag).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun waitForReviewPreviewCard(frontText: String) {
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewShowAnswerButtonTag).fetchSemanticsNodes().isEmpty() &&
                composeRule.onAllNodesWithText(frontText).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun openAiTab() {
        openTopLevelDestination(destinationTag = AiDestination.testTag)
    }

    private fun recreateActivity() {
        composeRule.activityRule.scenario.recreate()
        composeRule.waitForIdle()
    }

    private fun openCardFilter() {
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodes(
                hasContentDescription("Filter cards").and(other = hasClickAction())
            ).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNode(
            matcher = hasContentDescription("Filter cards").and(other = hasClickAction())
        ).performClick()
    }

    private fun openSettingsTab() {
        openTopLevelDestination(destinationTag = SettingsDestination.testTag)
        popBackToScreen(screenTag = settingsRootScreenTag)
    }

    private fun openLibraryTab() {
        openTopLevelDestination(destinationTag = LibraryDestination.testTag)
        popBackToScreen(screenTag = libraryScreenTag)
    }

    private fun openTopLevelDestination(destinationTag: String) {
        composeRule.onNodeWithTag(testTag = destinationTag).performClick()
    }

    /** A re-selected tab restores its back stack, so the tab's root may sit under sub-screens. */
    private fun popBackToScreen(screenTag: String) {
        repeat(backStackPopLimit) {
            composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
                isScreenVisible(screenTag = screenTag) || isSettingsBackButtonVisible()
            }
            if (isScreenVisible(screenTag = screenTag)) {
                return
            }
            tapSettingsBackButton()
            composeRule.waitForIdle()
        }
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            isScreenVisible(screenTag = screenTag)
        }
    }

    private fun isScreenVisible(screenTag: String): Boolean {
        return composeRule.onAllNodesWithTag(testTag = screenTag).fetchSemanticsNodes().isNotEmpty()
    }

    private fun isSettingsBackButtonVisible(): Boolean {
        return composeRule.onAllNodes(
            matcher = hasContentDescription(settingsString(SettingsR.string.settings_back_content_description)).and(other = hasClickAction())
        ).fetchSemanticsNodes().isNotEmpty()
    }

    private fun tapSettingsBackButton() {
        composeRule.onNode(
            matcher = hasContentDescription(settingsString(SettingsR.string.settings_back_content_description)).and(other = hasClickAction())
        ).performClick()
    }

    private fun updateCardText(summaryTag: String, editorFieldTag: String, value: String) {
        composeRule.onNodeWithTag(summaryTag).performScrollTo()
        composeRule.onNodeWithTag(summaryTag).performClick()
        replaceTextFieldValue(tag = editorFieldTag, value = value)
        tapVisibleBackButton()
    }

    private fun replaceTextFieldValue(tag: String, value: String) {
        waitForTagToExist(tag = tag)
        composeRule.onNodeWithTag(tag).assertIsDisplayed().performClick().assertIsFocused()
        composeRule.onNodeWithTag(tag).performTextReplacement(value)
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            textFieldValue(tag = tag) == value
        }
    }

    private fun saveCard() {
        composeRule.onNode(hasScrollToNodeAction())
            .performScrollToNode(hasTestTag(cardEditorSaveButtonTag))
        composeRule.onNodeWithTag(cardEditorSaveButtonTag)
            .assertIsDisplayed()
            .assertIsEnabled()
            .performClick()
    }

    private fun tapVisibleBackButton() {
        tapVisibleBackButton(contentDescriptionResId = SettingsR.string.settings_back_content_description)
    }

    private fun tapVisibleBackButton(@StringRes contentDescriptionResId: Int) {
        val contentDescription = composeRule.activity.getString(contentDescriptionResId)
        val backButton = composeRule.onNode(
            matcher = hasContentDescription(contentDescription).and(other = hasClickAction())
        )
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            backButton.isDisplayed()
        }
        backButton.performClick()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.runOnIdle {
                composeRule.activity.window.decorView.rootWindowInsets.isVisible(WindowInsets.Type.ime()).not()
            }
        }
    }

    private fun openSettingsRow(rowTag: String) {
        openSettingsTab()
        openScrollableRow(containerTag = settingsRootScreenTag, rowTag = rowTag)
    }

    private fun openSettingsRow(rowTag: String, destinationTag: String) {
        openSettingsRow(rowTag = rowTag)
        waitForTagToExist(tag = destinationTag)
    }

    private fun openLibraryRow(rowTag: String) {
        openLibraryTab()
        openScrollableRow(containerTag = libraryScreenTag, rowTag = rowTag)
    }

    private fun openLibraryRow(rowTag: String, destinationTag: String) {
        openLibraryRow(rowTag = rowTag)
        waitForTagToExist(tag = destinationTag)
    }

    private fun openScrollableRow(containerTag: String, rowTag: String) {
        val rowMatcher = hasTestTag(rowTag).and(other = hasClickAction())

        composeRule.onNodeWithTag(testTag = containerTag)
            .performScrollToNode(matcher = rowMatcher)
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodes(matcher = rowMatcher).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNode(matcher = rowMatcher).performScrollTo()
        composeRule.onNode(matcher = rowMatcher).assertIsDisplayed()
        composeRule.onNode(matcher = rowMatcher).performClick()
        composeRule.waitForIdle()
    }

    private fun scrollToText(text: String) {
        composeRule.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(text))
    }

    private fun scrollToTag(containerTag: String, nodeTag: String) {
        composeRule.onNodeWithTag(testTag = containerTag)
            .performScrollToNode(matcher = hasTestTag(nodeTag))
        composeRule.onNodeWithTag(testTag = nodeTag).performScrollTo()
    }

    private fun waitForTextToExist(text: String) {
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun waitForTagToExist(tag: String) {
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            countNodesWithTagInAnySemanticsTree(tag = tag) > 0
        }
    }

    private fun waitForReviewFilterSheetToClose() {
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewFilterSheetTag).fetchSemanticsNodes().isEmpty()
        }
    }

    /** Filter options load after the sheet opens, so wait for each tag row before asserting on it. */
    private fun waitForReviewFilterTagOptions(tags: List<String>) {
        tags.forEach { tag ->
            waitForTagToExist(tag = reviewFilterTagOptionTag(tag = tag))
        }
    }

    private fun openReviewOptions() {
        composeRule.onNodeWithTag(reviewOptionsButtonTag).assertIsEnabled().performClick()
        waitForTagToExist(reviewOptionsSheetTag)
    }

    private fun closeReviewOptions() {
        composeRule.onNodeWithTag(reviewOptionsCloseButtonTag).performClick()
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodesWithTag(reviewOptionsSheetTag).fetchSemanticsNodes().isEmpty()
        }
    }

    private fun waitForReviewFilterState(filterTitle: String, count: Int) {
        val due = composeRule.activity.resources.getQuantityString(
            ReviewFeatureR.plurals.review_filter_due_badge_content_description, count, count
        )
        composeRule.waitUntil(timeoutMillis = uiTimeoutMillis) {
            composeRule.onAllNodes(
                hasTestTag(reviewFilterButtonTag).and(hasText(filterTitle))
            ).fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodes(hasContentDescription(due), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag(reviewFilterButtonTag).assertTextEquals(filterTitle)
        composeRule.onNodeWithContentDescription(due, useUnmergedTree = true).assertIsDisplayed()
        openReviewOptions()
        composeRule.onNodeWithTag(reviewQueueButtonTag).performScrollTo()
            .assertContentDescriptionEquals(reviewQueueContentDescription(count))
        closeReviewOptions()
    }

    private fun reviewQueueContentDescription(count: Int): String {
        return composeRule.activity.resources.getQuantityString(
            ReviewFeatureR.plurals.review_queue_button_content_description,
            count,
            count
        )
    }

    private fun aiString(@StringRes resId: Int): String {
        return composeRule.activity.getString(resId)
    }

    private fun settingsString(@StringRes resId: Int, vararg args: Any): String {
        return composeRule.activity.getString(resId, *args)
    }

    private fun settingsQuantityString(@PluralsRes resId: Int, quantity: Int, vararg args: Any): String {
        return composeRule.activity.resources.getQuantityString(resId, quantity, *args)
    }
}
