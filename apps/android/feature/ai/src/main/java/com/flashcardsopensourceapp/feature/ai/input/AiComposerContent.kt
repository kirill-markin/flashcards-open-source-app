package com.flashcardsopensourceapp.feature.ai.input

import android.content.ContentResolver
import android.net.Uri
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.content.ReceiveContentListener
import androidx.compose.foundation.content.TransferableContent
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.CollectionsBookmark
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AssistChip
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.InputChip
import androidx.compose.material3.InputChipDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.content.MarkdownPreviewText
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatComposerSuggestion
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDictationState
import com.flashcardsopensourceapp.feature.ai.AiChatImpression
import com.flashcardsopensourceapp.feature.ai.AiUiState
import com.flashcardsopensourceapp.feature.ai.LocalAiChatAnalytics
import com.flashcardsopensourceapp.feature.ai.R
import com.flashcardsopensourceapp.feature.ai.aiComposerMessageFieldTag
import com.flashcardsopensourceapp.feature.ai.aiComposerPendingAttachmentTag
import com.flashcardsopensourceapp.feature.ai.aiComposerRemainingMessagesNoticeTag
import com.flashcardsopensourceapp.feature.ai.aiComposerSendButtonTag
import com.flashcardsopensourceapp.feature.ai.aiComposerSuggestionPrefixTag
import com.flashcardsopensourceapp.feature.ai.aiComposerSuggestionRowTag
import com.flashcardsopensourceapp.feature.ai.input.dictationStatusLabel
import com.flashcardsopensourceapp.feature.ai.runtime.makeInitialAiUiState
import com.flashcardsopensourceapp.feature.ai.strings.aiTextProvider
import com.flashcardsopensourceapp.feature.ai.ui.RepairStatusCard
import kotlinx.coroutines.flow.first

private val aiComposerActionSize = 40.dp
private val aiComposerPrimaryActionSize = 36.dp
private val aiComposerProgressSize = 16.dp
private const val aiComposerMaximumLineCount = 5

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun AiComposer(
    uiState: AiUiState,
    onViewPremium: (() -> Unit)?,
    onDraftMessageChange: (String) -> Unit,
    onComposerFocusApplied: (Long) -> Unit,
    onApplyComposerSuggestion: (AiChatComposerSuggestion) -> Unit,
    onSendMessage: () -> Unit,
    onCancelStreaming: () -> Unit,
    onRemovePendingAttachment: (String) -> Unit,
    onCancelAttachmentImport: () -> Unit,
    onOpenAttachmentMenu: () -> Unit,
    onToggleDictation: () -> Unit,
    onComposerDragHoverChange: (Boolean) -> Unit,
    onAttachContentUris: (List<Uri>) -> Unit,
    modifier: Modifier
) {
    val context = LocalContext.current
    val textProvider = remember(context) { aiTextProvider(context = context) }
    val focusRequester = remember { FocusRequester() }
    val draftTextState = key(uiState.conversationScrollStateKey, uiState.createCardPrefillVersion) {
        rememberAiComposerDraftTextState(
            draftMessage = uiState.draftMessage,
            onDraftMessageChange = onDraftMessageChange
        )
    }
    val savedSelection = rememberSaveable(uiState.conversationScrollStateKey) { intArrayOf(0, 0, -1, 0, 0) }
    val currentDraft by rememberUpdatedState(uiState.draftMessage)
    LaunchedEffect(uiState.composerSelection, draftTextState, uiState.canEditDraftText) {
        if (!uiState.canEditDraftText) return@LaunchedEffect
        snapshotFlow { draftTextState.text.toString() == currentDraft }.first { it }
        val restored = uiState.composerSelection.forDraft(uiState.chatSessionId, currentDraft)
            ?: savedSelection.takeIf {
                it[2] == currentDraft.length && it[3] == currentDraft.hashCode() &&
                    it[4] == uiState.conversationScrollStateKey.hashCode()
            }?.let { TextRange(it[0], it[1]) }
        if (restored != null && restored != draftTextState.selection) {
            draftTextState.edit { selection = restored }
        }
        snapshotFlow { draftTextState.text.toString() to draftTextState.selection }.collect { (text, range) ->
            uiState.composerSelection.save(uiState.chatSessionId, text, range)
            savedSelection[0] = range.start
            savedSelection[1] = range.end
            savedSelection[2] = text.length
            savedSelection[3] = text.hashCode()
            savedSelection[4] = uiState.conversationScrollStateKey.hashCode()
        }
    }
    val primaryActionLabel = stringResource(
        id = if (uiState.canStopStreaming) {
            R.string.ai_stop
        } else {
            R.string.ai_send
        }
    )
    val showPrimaryActionProgress = (uiState.isConversationLoading || uiState.isComposerBusy) &&
        uiState.canStopStreaming.not()
    val dictationActionLabel = stringResource(
        id = if (uiState.dictationState == AiChatDictationState.RECORDING) {
            R.string.ai_stop
        } else {
            R.string.ai_dictate
        }
    )
    val attachActionLabel = stringResource(id = R.string.ai_attach)

    val currentOnComposerDragHoverChange by rememberUpdatedState(onComposerDragHoverChange)
    // A field that leaves mid-drag never hears the drag exit or end.
    DisposableEffect(Unit) {
        onDispose {
            currentOnComposerDragHoverChange(false)
        }
    }

    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val pendingFocusRequestVersion = uiState.pendingComposerFocusRequestVersion
    LaunchedEffect(pendingFocusRequestVersion, uiState.canEditDraftText, lifecycleState) {
        if (
            pendingFocusRequestVersion != null &&
            uiState.canEditDraftText &&
            lifecycleState.isAtLeast(Lifecycle.State.RESUMED) &&
            focusRequester.requestFocus()
        ) {
            onComposerFocusApplied(pendingFocusRequestVersion)
        }
    }

    Surface(
        modifier = modifier
            .fillMaxWidth()
            .imePadding(),
        tonalElevation = 2.dp
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp)
        ) {
            if (uiState.pendingAttachments.isNotEmpty() || uiState.isImportingAttachment) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(state = rememberScrollState())
                ) {
                    val removeLabel = stringResource(id = R.string.ai_remove_attachment_content_description)
                    val labelModifier = Modifier.widthIn(max = 152.dp)
                    uiState.pendingAttachments.forEach { attachment ->
                        InputChip(
                            selected = true,
                            onClick = { onRemovePendingAttachment(attachment.id) },
                            enabled = uiState.canManageDraftAttachments,
                            shape = CircleShape,
                            modifier = Modifier
                                .testTag(tag = aiComposerPendingAttachmentTag)
                                .semantics { onClick(label = removeLabel, action = null) },
                            label = {
                                if (attachment is AiChatAttachment.Card) {
                                    MarkdownPreviewText(
                                        modifier = labelModifier,
                                        markdown = attachment.frontText,
                                        formatText = cardAttachmentTextFormatter(),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                } else Text(
                                    modifier = labelModifier,
                                    text = when (attachment) {
                                        is AiChatAttachment.Binary -> attachment.fileName
                                        is AiChatAttachment.Card -> attachment.frontText
                                        is AiChatAttachment.Unknown -> attachment.summaryText
                                    },
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            },
                            leadingIcon = {
                                Icon(
                                    modifier = Modifier.size(InputChipDefaults.IconSize),
                                    imageVector = when (attachment) {
                                        is AiChatAttachment.Binary -> {
                                            if (attachment.isImage) {
                                                Icons.Outlined.Image
                                            } else {
                                                Icons.Outlined.Description
                                            }
                                        }

                                        is AiChatAttachment.Card -> Icons.Outlined.CollectionsBookmark
                                        is AiChatAttachment.Unknown -> Icons.Outlined.WarningAmber
                                    },
                                    contentDescription = null
                                )
                            },
                            trailingIcon = {
                                Icon(
                                    imageVector = Icons.Outlined.Close,
                                    contentDescription = null,
                                    modifier = Modifier.size(InputChipDefaults.IconSize)
                                )
                            }
                        )
                    }

                    if (uiState.isImportingAttachment) {
                        val cancelLabel = stringResource(id = R.string.ai_cancel_attachment_import_content_description)
                        InputChip(
                            selected = true,
                            onClick = onCancelAttachmentImport,
                            shape = CircleShape,
                            modifier = Modifier.semantics { onClick(label = cancelLabel, action = null) },
                            label = {
                                Text(
                                    modifier = labelModifier,
                                    text = stringResource(id = R.string.ai_attachment_importing),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            },
                            leadingIcon = {
                                CircularProgressIndicator(
                                    strokeWidth = 2.dp,
                                    modifier = Modifier.size(aiComposerProgressSize)
                                )
                            },
                            trailingIcon = {
                                Icon(
                                    imageVector = Icons.Outlined.Close,
                                    contentDescription = null,
                                    modifier = Modifier.size(InputChipDefaults.IconSize)
                                )
                            }
                        )
                    }
                }
            }

            if (uiState.messages.isEmpty() && uiState.composerSuggestions.isNotEmpty()) {
                AiComposerSuggestionRow(
                    suggestions = uiState.composerSuggestions,
                    onApplySuggestion = onApplyComposerSuggestion
                )
            }

            uiState.repairStatus?.let { status ->
                RepairStatusCard(
                    status = status,
                    textProvider = textProvider
                )
            }

            OutlinedTextField(
                state = draftTextState,
                label = {
                    Text(stringResource(id = R.string.ai_message_label))
                },
                lineLimits = TextFieldLineLimits.MultiLine(
                    minHeightInLines = 1,
                    maxHeightInLines = aiComposerMaximumLineCount
                ),
                enabled = uiState.canEditDraftText,
                trailingIcon = {
                    FilledIconButton(
                        onClick = if (uiState.canStopStreaming) {
                            onCancelStreaming
                        } else {
                            onSendMessage
                        },
                        enabled = uiState.canStopStreaming || uiState.canSend,
                        colors = IconButtonDefaults.filledIconButtonColors(
                            containerColor = if (uiState.canStopStreaming) {
                                MaterialTheme.colorScheme.error
                            } else {
                                MaterialTheme.colorScheme.primary
                            },
                            contentColor = if (uiState.canStopStreaming) {
                                MaterialTheme.colorScheme.onError
                            } else {
                                MaterialTheme.colorScheme.onPrimary
                            }
                        ),
                        modifier = Modifier
                            .size(aiComposerPrimaryActionSize)
                            .semantics {
                                contentDescription = primaryActionLabel
                            }
                            .testTag(tag = aiComposerSendButtonTag)
                    ) {
                        if (showPrimaryActionProgress) {
                            CircularProgressIndicator(
                                strokeWidth = 2.dp,
                                modifier = Modifier.size(aiComposerProgressSize)
                            )
                        } else {
                            Icon(
                                imageVector = if (uiState.canStopStreaming) {
                                    Icons.Outlined.Stop
                                } else {
                                    Icons.AutoMirrored.Outlined.Send
                                },
                                contentDescription = null
                            )
                        }
                    }
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .focusRequester(focusRequester)
                    .contentReceiver(
                        receiveContentListener = aiComposerReceiveContentListener(
                            canAddDraftAttachment = uiState.canAddDraftAttachment,
                            onDragHoverChange = onComposerDragHoverChange,
                            onAttachContentUris = onAttachContentUris
                        )
                    )
                    .testTag(tag = aiComposerMessageFieldTag)
            )

            if (uiState.dictationState != AiChatDictationState.IDLE) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (uiState.dictationState == AiChatDictationState.RECORDING) {
                        Icon(
                            imageVector = Icons.Outlined.Mic,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.error
                        )
                    } else {
                        CircularProgressIndicator(
                            strokeWidth = 2.dp,
                            modifier = Modifier.size(aiComposerProgressSize)
                        )
                    }

                    Text(
                        text = dictationStatusLabel(
                            dictationState = uiState.dictationState,
                            textProvider = textProvider
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }

            uiState.remainingAiMessagesNotice?.let { remainingMessages ->
                Text(
                    text = when {
                        remainingMessages == 1 -> stringResource(R.string.ai_one_message_left)
                        uiState.isLinked -> stringResource(R.string.ai_no_messages_left)
                        else -> pluralStringResource(R.plurals.ai_remaining_messages_notice, remainingMessages, remainingMessages)
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.testTag(tag = aiComposerRemainingMessagesNoticeTag)
                )
            }

            Row(
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth()
            ) {
                Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                    if (onViewPremium != null) {
                        TextButton(
                            onClick = onViewPremium,
                            modifier = Modifier.testTag("ai_composer_view_premium")
                        ) {
                            val label = if (uiState.remainingAiMessagesNotice == 1) R.string.ai_view_premium
                            else R.string.ai_history_more_actions_content_description
                            Text(stringResource(id = label))
                        }
                    }
                }

                IconButton(
                    onClick = onOpenAttachmentMenu,
                    enabled = uiState.canAddDraftAttachment,
                    modifier = Modifier.size(aiComposerActionSize)
                ) {
                    Icon(
                        imageVector = Icons.Outlined.AttachFile,
                        contentDescription = attachActionLabel
                    )
                }

                IconButton(
                    onClick = onToggleDictation,
                    enabled = uiState.canToggleDictation,
                    modifier = Modifier.size(aiComposerActionSize)
                ) {
                    Icon(
                        imageVector = if (uiState.dictationState == AiChatDictationState.RECORDING) {
                            Icons.Outlined.Stop
                        } else {
                            Icons.Outlined.Mic
                        },
                        contentDescription = dictationActionLabel,
                        tint = if (uiState.dictationState == AiChatDictationState.RECORDING) {
                            MaterialTheme.colorScheme.error
                        } else {
                            MaterialTheme.colorScheme.primary
                        }
                    )
                }
            }
        }
    }
}

@Composable
internal fun AiComposerSuggestionRow(
    suggestions: List<AiChatComposerSuggestion>,
    onApplySuggestion: (AiChatComposerSuggestion) -> Unit
) {
    val chat = LocalAiChatAnalytics.current
    var visible by remember { mutableStateOf(false) }
    if (visible && chat != null) {
        key(suggestions) {
            AiChatImpression(reported = chat.suggestionsReported) {
                chat.tracker.track(AnalyticsEvent.ChatSuggestionsShown(count = suggestions.size))
            }
        }
    }
    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .onVisibilityChanged(minFractionVisible = 0.1f) { isVisible ->
                visible = isVisible
                if (!isVisible) chat?.suggestionsReported?.value = false
            }
            .horizontalScroll(state = rememberScrollState())
            .testTag(tag = aiComposerSuggestionRowTag)
    ) {
        suggestions.forEachIndexed { index, suggestion ->
            AssistChip(
                onClick = {
                    chat?.tracker?.track(AnalyticsEvent.ChatSuggestionSelected(index = index))
                    onApplySuggestion(suggestion)
                },
                label = {
                    Text(
                        text = suggestion.text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                },
                modifier = Modifier.testTag(tag = "$aiComposerSuggestionPrefixTag$index")
            )
        }
    }
}

/**
 * The field is a drop target of its own, so it reports the drag hovering it for the chat's drop overlay.
 */
@OptIn(ExperimentalFoundationApi::class)
private fun aiComposerReceiveContentListener(
    canAddDraftAttachment: Boolean,
    onDragHoverChange: (Boolean) -> Unit,
    onAttachContentUris: (List<Uri>) -> Unit
): ReceiveContentListener {
    return object : ReceiveContentListener {
        override fun onDragEnter() {
            onDragHoverChange(true)
        }

        override fun onDragExit() {
            onDragHoverChange(false)
        }

        override fun onDragEnd() {
            onDragHoverChange(false)
        }

        override fun onReceive(transferableContent: TransferableContent): TransferableContent? {
            if (canAddDraftAttachment.not()) {
                return transferableContent
            }
            return attachAiComposerContentUris(
                transferableContent = transferableContent,
                onAttachContentUris = onAttachContentUris
            )
        }
    }
}

/**
 * Takes the files out of a paste, a keyboard's image insertion, or a drop onto the field and hands
 * them over, returning the rest, such as text, to be inserted as usual. Only a `content:` URI names a
 * readable file, so a copied web link is left alone.
 */
@OptIn(ExperimentalFoundationApi::class)
private fun attachAiComposerContentUris(
    transferableContent: TransferableContent,
    onAttachContentUris: (List<Uri>) -> Unit
): TransferableContent? {
    val contentUris = mutableListOf<Uri>()
    val remainingContent = transferableContent.consume { item ->
        val uri: Uri? = item.uri
        if (uri != null && uri.scheme == ContentResolver.SCHEME_CONTENT) {
            contentUris.add(uri)
            true
        } else {
            false
        }
    }
    if (contentUris.isNotEmpty()) {
        onAttachContentUris(contentUris)
    }
    return remainingContent
}

@Composable
private fun cardAttachmentTextFormatter(): (String) -> String {
    val resources = LocalResources.current
    val locale = currentResourceLocale(resources = resources)
    return { text ->
        if (text.isBlank()) {
            resources.getString(R.string.ai_card_attachment_fallback_title)
        } else {
            resources.getString(
                R.string.ai_card_attachment_title,
                bidiWrap(text = text.trim().take(72), locale = locale)
            )
        }
    }
}

@Composable
fun TestAiComposer(
    draft: String,
    remaining: Int,
    isLinked: Boolean,
    onViewPremium: () -> Unit,
    onSend: () -> Unit
) {
    val context = LocalContext.current
    val state = remember(context, draft, remaining, isLinked) {
        makeInitialAiUiState(hasConsent = true, textProvider = aiTextProvider(context)).copy(
            isLinked = isLinked,
            isConversationReady = true,
            isConversationLoading = false,
            draftMessage = draft,
            canSend = true,
            remainingAiMessagesNotice = remaining
        )
    }
    AiComposer(
        uiState = state,
        onViewPremium = onViewPremium,
        onSendMessage = onSend,
        onDraftMessageChange = {},
        onComposerFocusApplied = {},
        onApplyComposerSuggestion = {},
        onCancelStreaming = {},
        onRemovePendingAttachment = {},
        onCancelAttachmentImport = {},
        onOpenAttachmentMenu = {},
        onToggleDictation = {},
        onComposerDragHoverChange = {},
        onAttachContentUris = {},
        modifier = Modifier.testTag("test_chat_composer")
    )
}
