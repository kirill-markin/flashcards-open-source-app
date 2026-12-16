package com.flashcardsopensourceapp.feature.progress.sections

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.CornerBasedShape
import androidx.compose.foundation.shape.CornerSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AcUnit
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.LocalFireDepartment
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.LocalFlashcardsAppearance
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakDayState
import com.flashcardsopensourceapp.feature.progress.ProgressFreezeBankUiState
import com.flashcardsopensourceapp.feature.progress.ProgressStreakDayUiState
import com.flashcardsopensourceapp.feature.progress.ProgressStreakSectionUiState
import com.flashcardsopensourceapp.feature.progress.ProgressSummaryUiState
import com.flashcardsopensourceapp.feature.progress.R

private const val progressStreakOverflowThreshold: Int = 99
private val streakChipGap = 8.dp
private val streakChipPadding = 12.dp
private val streakChipCorner = 24.dp
private val streakChipJoinCorner = CornerSize(6.dp)
private val streakIconSize = 32.dp
private val freezeIconSize = 28.dp
private val freezeHelpTargetSize = 48.dp
private const val freezeChipWeight: Float = 1.25f
private val frozenStreakBorderColor = Color(0xFF90CAF9)
private val frozenStreakContentColor = Color(0xFF1E88E5)
// A white disk disappears on the white Light card, so Light uses a pale ice tint.
private val frozenStreakLightBackgroundColor = Color(0xFFE6F4FF)

@Composable
internal fun StreakSectionCard(
    summary: ProgressSummaryUiState,
    uiState: ProgressStreakSectionUiState
) {
    Card(
        modifier = Modifier
            .fillMaxWidth()
            .testTag(progressStreakSectionTag),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainer
        ),
        shape = progressSectionShape
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 16.dp)
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 20.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Text(
                    text = stringResource(id = R.string.progress_streak_title),
                    style = MaterialTheme.typography.headlineSmallEmphasized,
                    fontWeight = FontWeight.Bold
                )
                Text(
                    text = stringResource(id = R.string.progress_streak_subtitle),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyMedium
                )
            }

            Box(Modifier.padding(horizontal = 20.dp)) {
                ProgressStreakSummary(
                    summary = summary,
                    freezeBankSummary = uiState.freezeBankSummary
                )
            }

            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                // Keep two digits readable at the minimum text size, even in a narrow split window.
                val minimumDatesWidth = 26.dp * 7
                val calendarPadding = ((maxWidth - minimumDatesWidth) / 2).coerceIn(0.dp, 20.dp)
                val spaceForGaps = maxWidth - minimumDatesWidth - calendarPadding * 2
                val columnGap = (spaceForGaps / 6).coerceIn(0.dp, 8.dp)
                Column(
                    modifier = Modifier.padding(horizontal = calendarPadding),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(columnGap),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        uiState.weekdayLabels.forEach { label ->
                            Text(
                                text = label,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                style = MaterialTheme.typography.labelMedium,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.weight(1f)
                            )
                        }
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        uiState.weeks.forEach { week ->
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(columnGap),
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                week.days.forEach { day ->
                                    StreakDayCell(
                                        day = day,
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ProgressStreakSummary(
    summary: ProgressSummaryUiState,
    freezeBankSummary: ProgressFreezeBankUiState?
) {
    if (summary !is ProgressSummaryUiState.Loaded) return

    val valueStyle = MaterialTheme.typography.headlineMediumEmphasized.copy(fontWeight = FontWeight.SemiBold)
    val streakValue = formatProgressStreakValue(streakDays = summary.summary.currentStreakDays)
    val freezeValue = freezeBankSummary?.let {
        stringResource(
            id = R.string.progress_streak_freeze_bank_value,
            it.availableCredits,
            it.capacity
        )
    }
    val textMeasurer = rememberTextMeasurer()
    val density = LocalDensity.current

    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val joinChips = if (freezeValue == null) {
            false
        } else {
            val streakMinWidth = with(density) {
                textMeasurer.measure(text = streakValue, style = valueStyle, softWrap = false).size.width.toDp()
            } + streakChipPadding * 2 + streakIconSize + streakChipGap
            val freezeMinWidth = with(density) {
                textMeasurer.measure(text = freezeValue, style = valueStyle, softWrap = false).size.width.toDp()
            } + streakChipPadding + freezeIconSize + streakChipGap + freezeHelpTargetSize
            val streakWidth = (maxWidth - streakChipGap) / (1f + freezeChipWeight)
            streakWidth >= streakMinWidth && streakWidth * freezeChipWeight >= freezeMinWidth
        }

        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(streakChipGap),
            verticalArrangement = Arrangement.spacedBy(streakChipGap),
            maxItemsInEachRow = if (joinChips) 2 else 1,
            modifier = Modifier.fillMaxWidth()
        ) {
            val outerShape = RoundedCornerShape(streakChipCorner)
            ProgressStreakValueChip(
                summary = summary,
                value = streakValue,
                valueStyle = valueStyle,
                shape = if (joinChips) {
                    outerShape.copy(topEnd = streakChipJoinCorner, bottomEnd = streakChipJoinCorner)
                } else {
                    outerShape
                },
                modifier = Modifier.weight(1f)
            )

            if (freezeBankSummary != null && freezeValue != null) {
                ProgressFreezeBankChip(
                    freezeBank = freezeBankSummary,
                    value = freezeValue,
                    valueStyle = valueStyle,
                    shape = if (joinChips) {
                        outerShape.copy(topStart = streakChipJoinCorner, bottomStart = streakChipJoinCorner)
                    } else {
                        outerShape
                    },
                    modifier = Modifier.weight(freezeChipWeight)
                )
            }
        }
    }
}

@Composable
private fun ProgressStreakValueChip(
    summary: ProgressSummaryUiState.Loaded,
    value: String,
    valueStyle: TextStyle,
    shape: CornerBasedShape,
    modifier: Modifier
) {
    val streakDays = summary.summary.currentStreakDays
    val contentColor = if (summary.summary.hasReviewedToday) {
        MaterialTheme.colorScheme.primary
    } else {
        MaterialTheme.colorScheme.onSurface
    }
    val contentDescription = pluralStringResource(
        id = R.plurals.progress_streak_summary_content_description,
        count = streakDays,
        streakDays
    )
    val stateDescription = stringResource(
        id = if (summary.summary.hasReviewedToday) {
            R.string.progress_streak_summary_reviewed_today
        } else {
            R.string.progress_streak_summary_not_reviewed_today
        }
    )

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(streakChipGap),
        modifier = modifier
            .heightIn(min = 64.dp)
            .semantics(mergeDescendants = true) {
                this.contentDescription = contentDescription
                this.stateDescription = stateDescription
            }
            .clip(shape)
            .background(MaterialTheme.colorScheme.surfaceContainerHigh)
            .padding(horizontal = streakChipPadding, vertical = 8.dp)
    ) {
        Icon(
            painter = painterResource(id = R.drawable.ms_local_fire_department_filled),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.primary,
            modifier = Modifier.size(streakIconSize)
        )
        Text(
            text = value,
            color = contentColor,
            style = valueStyle
        )
    }
}

@Composable
private fun ProgressFreezeBankChip(
    freezeBank: ProgressFreezeBankUiState,
    value: String,
    valueStyle: TextStyle,
    shape: CornerBasedShape,
    modifier: Modifier
) {
    var isInfoDialogVisible by rememberSaveable { mutableStateOf(false) }
    val contentDescription = stringResource(
        id = R.string.progress_streak_freeze_bank_content_description,
        freezeBank.availableCredits,
        freezeBank.capacity
    )

    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = modifier
            .heightIn(min = 64.dp)
            .clip(shape)
            .background(MaterialTheme.colorScheme.surfaceContainerHigh)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(streakChipGap),
            modifier = Modifier
                .weight(1f, fill = false)
                .semantics(mergeDescendants = true) {
                    this.contentDescription = contentDescription
                }
                .padding(start = streakChipPadding, top = 8.dp, bottom = 8.dp)
        ) {
            Icon(
                painter = painterResource(id = R.drawable.ms_ac_unit),
                contentDescription = null,
                tint = when (LocalFlashcardsAppearance.current) {
                    FlashcardsAppearance.DARK -> frozenStreakBorderColor
                    FlashcardsAppearance.LIGHT -> frozenStreakContentColor
                },
                modifier = Modifier.size(freezeIconSize)
            )
            Text(
                text = value,
                style = valueStyle
            )
        }
        IconButton(
            onClick = { isInfoDialogVisible = true },
            modifier = Modifier.size(freezeHelpTargetSize)
        ) {
            Icon(
                imageVector = Icons.Outlined.Info,
                contentDescription = stringResource(
                    id = R.string.progress_streak_freeze_bank_info_button_content_description
                ),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(18.dp)
            )
        }
    }

    if (isInfoDialogVisible) {
        AlertDialog(
            onDismissRequest = { isInfoDialogVisible = false },
            confirmButton = {
                TextButton(onClick = { isInfoDialogVisible = false }) {
                    Text(stringResource(id = R.string.progress_streak_freeze_bank_info_dismiss))
                }
            },
            title = {
                Text(stringResource(id = R.string.progress_streak_freeze_bank_info_title))
            },
            text = {
                Text(
                    stringResource(
                        id = R.string.progress_streak_freeze_bank_info_body,
                        freezeBank.availableCredits,
                        freezeBank.capacity,
                        freezeBank.nextCreditProgressUnits,
                        freezeBank.nextCreditRequiredUnits
                    )
                )
            }
        )
    }
}

@Composable
private fun StreakDayCell(
    day: ProgressStreakDayUiState,
    modifier: Modifier
) {
    val state = day.state
    val date = day.date
    val highlightColor = when {
        state == CloudProgressStreakDayState.REVIEWED -> Color.Transparent
        state == CloudProgressStreakDayState.FROZEN -> Color.Transparent
        day.isToday -> MaterialTheme.colorScheme.primary.copy(alpha = 0.16f)
        else -> Color.Transparent
    }
    val markerColor = MaterialTheme.colorScheme.primary
    val markerContentColor = MaterialTheme.colorScheme.onPrimary
    val dateTextColor = when {
        day.isFuture -> MaterialTheme.colorScheme.onSurfaceVariant
        day.isToday -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurface
    }
    val contentDescription = if (day.isFuture) {
        stringResource(
            id = R.string.progress_streak_day_future_content_description,
            date.toString()
        )
    } else {
        when (state) {
            CloudProgressStreakDayState.REVIEWED -> stringResource(
                id = R.string.progress_streak_day_reviewed_content_description,
                date.toString()
            )
            CloudProgressStreakDayState.FROZEN -> stringResource(
                id = R.string.progress_streak_day_frozen_content_description,
                date.toString()
            )
            CloudProgressStreakDayState.PENDING -> stringResource(
                id = R.string.progress_streak_day_pending_content_description,
                date.toString()
            )
            CloudProgressStreakDayState.MISSED -> stringResource(
                id = R.string.progress_streak_day_missed_content_description,
                date.toString()
            )
        }
    }

    Box(
        modifier = modifier
            .heightIn(min = 38.dp)
            .semantics {
                this.contentDescription = contentDescription
            }
            .clip(RoundedCornerShape(18.dp))
            .background(highlightColor),
        contentAlignment = Alignment.Center
    ) {
        when (state) {
            CloudProgressStreakDayState.REVIEWED -> ReviewedStreakMarker(
                markerColor = markerColor,
                markerContentColor = markerContentColor
            )
            CloudProgressStreakDayState.FROZEN -> FrozenStreakMarker()
            CloudProgressStreakDayState.MISSED,
            CloudProgressStreakDayState.PENDING -> DateStreakMarker(
                day = day,
                dateTextColor = dateTextColor
            )
        }
    }
}

@Composable
private fun ReviewedStreakMarker(
    markerColor: Color,
    markerContentColor: Color
) {
    Box(
        modifier = Modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(markerColor),
        contentAlignment = Alignment.Center
    ) {
        Icon(
            imageVector = Icons.Outlined.LocalFireDepartment,
            contentDescription = null,
            tint = markerContentColor
        )
    }
}

@Composable
private fun FrozenStreakMarker() {
    Box(
        modifier = Modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(
                when (LocalFlashcardsAppearance.current) {
                    FlashcardsAppearance.DARK -> Color.White
                    FlashcardsAppearance.LIGHT -> frozenStreakLightBackgroundColor
                }
            )
            .border(
                width = 1.dp,
                color = frozenStreakBorderColor,
                shape = CircleShape
            ),
        contentAlignment = Alignment.Center
    ) {
        Icon(
            imageVector = Icons.Outlined.AcUnit,
            contentDescription = null,
            tint = frozenStreakContentColor,
            modifier = Modifier.size(20.dp)
        )
    }
}

@Composable
private fun DateStreakMarker(
    day: ProgressStreakDayUiState,
    dateTextColor: Color
) {
    val todayOutlineModifier = if (day.isToday) {
        Modifier.border(
            width = 1.dp,
            color = MaterialTheme.colorScheme.primary,
            shape = CircleShape
        )
    } else {
        Modifier
    }

    Box(
        modifier = Modifier
            .size(34.dp)
            .then(todayOutlineModifier),
        contentAlignment = Alignment.Center
    ) {
        val dateStyle = MaterialTheme.typography.bodyMedium
        Text(
            text = day.dayOfMonthLabel,
            color = dateTextColor,
            fontWeight = if (day.isToday) FontWeight.SemiBold else FontWeight.Normal,
            style = dateStyle,
            maxLines = 1,
            autoSize = TextAutoSize.StepBased(minFontSize = 10.sp, maxFontSize = dateStyle.fontSize)
        )
    }
}

private fun formatProgressStreakValue(
    streakDays: Int
): String {
    if (streakDays > progressStreakOverflowThreshold) {
        return "${progressStreakOverflowThreshold}+"
    }

    return streakDays.toString()
}
