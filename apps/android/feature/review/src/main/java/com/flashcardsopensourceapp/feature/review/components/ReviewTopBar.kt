package com.flashcardsopensourceapp.feature.review

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material3.Badge
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.LocalFlashcardsAppearance
import java.text.NumberFormat

private val reviewTopBarFilterLabelMaxWidth = 80.dp
private val reviewTopBarFilterSpacing = 8.dp
private val reviewLeaderboardTrophyDarkColor = Color(0xFFFFD60A)
private val reviewLeaderboardTrophyLightColor = Color(0xFFC98A00)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReviewTopBar(
    stylePreviewAction: @Composable () -> Unit,
    isLoading: Boolean,
    remainingCount: Int,
    mode: AnalyticsReviewMode,
    showLeaderboard: Boolean,
    optionsFocusRequester: FocusRequester,
    reviewLeaderboardBadge: ReviewLeaderboardBadgeState,
    reviewProgressBadge: ReviewProgressBadgeState,
    selectedFilterTitle: String,
    onOpenFilter: () -> Unit,
    onOpenOptions: () -> Unit,
    onOpenLeaderboard: () -> Unit,
    onOpenProgress: () -> Unit
) {
    val resources = LocalContext.current.resources
    val progressBadgeContentDescription = resources.getQuantityString(
        R.plurals.review_progress_badge_content_description,
        reviewProgressBadge.streakDays,
        reviewProgressBadge.streakDays
    )
    val progressBadgeStateDescription = stringResource(
        id = if (reviewProgressBadge.hasReviewedToday) {
            R.string.review_progress_badge_reviewed_today
        } else {
            R.string.review_progress_badge_not_reviewed_today
        }
    )

    val configuration = LocalConfiguration.current
    val separateFilter = configuration.screenWidthDp < 380 || configuration.fontScale > 1.15f
    val filter: @Composable () -> Unit = {
        FilterChip(
            selected = false,
            enabled = !isLoading,
            onClick = onOpenFilter,
            shape = CircleShape,
            border = null,
            colors = FilterChipDefaults.filterChipColors(
                containerColor = MaterialTheme.colorScheme.secondaryContainer,
                labelColor = MaterialTheme.colorScheme.onSecondaryContainer,
                iconColor = MaterialTheme.colorScheme.onSecondaryContainer
            ),
            label = {
                Text(
                    text = selectedFilterTitle,
                    modifier = if (separateFilter) Modifier else Modifier.widthIn(max = reviewTopBarFilterLabelMaxWidth),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            },
            leadingIcon = {
                Icon(
                    painter = painterResource(id = R.drawable.review_filter_list_rounded),
                    contentDescription = null
                )
            },
            trailingIcon = if (remainingCount > 0) {
                { ReviewFilterDueBadge(count = remainingCount) }
            } else {
                null
            },
            modifier = Modifier.testTag(reviewFilterButtonTag)
        )
    }

    Column {
        TopAppBar(
            title = {
                Text(
                    text = stringResource(mode.titleResource),
                    style = MaterialTheme.typography.headlineSmallEmphasized,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag(reviewModeTitleTag).semantics { heading() }
                )
            },
            actions = {
                if (!separateFilter) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(reviewTopBarFilterSpacing),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        stylePreviewAction()
                        filter()
                    }
                }
                if (showLeaderboard) {
                    ReviewLeaderboardAction(
                        reviewLeaderboardBadge = reviewLeaderboardBadge,
                        label = null,
                        onOpenLeaderboard = onOpenLeaderboard
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .testTag(reviewProgressBadgeTag)
                        .semantics {
                            contentDescription = progressBadgeContentDescription
                            stateDescription = progressBadgeStateDescription
                        }
                        .clip(CircleShape)
                        .clickable(
                            enabled = reviewProgressBadge.isInteractive,
                            onClick = onOpenProgress
                        )
                        .heightIn(min = 48.dp)
                        .padding(start = 8.dp, end = 8.dp)
                ) {
                    Icon(
                        painter = painterResource(id = R.drawable.review_local_fire_department_rounded),
                        contentDescription = null,
                        tint = if (reviewProgressBadge.hasReviewedToday) {
                            MaterialTheme.colorScheme.primary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        }
                    )
                    Text(text = formatReviewProgressBadgeValue(streakDays = reviewProgressBadge.streakDays))
                }
                IconButton(
                    onClick = onOpenOptions,
                    enabled = !isLoading,
                    modifier = Modifier.focusRequester(optionsFocusRequester).testTag(reviewOptionsButtonTag)
                ) {
                    Icon(
                        imageVector = Icons.Outlined.MoreHoriz,
                        contentDescription = stringResource(R.string.review_options_open_content_description)
                    )
                }
            }
        )
        if (separateFilter) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(reviewTopBarFilterSpacing),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Box(Modifier.weight(1f, fill = false)) { filter() }
                stylePreviewAction()
            }
        }
    }
}

@Composable
private fun ReviewFilterDueBadge(count: Int) {
    val badgeContentDescription = pluralStringResource(
        R.plurals.review_filter_due_badge_content_description,
        count,
        count
    )
    val locale = LocalConfiguration.current.locales[0]
    val countFormatter = remember(locale) { NumberFormat.getIntegerInstance(locale) }
    Badge(
        modifier = Modifier.clearAndSetSemantics {
            contentDescription = badgeContentDescription
        }
    ) {
        Text(text = countFormatter.format(count))
    }
}

@Composable
internal fun ReviewLeaderboardAction(
    reviewLeaderboardBadge: ReviewLeaderboardBadgeState,
    label: String?,
    onOpenLeaderboard: () -> Unit
) {
    val rank = reviewLeaderboardBadge.rank
    val contentDescription = if (rank == null) {
        stringResource(id = R.string.review_leaderboard_shortcut_content_description)
    } else {
        stringResource(
            id = R.string.review_leaderboard_shortcut_rank_content_description,
            rank
        )
    }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .then(if (label == null) Modifier else Modifier.fillMaxWidth())
            .testTag(reviewLeaderboardShortcutTag)
            .semantics {
                this.contentDescription = contentDescription
            }
            .then(if (label == null) Modifier.clip(CircleShape) else Modifier)
            .clickable(
                enabled = reviewLeaderboardBadge.isInteractive,
                onClick = onOpenLeaderboard
            )
            .heightIn(min = if (label == null) 48.dp else 56.dp)
            .widthIn(min = 48.dp)
            .padding(horizontal = if (label == null) 8.dp else 16.dp)
    ) {
        Icon(
            painter = painterResource(id = R.drawable.review_trophy_rounded),
            contentDescription = null,
            tint = when (LocalFlashcardsAppearance.current) {
                FlashcardsAppearance.DARK -> reviewLeaderboardTrophyDarkColor
                FlashcardsAppearance.LIGHT -> reviewLeaderboardTrophyLightColor
            }
        )
        if (label != null) {
            Text(text = label, modifier = Modifier.weight(1f).padding(start = 12.dp))
        }
        if (rank != null) {
            Text(text = rank.toString())
        }
    }
}
