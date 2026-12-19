package com.flashcardsopensourceapp.feature.ai.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.TextButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.feature.ai.R
import com.flashcardsopensourceapp.feature.ai.aiConversationLoadOlderTag
import com.flashcardsopensourceapp.feature.ai.aiConversationSurfaceTag
import com.flashcardsopensourceapp.feature.ai.aiEmptyStateContentTag
import com.flashcardsopensourceapp.feature.ai.aiEmptyStateCustomInstructionsButtonTag
import com.flashcardsopensourceapp.feature.ai.aiEmptyStateTag
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatMessage
import com.flashcardsopensourceapp.feature.ai.runtime.AiChatStudyResult
import com.flashcardsopensourceapp.feature.ai.input.AiComposerSuggestionRow

class AiStudyResultContent(val result: AiChatStudyResult, val content: @Composable () -> Unit)

val LocalAiStudyResult = compositionLocalOf<AiStudyResultContent?> { null }

private val aiEmptyStateMaxWidth = 420.dp
private val aiCustomInstructionsButtonMaxWidth = 280.dp

@Composable
internal fun AiConversation(
    conversationScrollStateKey: String,
    messages: List<AiChatMessage>,
    composerSuggestions: List<AiChatComposerSuggestion>,
    onApplyComposerSuggestion: (AiChatComposerSuggestion) -> Unit,
    canLoadOlderMessages: Boolean,
    isLoadingOlderMessages: Boolean,
    onLoadOlderMessages: () -> Unit,
    currentWorkspaceName: String,
    customInstructions: String?,
    onOpenCustomInstructions: (() -> Unit)?,
    isStreaming: Boolean,
    onOpenAccountStatus: () -> Unit,
    onDismissComposerFocus: () -> Unit,
    contentPadding: PaddingValues,
    modifier: Modifier
) {
    key(conversationScrollStateKey) {
        AiConversationStatefulContent(
            messages = messages,
            composerSuggestions = composerSuggestions,
            onApplyComposerSuggestion = onApplyComposerSuggestion,
            canLoadOlderMessages = canLoadOlderMessages,
            isLoadingOlderMessages = isLoadingOlderMessages,
            onLoadOlderMessages = onLoadOlderMessages,
            currentWorkspaceName = currentWorkspaceName,
            customInstructions = customInstructions,
            onOpenCustomInstructions = onOpenCustomInstructions,
            isStreaming = isStreaming,
            onOpenAccountStatus = onOpenAccountStatus,
            onDismissComposerFocus = onDismissComposerFocus,
            contentPadding = contentPadding,
            modifier = modifier
        )
    }
}

@Composable
private fun AiConversationStatefulContent(
    messages: List<AiChatMessage>,
    composerSuggestions: List<AiChatComposerSuggestion>,
    onApplyComposerSuggestion: (AiChatComposerSuggestion) -> Unit,
    canLoadOlderMessages: Boolean,
    isLoadingOlderMessages: Boolean,
    onLoadOlderMessages: () -> Unit,
    currentWorkspaceName: String,
    customInstructions: String?,
    onOpenCustomInstructions: (() -> Unit)?,
    isStreaming: Boolean,
    onOpenAccountStatus: () -> Unit,
    onDismissComposerFocus: () -> Unit,
    contentPadding: PaddingValues,
    modifier: Modifier
) {
    val listState = rememberSaveable(
        saver = LazyListState.Saver
    ) {
        LazyListState(
            firstVisibleItemIndex = 0,
            firstVisibleItemScrollOffset = 0
        )
    }
    val hasOlderMessagesControl = canLoadOlderMessages && messages.isNotEmpty()
    val interactionSource = remember { MutableInteractionSource() }
    var isDetachedFromBottom by rememberSaveable {
        mutableStateOf(false)
    }
    var pausedDisclosureMessageId by rememberSaveable { mutableStateOf<String?>(null) }
    val scrollConnection = remember(listState) {
        object : NestedScrollConnection {
            override fun onPostScroll(
                consumed: Offset,
                available: Offset,
                source: NestedScrollSource
            ): Offset {
                if (source == NestedScrollSource.UserInput) {
                    updateUserScrollPosition(consumedY = consumed.y, availableY = available.y)
                }

                return Offset.Zero
            }

            override suspend fun onPostFling(consumed: Velocity, available: Velocity): Velocity {
                updateUserScrollPosition(consumedY = consumed.y, availableY = available.y)
                return Velocity.Zero
            }

            private fun updateUserScrollPosition(consumedY: Float, availableY: Float) {
                val requestedY = consumedY + availableY
                if (requestedY == 0f) {
                    return
                }

                val distanceToBottom = aiConversationDistanceToBottomPx(layoutInfo = listState.layoutInfo)
                val isNearBottom = distanceToBottom != null &&
                    distanceToBottom <= aiConversationAutoScrollBottomThresholdPx
                when {
                    consumedY > 0f && !isNearBottom -> isDetachedFromBottom = true
                    requestedY < 0f && isNearBottom -> {
                        isDetachedFromBottom = false
                        pausedDisclosureMessageId = null
                    }
                }
            }
        }
    }

    Box(
        modifier = modifier
            .clipToBounds()
            .clickable(
                interactionSource = interactionSource,
                indication = null,
                onClick = onDismissComposerFocus
            )
            .testTag(aiConversationSurfaceTag)
    ) {
        if (messages.isEmpty()) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .fillMaxSize()
                    .padding(contentPadding)
                    .testTag(aiEmptyStateTag)
            ) {
                AiConversationEmptyState(
                    currentWorkspaceName = currentWorkspaceName,
                    customInstructions = customInstructions,
                    onOpenCustomInstructions = onOpenCustomInstructions,
                    modifier = Modifier
                )
            }
        } else {
            val lastMessage = messages.last()
            val study = LocalAiStudyResult.current
            val disclosureOwner = pausedDisclosureMessageId
            if (disclosureOwner != null && messages.none { it.messageId == disclosureOwner }) {
                LaunchedEffect(disclosureOwner) {
                    if (pausedDisclosureMessageId == disclosureOwner) {
                        pausedDisclosureMessageId = null
                    }
                }
            }

            LaunchedEffect(listState) {
                snapshotFlow {
                    listState.layoutInfo.takeIf {
                        !listState.isScrollInProgress && !isDetachedFromBottom &&
                            pausedDisclosureMessageId == null && listState.canScrollForward
                    }
                }.collect { layoutInfo ->
                    if (layoutInfo == null) {
                        return@collect
                    }

                    if (aiConversationDistanceToBottomPx(layoutInfo = layoutInfo) == null) {
                        listState.scrollToItem(index = layoutInfo.totalItemsCount - 1)
                    }
                    val distanceToBottom = aiConversationDistanceToBottomPx(layoutInfo = listState.layoutInfo)
                    if (distanceToBottom != null && distanceToBottom > 0) {
                        listState.scrollBy(value = distanceToBottom.toFloat())
                    }
                }
            }

            LazyColumn(
                state = listState,
                contentPadding = contentPadding,
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier
                    .fillMaxSize()
                    .nestedScroll(scrollConnection)
            ) {
                if (hasOlderMessagesControl) {
                    item(key = "load_older_messages") {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier.fillParentMaxWidth()
                        ) {
                            TextButton(
                                enabled = !isLoadingOlderMessages,
                                onClick = {
                                    isDetachedFromBottom = true
                                    onLoadOlderMessages()
                                },
                                modifier = Modifier.testTag(aiConversationLoadOlderTag)
                            ) {
                                if (isLoadingOlderMessages) {
                                    CircularProgressIndicator(modifier = Modifier.size(16.dp))
                                    Spacer(modifier = Modifier.width(8.dp))
                                }
                                Text(stringResource(id = R.string.ai_load_older_messages))
                            }
                        }
                    }
                }
                items(items = messages, key = { message -> message.messageId }) { message ->
                    MessageRow(
                        message = message,
                        isStreaming = isStreaming,
                        isLastMessage = lastMessage.messageId == message.messageId,
                        onOpenAccountStatus = onOpenAccountStatus,
                        onDisclosureExpansionChanged = { isExpanded ->
                            if (isExpanded) {
                                pausedDisclosureMessageId = message.messageId
                            } else if (pausedDisclosureMessageId == message.messageId) {
                                pausedDisclosureMessageId = null
                            }
                        }
                    )
                }
                if (study != null && !isStreaming && study.result.itemId == lastMessage.itemId) {
                    item(key = "study_result_${study.result.run.runId}") { study.content() }
                }
                if (composerSuggestions.isNotEmpty()) {
                    item(key = "composer_suggestions") {
                        key(composerSuggestions) {
                            AiComposerSuggestionRow(
                                suggestions = composerSuggestions,
                                onApplySuggestion = onApplyComposerSuggestion
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AiConversationEmptyState(
    currentWorkspaceName: String,
    customInstructions: String?,
    onOpenCustomInstructions: (() -> Unit)?,
    modifier: Modifier
) {
    val context = LocalContext.current
    val locale = currentResourceLocale(resources = context.resources)

    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = modifier
            .widthIn(max = aiEmptyStateMaxWidth)
            .testTag(aiEmptyStateContentTag)
    ) {
        Text(
            text = stringResource(id = R.string.ai_empty_title),
            style = MaterialTheme.typography.headlineSmall,
            textAlign = TextAlign.Center
        )
        Text(
            text = stringResource(
                id = R.string.ai_empty_body,
                bidiWrap(
                    text = currentWorkspaceName,
                    locale = locale
                )
            ),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center
        )
        if (onOpenCustomInstructions != null) {
            AiCustomInstructionsButton(
                customInstructions = customInstructions,
                onClick = onOpenCustomInstructions,
                modifier = Modifier.padding(top = 8.dp)
            )
        }
    }
}

/** Kept secondary, because composer suggestions also show on a new chat. */
@Composable
private fun AiCustomInstructionsButton(
    customInstructions: String?,
    onClick: () -> Unit,
    modifier: Modifier
) {
    OutlinedButton(
        onClick = onClick,
        modifier = modifier
            .widthIn(max = aiCustomInstructionsButtonMaxWidth)
            .testTag(aiEmptyStateCustomInstructionsButtonTag)
    ) {
        if (customInstructions == null) {
            Icon(
                imageVector = Icons.Outlined.Add,
                contentDescription = null,
                modifier = Modifier.size(ButtonDefaults.IconSize)
            )
            Spacer(modifier = Modifier.width(ButtonDefaults.IconSpacing))
            Text(stringResource(id = SettingsR.string.ai_chat_instructions_add))
        } else {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(stringResource(id = SettingsR.string.ai_chat_instructions_title))
                Text(
                    text = customInstructions.lines().joinToString(separator = " "),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}
