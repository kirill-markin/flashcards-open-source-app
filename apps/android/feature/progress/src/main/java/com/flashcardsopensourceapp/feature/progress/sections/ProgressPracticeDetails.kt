package com.flashcardsopensourceapp.feature.progress.sections

import android.util.Log
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeCard
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeDetails
import com.flashcardsopensourceapp.feature.progress.ProgressPracticeSectionUiState
import com.flashcardsopensourceapp.feature.progress.R
import java.text.NumberFormat
import kotlinx.coroutines.CancellationException

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ProgressPracticeDetailsSheet(uiState: ProgressPracticeSectionUiState, onDismiss: () -> Unit) {
    val locale = LocalConfiguration.current.locales[0]
    val range = remember(uiState.from, uiState.to, locale) {
        formatProgressDateRange(uiState.from, uiState.to, "yMMMd", locale)
    }
    var allTime by remember(uiState.identity) { mutableStateOf(true) }
    val period = if (allTime) uiState.lifetime else uiState.period
    val count = period.availableCardCount
    val details = period.details
    ModalBottomSheet(onDismissRequest = onDismiss, modifier = Modifier.testTag("progress_practice_details_sheet")) {
        key(uiState.identity, allTime) {
            LazyColumn(
                contentPadding = PaddingValues(start = 24.dp, end = 24.dp, bottom = 32.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                item {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(bottom = 16.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                text = stringResource(R.string.progress_practice_details_title),
                                style = MaterialTheme.typography.headlineSmall,
                                modifier = Modifier.weight(1f)
                            )
                            IconButton(onClick = onDismiss) {
                                Icon(
                                    imageVector = Icons.Filled.Close,
                                    contentDescription = stringResource(R.string.progress_practice_details_close_content_description)
                                )
                            }
                        }
                        Text(
                            text = stringResource(R.string.progress_practice_details_summary),
                            style = MaterialTheme.typography.bodyMedium
                        )
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            FilterChip(
                                selected = allTime,
                                onClick = { allTime = true },
                                label = { Text(stringResource(R.string.progress_leaderboard_window_all_time)) }
                            )
                            FilterChip(selected = !allTime, onClick = { allTime = false }, label = { Text(range) })
                        }
                        period.totals?.let { PracticeTotals(it) }
                    }
                }
                if (period.isHistoryLoading) {
                    item { Text(stringResource(R.string.progress_practice_details_loading)) }
                } else if (count == 0) {
                    item { Text(stringResource(R.string.progress_practice_details_empty)) }
                }
                if (details != null && count > 0) {
                    val pageSize = ProgressPracticeDetails.pageSize
                    items(count = (count - 1) / pageSize + 1) { page ->
                        val offset = page * pageSize
                        key(details, offset) {
                            PracticeCardPage(details, offset, minOf(count - offset, pageSize))
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PracticeCardPage(details: ProgressPracticeDetails, offset: Int, size: Int) {
    val locale = LocalConfiguration.current.locales[0]
    val formatter = remember(locale) { NumberFormat.getIntegerInstance(locale) }
    var retry by remember { mutableIntStateOf(0) }
    val result by produceState<Result<List<ProgressPracticeCard>>?>(null, retry) {
        value = null
        value = try {
            Result.success(details.loadPage(offset))
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            Log.w("ProgressPractice", "Could not load Practice cards at offset $offset", error)
            Result.failure(error)
        }
    }
    val page = result
    when {
        // Reserve room while loading so the lazy list requests only visible pages.
        page == null -> Text(
            text = stringResource(R.string.progress_practice_details_loading),
            modifier = Modifier.heightIn(min = (size * 56).dp)
        )
        page.isFailure -> ErrorCard(message = null, onRetry = { retry++ })
        else -> Column {
            page.getOrThrow().forEach { card ->
                HorizontalDivider()
                Row(
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = card.frontText?.takeIf { it.isNotBlank() }
                            ?: stringResource(R.string.progress_practice_card_unavailable),
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    Text(
                        text = pluralStringResource(
                            R.plurals.progress_practice_answer_count,
                            card.answerCount,
                            formatter.format(card.answerCount.toLong())
                        ),
                        style = MaterialTheme.typography.labelLarge
                    )
                }
            }
        }
    }
}
