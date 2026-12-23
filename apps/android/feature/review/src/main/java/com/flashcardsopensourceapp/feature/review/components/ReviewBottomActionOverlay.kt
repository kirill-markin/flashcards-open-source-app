package com.flashcardsopensourceapp.feature.review

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.CornerSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonColors
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsOrange
import com.flashcardsopensourceapp.core.ui.theme.LocalFlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.displayedAccentColor
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating

internal val reviewBottomOverlayBottomPadding = 12.dp
internal val reviewActionSpacing = 12.dp
internal val reviewStudyButtonMinHeight = 48.dp
internal val reviewShowAnswerButtonMinHeight = 64.dp
private val reviewRatingButtonMinHeight = 68.dp
internal val reviewRatingGridMinHeight = reviewRatingButtonMinHeight * 2 + reviewActionSpacing
private val reviewRatingShape = RoundedCornerShape(14.dp)
private val reviewRatingOuterCorner = CornerSize(32.dp)

@Composable
internal fun ReviewBottomActionOverlay(
    modifier: Modifier,
    currentCard: PreparedReviewCardPresentation,
    isAnswerVisible: Boolean,
    actionSpacing: Dp,
    onUndo: (() -> Unit)?,
    onLater: (() -> Unit)?,
    onHideAnswer: () -> Unit,
    contentPadding: PaddingValues,
    onRevealAnswer: () -> Unit,
    onGuideTargetPositioned: (LayoutCoordinates) -> Unit,
    onRate: (ReviewRating) -> Unit
) {
    val appearance = LocalFlashcardsAppearance.current
    val defaultAccent = remember(appearance) {
        displayedAccentColor(color = FlashcardsOrange, appearance = appearance)
    }
    val colorScheme = MaterialTheme.colorScheme
    val buttonColors = ButtonDefaults.buttonColors(
        contentColor = if (colorScheme.primary == defaultAccent) Color.White else colorScheme.onPrimary
    )

    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(
                brush = Brush.verticalGradient(
                    colors = listOf(
                        colorScheme.surface.copy(alpha = 0f),
                        colorScheme.surface.copy(alpha = 0.84f)
                    ),
                    endY = with(LocalDensity.current) {
                        (contentPadding.calculateTopPadding() + reviewStudyButtonMinHeight / 2).toPx()
                    }
                )
            )
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(actionSpacing),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(contentPadding)
        ) {
            if (isAnswerVisible) {
                ReviewStudyButton(
                    label = stringResource(R.string.review_hide_answer),
                    description = stringResource(R.string.review_hide_answer_content_description),
                    icon = Icons.AutoMirrored.Outlined.ArrowBack,
                    onClick = onHideAnswer,
                    modifier = Modifier.align(Alignment.Start).testTag(reviewHideAnswerButtonTag)
                )
                ReviewAnswerButtonGrid(
                    answerOptions = currentCard.answerOptions,
                    buttonColors = buttonColors,
                    onGuideTargetPositioned = onGuideTargetPositioned,
                    onRate = onRate
                )
            } else {
                if (onUndo != null || onLater != null) {
                    ReviewFrontActions(onUndo = onUndo, onLater = onLater, modifier = Modifier)
                }
                Button(
                    onClick = onRevealAnswer,
                    colors = buttonColors,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = reviewShowAnswerButtonMinHeight)
                        .testTag(reviewShowAnswerButtonTag)
                        .onGloballyPositioned(onGuideTargetPositioned)
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(
                            painter = painterResource(id = R.drawable.review_visibility_rounded),
                            contentDescription = null
                        )
                        Text(
                            text = stringResource(id = R.string.review_show_answer),
                            style = MaterialTheme.typography.titleMediumEmphasized,
                            fontWeight = FontWeight.Bold,
                            textAlign = TextAlign.Center
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun ReviewFrontActions(
    onUndo: (() -> Unit)?,
    onLater: (() -> Unit)?,
    modifier: Modifier
) {
    Row(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = if (onUndo == null) Arrangement.End else Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically
    ) {
        // Replacing the target must cancel any press still in progress.
        if (onUndo != null) key(onUndo) {
            ReviewStudyButton(
                label = stringResource(R.string.review_undo),
                description = stringResource(R.string.review_undo_content_description),
                icon = Icons.AutoMirrored.Outlined.Undo,
                onClick = onUndo,
                modifier = Modifier.weight(1f, fill = false).testTag(reviewUndoButtonTag)
            )
        }
        if (onLater != null) {
            ReviewStudyButton(
                label = stringResource(R.string.review_later),
                description = stringResource(R.string.review_later_content_description),
                icon = Icons.Outlined.Schedule,
                onClick = onLater,
                modifier = Modifier.weight(1f, fill = false).testTag(reviewLaterButtonTag)
            )
        }
    }
}

@Composable
private fun ReviewStudyButton(
    label: String,
    description: String,
    icon: ImageVector,
    onClick: () -> Unit,
    modifier: Modifier
) {
    TextButton(
        onClick = onClick,
        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.onSurface),
        modifier = modifier.heightIn(min = reviewStudyButtonMinHeight).semantics { contentDescription = description }
    ) {
        Icon(icon, contentDescription = null)
        Text(label, modifier = Modifier.padding(start = 8.dp))
    }
}

@Composable
private fun ReviewAnswerButtonGrid(
    answerOptions: List<PreparedReviewAnswerOption>,
    buttonColors: ButtonColors,
    onGuideTargetPositioned: (LayoutCoordinates) -> Unit,
    onRate: (ReviewRating) -> Unit
) {
    Column(
        verticalArrangement = Arrangement.spacedBy(reviewActionSpacing),
        modifier = Modifier.fillMaxWidth()
    ) {
        answerOptions.chunked(size = 2).forEach { rowOptions ->
            Row(
                horizontalArrangement = Arrangement.spacedBy(reviewActionSpacing),
                modifier = Modifier.fillMaxWidth()
            ) {
                rowOptions.forEach { option ->
                    RatingButton(
                        option = option,
                        buttonColors = buttonColors,
                        onClick = { onRate(option.rating) },
                        modifier = if (option.rating == ReviewRating.AGAIN) {
                            Modifier.weight(1f).onGloballyPositioned(onGuideTargetPositioned)
                        } else {
                            Modifier.weight(1f)
                        }
                    )
                }

                if (rowOptions.size == 1) {
                    Spacer(modifier = Modifier.weight(1f))
                }
            }
        }
    }
}

private data class ReviewRatingPresentation(
    val icon: Int,
    val shape: RoundedCornerShape
)

private fun reviewRatingPresentation(rating: ReviewRating): ReviewRatingPresentation {
    return when (rating) {
        ReviewRating.AGAIN -> ReviewRatingPresentation(
            icon = R.drawable.review_autorenew_rounded,
            shape = reviewRatingShape.copy(topStart = reviewRatingOuterCorner)
        )

        ReviewRating.HARD -> ReviewRatingPresentation(
            icon = R.drawable.review_hourglass_bottom_rounded,
            shape = reviewRatingShape.copy(topEnd = reviewRatingOuterCorner)
        )

        ReviewRating.GOOD -> ReviewRatingPresentation(
            icon = R.drawable.review_check_circle_rounded,
            shape = reviewRatingShape.copy(bottomStart = reviewRatingOuterCorner)
        )

        ReviewRating.EASY -> ReviewRatingPresentation(
            icon = R.drawable.review_auto_awesome_rounded,
            shape = reviewRatingShape.copy(bottomEnd = reviewRatingOuterCorner)
        )
    }
}

@Composable
private fun RatingButton(
    option: PreparedReviewAnswerOption,
    buttonColors: ButtonColors,
    onClick: () -> Unit,
    modifier: Modifier
) {
    val presentation = reviewRatingPresentation(rating = option.rating)
    val title = when (option.rating) {
        ReviewRating.AGAIN -> stringResource(id = R.string.review_again)
        ReviewRating.HARD -> stringResource(id = R.string.review_hard)
        ReviewRating.GOOD -> stringResource(id = R.string.review_good)
        ReviewRating.EASY -> stringResource(id = R.string.review_easy)
    }

    Button(
        onClick = onClick,
        shape = presentation.shape,
        colors = buttonColors,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
        modifier = modifier
            .testTag(
                when (option.rating) {
                    ReviewRating.AGAIN -> reviewRateAgainButtonTag
                    ReviewRating.HARD -> reviewRateHardButtonTag
                    ReviewRating.GOOD -> reviewRateGoodButtonTag
                    ReviewRating.EASY -> reviewRateEasyButtonTag
                }
            )
            .heightIn(min = reviewRatingButtonMinHeight)
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Icon(
                    painter = painterResource(id = presentation.icon),
                    contentDescription = null
                )
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleMediumEmphasized,
                    textAlign = TextAlign.Center
                )
            }
            Text(
                text = option.intervalDescription,
                style = MaterialTheme.typography.labelSmall,
                textAlign = TextAlign.Center
            )
        }
    }
}
