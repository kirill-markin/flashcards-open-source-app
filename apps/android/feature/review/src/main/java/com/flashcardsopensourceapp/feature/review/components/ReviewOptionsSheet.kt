package com.flashcardsopensourceapp.feature.review

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.FormatListBulleted
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SheetValue
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReviewOptionsSheet(
    selection: AnalyticsReviewMode,
    queueCount: Int,
    leaderboard: ReviewLeaderboardBadgeState?,
    onSelect: (AnalyticsReviewMode) -> Unit,
    onOpenPreview: () -> Unit,
    onOpenLeaderboard: () -> Unit,
    onOpenLaterSettings: () -> Unit,
    onOpenPracticeSettings: () -> Unit,
    onClose: () -> Unit
) {
    val title = stringResource(R.string.review_options_title)
    val queueDescription = pluralStringResource(R.plurals.review_queue_button_content_description, queueCount, queueCount)
    val sheetState = rememberBottomSheetState(
        initialValue = SheetValue.Hidden,
        enabledValues = setOf(SheetValue.Hidden, SheetValue.Expanded)
    )
    val closeFocus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current

    ModalBottomSheet(
        onDismissRequest = {},
        sheetState = sheetState,
        sheetGesturesEnabled = false,
        dragHandle = null,
        properties = ModalBottomSheetProperties(
            shouldDismissOnBackPress = false,
            shouldDismissOnClickOutside = false
        ),
        modifier = Modifier.testTag(reviewOptionsSheetTag).semantics {
            paneTitle = title
            testTagsAsResourceId = true
        }
    ) {
        LaunchedEffect(Unit) {
            keyboard?.hide()
            closeFocus.requestFocus()
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 8.dp)
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier.weight(1f).semantics { heading() }
            )
            IconButton(
                onClick = onClose,
                modifier = Modifier.focusRequester(closeFocus).testTag(reviewOptionsCloseButtonTag)
            ) {
                Icon(Icons.Outlined.Close, contentDescription = stringResource(R.string.review_options_close_content_description))
            }
        }
        Column(modifier = Modifier.verticalScroll(rememberScrollState()).padding(bottom = 16.dp)) {
            Text(
                text = stringResource(R.string.review_mode_title),
                style = MaterialTheme.typography.titleSmall,
                modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp).semantics { heading() }
            )
            SingleChoiceSegmentedButtonRow(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)
            ) {
                val modes = AnalyticsReviewMode.entries
                modes.forEachIndexed { index, mode ->
                    val tag = when (mode) {
                        AnalyticsReviewMode.REVIEW -> reviewModeReviewTag
                        AnalyticsReviewMode.PRACTICE -> reviewModePracticeTag
                    }
                    SegmentedButton(
                        selected = mode == selection,
                        onClick = { onSelect(mode) },
                        shape = SegmentedButtonDefaults.itemShape(index = index, count = modes.size),
                        modifier = Modifier.testTag(tag),
                        label = { Text(stringResource(mode.titleResource)) }
                    )
                }
            }
            Text(
                text = stringResource(selection.descriptionResource),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier
                    .padding(start = 16.dp, end = 16.dp, bottom = 16.dp)
                    .testTag(reviewModeDescriptionTag)
                    .semantics { liveRegion = LiveRegionMode.Polite }
            )
            HorizontalDivider()
            ListItem(
                content = { Text(stringResource(R.string.review_queue_title)) },
                leadingContent = { Icon(Icons.AutoMirrored.Outlined.FormatListBulleted, contentDescription = null) },
                modifier = Modifier
                    .testTag(reviewQueueButtonTag)
                    .semantics { contentDescription = queueDescription }
                    .clickable(role = Role.Button, onClick = onOpenPreview)
            )
            if (leaderboard != null) {
                ReviewLeaderboardAction(
                    reviewLeaderboardBadge = leaderboard,
                    label = stringResource(R.string.review_options_leaderboard),
                    onOpenLeaderboard = onOpenLeaderboard
                )
            }
            HorizontalDivider()
            Text(
                text = stringResource(R.string.review_options_advanced),
                style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp).semantics { heading() }
            )
            ListItem(
                content = { Text(stringResource(R.string.review_options_later_settings)) },
                leadingContent = { Icon(Icons.Outlined.Schedule, contentDescription = null) },
                modifier = Modifier.testTag(reviewLaterSettingsButtonTag)
                    .clickable(role = Role.Button, onClick = onOpenLaterSettings)
            )
            ListItem(
                content = { Text(stringResource(R.string.review_options_practice_settings)) },
                leadingContent = { Icon(Icons.Outlined.Tune, contentDescription = null) },
                modifier = Modifier.testTag(reviewPracticeSettingsButtonTag)
                    .clickable(role = Role.Button, onClick = onOpenPracticeSettings)
            )
        }
    }
}
