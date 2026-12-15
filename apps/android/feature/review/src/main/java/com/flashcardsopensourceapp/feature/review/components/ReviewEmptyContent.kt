package com.flashcardsopensourceapp.feature.review

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter

private val reviewEmptyStateMaxWidth = 420.dp

@Composable
internal fun ReviewEmptyContent(
    emptyState: ReviewEmptyState,
    mode: AnalyticsReviewMode,
    selectedFilter: ReviewFilter,
    selectedFilterTitle: String,
    onCreateCard: () -> Unit,
    onCreateCardWithAi: () -> Unit,
    cardAdditionGuideClearance: Dp,
    onAiButtonPositioned: (LayoutCoordinates) -> Unit,
    onBrowsePublicDecks: () -> Unit,
    onSwitchToAllCards: () -> Unit,
    modifier: Modifier
) {
    val resources = LocalResources.current
    val locale = currentResourceLocale(resources = resources)
    val title = when {
        emptyState.isWorkspaceEmpty -> stringResource(R.string.review_empty_no_cards_title)
        mode == AnalyticsReviewMode.PRACTICE -> stringResource(R.string.review_preview_empty_title)
        selectedFilter == ReviewFilter.AllCards -> stringResource(R.string.review_empty_nothing_due_title)
        else -> stringResource(
            R.string.review_empty_nothing_due_in_filter_title,
            bidiWrap(
                text = reviewFilterScopeLabel(
                    selectedFilter = selectedFilter,
                    selectedFilterTitle = selectedFilterTitle,
                    locale = locale
                ),
                locale = locale
            )
        )
    }

    Box(contentAlignment = Alignment.Center, modifier = modifier.testTag(reviewEmptyStateTag)) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(20.dp),
            modifier = Modifier
                .widthIn(max = reviewEmptyStateMaxWidth)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .testTag(reviewEmptyStateContentTag)
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.headlineSmall,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.testTag(reviewEmptyStateTitleTag)
                )
                emptyState.nextDueAtMillis?.let { dueAtMillis ->
                    Text(
                        text = stringResource(
                            R.string.review_empty_next_due,
                            bidiWrap(
                                text = ReviewTextProvider(resources = resources).dueLabel(dueAtMillis = dueAtMillis),
                                locale = locale
                            )
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.testTag(reviewEmptyNextDueTag)
                    )
                }
            }

            Column(
                modifier = Modifier.padding(top = cardAdditionGuideClearance),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                val dueCount = emptyState.allCardsDueCount
                if (dueCount > 0) {
                    EmptyReviewAction(
                        text = pluralStringResource(R.plurals.review_empty_review_all_cards, dueCount, dueCount),
                        onClick = onSwitchToAllCards,
                        modifier = Modifier.testTag(reviewEmptyReviewAllCardsButtonTag)
                    )
                }
                EmptyReviewAction(
                    text = stringResource(R.string.review_create_cards_with_ai),
                    onClick = onCreateCardWithAi,
                    modifier = Modifier.testTag(reviewEmptyCreateWithAiButtonTag).onGloballyPositioned(onAiButtonPositioned)
                )
                EmptyReviewAction(
                    text = stringResource(R.string.review_browse_public_decks),
                    onClick = onBrowsePublicDecks,
                    modifier = Modifier.testTag(reviewEmptyBrowsePublicDecksButtonTag)
                )
                EmptyReviewAction(
                    text = stringResource(R.string.review_create_card_manually),
                    onClick = onCreateCard,
                    modifier = Modifier.testTag(reviewEmptyCreateManuallyButtonTag)
                )
            }
        }
    }
}

@Composable
private fun EmptyReviewAction(text: String, onClick: () -> Unit, modifier: Modifier) {
    OutlinedButton(onClick = onClick, modifier = modifier.fillMaxWidth()) {
        Text(text = text, textAlign = TextAlign.Center)
    }
}
