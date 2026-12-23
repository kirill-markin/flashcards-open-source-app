package com.flashcardsopensourceapp.feature.review

import android.content.ClipData
import android.content.ClipboardManager
import android.os.Build
import android.widget.Toast
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.BringIntoViewSpec
import androidx.compose.foundation.gestures.LocalBringIntoViewSpec
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.calculateEndPadding
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.Autorenew
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import kotlinx.coroutines.flow.first
import java.text.NumberFormat
import kotlin.math.roundToInt

// Every card, tagged or not, gets the standard Material chip height so the card never shifts between them.
private val reviewMetadataLineMinHeight = AssistChipDefaults.Height
private val reviewTagChipSpacing = 6.dp
private val reviewRepetitionIconSize = 16.dp
private val reviewSideActionButtonSize = 36.dp
private val reviewSideActionIconSize = 20.dp
private val reviewCurrentCardCornerRadius = 28.dp
private val reviewCurrentCardSectionSpacing = 7.dp

private enum class ReviewTextSelectionSide {
    FRONT,
    BACK
}

@Composable
internal fun ReviewContent(
    uiState: ReviewUiState,
    mode: AnalyticsReviewMode,
    presentationId: String?,
    widgetAnswerRequestId: Long?,
    isCurrentWidgetRevealRequest: (Long) -> Boolean,
    onWidgetAnswerPositioned: (Long) -> Unit,
    activeSpeechSide: ReviewSpeechSide?,
    onOpenCurrentCard: (String) -> Unit,
    onOpenCurrentCardWithAi: (
        cardId: String,
        frontText: String,
        backText: String,
        tags: List<String>
    ) -> Unit,
    onCreateCard: () -> Unit,
    onCreateCardWithAi: () -> Unit,
    cardAdditionGuideClearance: Dp,
    onAiButtonPositioned: (LayoutCoordinates) -> Unit,
    onBrowsePublicDecks: () -> Unit,
    onSwitchToAllCards: () -> Unit,
    reviewImagePreparer: ReviewImagePreparer,
    reviewAudioPlayback: ReviewAudioPlayback,
    mediaFiles: ReviewMediaFiles,
    onConsumeRelocationTarget: (String?, Boolean) -> ReviewRelocationTarget?,
    onToggleFrontSpeech: () -> Unit,
    onToggleBackSpeech: () -> Unit,
    onRequestTagFilter: (String) -> Unit,
    onOpenTags: () -> Unit,
    inlineActions: (@Composable (Modifier) -> Unit)?,
    modifier: Modifier,
    contentPadding: PaddingValues
) {
    val currentCard = uiState.preparedCurrentCard?.card
    val contentEndPadding = contentPadding.calculateEndPadding(layoutDirection = LocalLayoutDirection.current)
    val isAnswerVisible = uiState.isAnswerVisible || widgetAnswerRequestId != null
    val listState = key(presentationId) { rememberLazyListState() }
    var cardLayout by remember(presentationId, widgetAnswerRequestId) { mutableStateOf<LayoutCoordinates?>(null) }
    var answerLayout by remember(presentationId, widgetAnswerRequestId) { mutableStateOf<LayoutCoordinates?>(null) }
    val inputMode = LocalInputModeManager.current
    val frontFocusRequester = remember(presentationId) { FocusRequester() }
    val frontBringIntoViewRequester = remember(presentationId) { BringIntoViewRequester() }
    val backBringIntoViewRequester = remember(presentationId) { BringIntoViewRequester() }
    var textSelectionSide by remember(
        presentationId,
        currentCard?.frontText,
        currentCard?.backText,
        isAnswerVisible,
        widgetAnswerRequestId
    ) {
        mutableStateOf<ReviewTextSelectionSide?>(value = null)
    }

    LaunchedEffect(presentationId, isAnswerVisible, widgetAnswerRequestId) {
        val relocation = onConsumeRelocationTarget(presentationId, isAnswerVisible)
        if (widgetAnswerRequestId != null) {
            // Measure the full card before drawing it so a long front cannot push the answer out of view.
            val offset = snapshotFlow {
                val item = cardLayout
                val answer = answerLayout
                if (item?.isAttached == true && answer?.isAttached == true) {
                    item.localPositionOf(sourceCoordinates = answer, relativeToSource = Offset.Zero).y.roundToInt()
                } else {
                    null
                }
            }.first { it != null }
            if (!isCurrentWidgetRevealRequest(widgetAnswerRequestId)) {
                return@LaunchedEffect
            }
            listState.scrollToItem(index = 0, scrollOffset = requireNotNull(offset))
            onWidgetAnswerPositioned(widgetAnswerRequestId)
        } else {
            when (relocation) {
                ReviewRelocationTarget.RETURN_TO_FRONT -> {
                    listState.scrollToItem(index = 0)
                    if (!uiState.isLoading && currentCard != null && inputMode.inputMode == InputMode.Keyboard) {
                        frontFocusRequester.requestFocus()
                    }
                }
                ReviewRelocationTarget.FRONT -> frontBringIntoViewRequester.bringIntoView()
                ReviewRelocationTarget.BACK -> backBringIntoViewRequester.bringIntoView()
                null -> Unit
            }
        }
    }

    if (uiState.isLoading.not() && uiState.preparedCurrentCard == null && uiState.emptyState != null) {
        ReviewEmptyContent(
            emptyState = uiState.emptyState,
            mode = mode,
            selectedFilter = uiState.selectedFilter,
            selectedFilterTitle = uiState.selectedFilterTitle,
            onCreateCard = onCreateCard,
            onCreateCardWithAi = onCreateCardWithAi,
            cardAdditionGuideClearance = cardAdditionGuideClearance,
            onAiButtonPositioned = onAiButtonPositioned,
            onBrowsePublicDecks = onBrowsePublicDecks,
            onSwitchToAllCards = onSwitchToAllCards,
            modifier = modifier.fillMaxSize().padding(contentPadding)
        )
        return
    }

    val platformSpec = LocalBringIntoViewSpec.current
    val density = LocalDensity.current
    // Content padding allows scrolling past the controls, but reveal and focus use the full viewport.
    val reviewSpec = remember(platformSpec, density, contentPadding) {
        object : BringIntoViewSpec {
            override fun calculateScrollDistance(offset: Float, size: Float, containerSize: Float): Float {
                val covered = with(density) { contentPadding.calculateBottomPadding().toPx() }
                return platformSpec.calculateScrollDistance(offset, size, containerSize - covered)
            }
        }
    }
    val cardItem: @Composable () -> Unit = {
        CompositionLocalProvider(LocalBringIntoViewSpec provides platformSpec) {
            when {
                uiState.isLoading -> {
                    LoadingReviewState()
                }

                uiState.preparedCurrentCard != null -> {
                    ReviewCardContent(
                        currentCard = uiState.preparedCurrentCard,
                        isAnswerVisible = isAnswerVisible,
                        renderMarkdownImmediately = widgetAnswerRequestId != null,
                        activeSpeechSide = activeSpeechSide,
                        onOpenCurrentCard = {
                            uiState.currentCardIdForEditing?.let(onOpenCurrentCard)
                        },
                        onOpenCurrentCardWithAi = {
                            val card = uiState.preparedCurrentCard.card
                            onOpenCurrentCardWithAi(
                                card.cardId,
                                card.frontText,
                                card.backText,
                                card.tags
                            )
                        },
                        reviewImagePreparer = reviewImagePreparer,
                        reviewAudioPlayback = reviewAudioPlayback,
                        mediaFiles = mediaFiles,
                        onToggleFrontSpeech = onToggleFrontSpeech,
                        onToggleBackSpeech = onToggleBackSpeech,
                        onRequestTagFilter = onRequestTagFilter,
                        onOpenTags = onOpenTags,
                        tagsEndBleed = contentEndPadding,
                        onSelectFrontText = {
                            textSelectionSide = ReviewTextSelectionSide.FRONT
                        },
                        onSelectBackText = {
                            textSelectionSide = ReviewTextSelectionSide.BACK
                        },
                        frontFocusRequester = frontFocusRequester,
                        frontBringIntoViewRequester = frontBringIntoViewRequester,
                        backBringIntoViewRequester = backBringIntoViewRequester,
                        modifier = if (widgetAnswerRequestId == null) Modifier else Modifier
                            .drawWithContent { }
                            .clearAndSetSemantics { hideFromAccessibility() }
                            .onGloballyPositioned { cardLayout = it },
                        answerModifier = if (widgetAnswerRequestId == null) Modifier else Modifier
                            .onGloballyPositioned { answerLayout = it }
                    )
                    inlineActions?.invoke(Modifier.padding(top = 16.dp))
                }

                else -> Unit
            }
        }
    }
    CompositionLocalProvider(LocalBringIntoViewSpec provides reviewSpec) {
        LazyColumn(
            state = listState,
            contentPadding = contentPadding,
            userScrollEnabled = widgetAnswerRequestId == null,
            modifier = modifier.fillMaxSize()
        ) {
            item(key = presentationId) { cardItem() }
        }
    }

    val selectedSide = textSelectionSide
    if (currentCard != null && selectedSide != null) {
        ReviewTextSelectionSheet(
            title = stringResource(
                id = when (selectedSide) {
                    ReviewTextSelectionSide.FRONT -> R.string.review_front_label
                    ReviewTextSelectionSide.BACK -> R.string.review_back_label
                }
            ),
            sourceText = when (selectedSide) {
                ReviewTextSelectionSide.FRONT -> currentCard.frontText
                ReviewTextSelectionSide.BACK -> currentCard.backText
            },
            onDismiss = { textSelectionSide = null }
        )
    }
}

@Composable
private fun ReviewCardContent(
    currentCard: PreparedReviewCardPresentation,
    isAnswerVisible: Boolean,
    renderMarkdownImmediately: Boolean,
    activeSpeechSide: ReviewSpeechSide?,
    onOpenCurrentCard: () -> Unit,
    onOpenCurrentCardWithAi: () -> Unit,
    reviewImagePreparer: ReviewImagePreparer,
    reviewAudioPlayback: ReviewAudioPlayback,
    mediaFiles: ReviewMediaFiles,
    onToggleFrontSpeech: () -> Unit,
    onToggleBackSpeech: () -> Unit,
    onRequestTagFilter: (String) -> Unit,
    onOpenTags: () -> Unit,
    tagsEndBleed: Dp,
    onSelectFrontText: () -> Unit,
    onSelectBackText: () -> Unit,
    frontFocusRequester: FocusRequester,
    frontBringIntoViewRequester: BringIntoViewRequester,
    backBringIntoViewRequester: BringIntoViewRequester,
    modifier: Modifier,
    answerModifier: Modifier
) {
    Column(
        verticalArrangement = Arrangement.spacedBy(reviewCurrentCardSectionSpacing),
        modifier = modifier.fillMaxWidth()
    ) {
        key(currentCard.card.cardId) {
            ReviewCardTags(
                tags = currentCard.card.tags,
                noTagsLabel = currentCard.tagsLabel,
                endBleed = tagsEndBleed,
                onOpenTags = onOpenTags,
                onRequestTagFilter = onRequestTagFilter
            )
        }

        Card(
            shape = RoundedCornerShape(reviewCurrentCardCornerRadius),
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
            modifier = Modifier
                .fillMaxWidth()
                .testTag(reviewCurrentCardTag)
        ) {
            Column(
                verticalArrangement = Arrangement.spacedBy(reviewCurrentCardSectionSpacing),
                modifier = Modifier.padding(horizontal = 18.dp, vertical = if (isAnswerVisible) 12.dp else 20.dp)
            ) {
                ReviewCardSideSection(
                    cardId = currentCard.card.cardId,
                    label = stringResource(id = R.string.review_front_label),
                    content = currentCard.frontContent,
                    renderMarkdownImmediately = renderMarkdownImmediately,
                    sourceText = currentCard.card.frontText,
                    copyButtonTag = reviewCopyFrontTextButtonTag,
                    sectionModifier = Modifier,
                    labelModifier = Modifier
                        .focusRequester(frontFocusRequester)
                        .bringIntoViewRequester(frontBringIntoViewRequester)
                        .testTag(reviewSelectFrontTextButtonTag),
                    onSelectText = onSelectFrontText,
                    contentModifier = Modifier.testTag(reviewCurrentCardFrontContentTag),
                    reviewImagePreparer = reviewImagePreparer,
                    reviewAudioPlayback = reviewAudioPlayback,
                    mediaFiles = mediaFiles,
                    isSpeechPlaying = activeSpeechSide == ReviewSpeechSide.FRONT,
                    onToggleSpeech = onToggleFrontSpeech,
                    showSpeechButton = currentCard.frontSpeakableText.isNotEmpty(),
                    repetitionCount = currentCard.card.reps,
                    onEditCard = onOpenCurrentCard,
                    editButtonTag = reviewEditCardButtonTag,
                    showAiButton = false,
                    onOpenAi = null
                )
                if (isAnswerVisible) {
                    HorizontalDivider()
                    ReviewCardSideSection(
                        cardId = currentCard.card.cardId,
                        label = stringResource(id = R.string.review_back_label),
                        content = currentCard.backContent,
                        renderMarkdownImmediately = renderMarkdownImmediately,
                        sourceText = currentCard.card.backText,
                        copyButtonTag = reviewCopyBackTextButtonTag,
                        sectionModifier = answerModifier.bringIntoViewRequester(backBringIntoViewRequester),
                        labelModifier = Modifier.testTag(reviewSelectBackTextButtonTag),
                        onSelectText = onSelectBackText,
                        contentModifier = Modifier,
                        reviewImagePreparer = reviewImagePreparer,
                        reviewAudioPlayback = reviewAudioPlayback,
                        mediaFiles = mediaFiles,
                        isSpeechPlaying = activeSpeechSide == ReviewSpeechSide.BACK,
                        onToggleSpeech = onToggleBackSpeech,
                        showSpeechButton = currentCard.backSpeakableText.isNotEmpty(),
                        repetitionCount = null,
                        onEditCard = onOpenCurrentCard,
                        editButtonTag = reviewEditBackCardButtonTag,
                        showAiButton = true,
                        onOpenAi = onOpenCurrentCardWithAi
                    )
                }
            }
        }
    }
}

@Composable
private fun ReviewRepetitionCount(
    reps: Int,
    formattedReps: String
) {
    val isNew = reps == 0
    val displayedReps = if (isNew) {
        stringResource(id = R.string.review_due_new)
    } else {
        formattedReps
    }
    val repetitionContentDescription = stringResource(
        id = R.string.review_repetition_content_description,
        displayedReps
    )
    Row(
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.clearAndSetSemantics {
            contentDescription = repetitionContentDescription
        }
    ) {
        Icon(
            imageVector = Icons.Outlined.Autorenew,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(reviewRepetitionIconSize)
        )
        Text(
            text = displayedReps,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
    }
}

@Composable
private fun ReviewCardSideSection(
    cardId: String,
    label: String,
    content: ReviewRenderedContent,
    renderMarkdownImmediately: Boolean,
    sourceText: String,
    copyButtonTag: String,
    sectionModifier: Modifier,
    labelModifier: Modifier,
    onSelectText: () -> Unit,
    contentModifier: Modifier,
    reviewImagePreparer: ReviewImagePreparer,
    reviewAudioPlayback: ReviewAudioPlayback,
    mediaFiles: ReviewMediaFiles,
    isSpeechPlaying: Boolean,
    onToggleSpeech: () -> Unit,
    showSpeechButton: Boolean,
    repetitionCount: Int?,
    onEditCard: () -> Unit,
    editButtonTag: String,
    showAiButton: Boolean,
    onOpenAi: (() -> Unit)?
) {
    val context = LocalContext.current
    val locale = currentResourceLocale(resources = context.resources)
    val selectTextContentDescription = stringResource(
        id = R.string.review_select_text_content_description,
        bidiWrap(text = label, locale = locale)
    )

    val copyContentDescription = stringResource(
        id = R.string.review_copy_markdown_content_description,
        bidiWrap(text = label, locale = locale)
    )
    val copiedMessage = stringResource(id = R.string.review_markdown_copied)
    val clipboardManager = remember(context) {
        checkNotNull(context.getSystemService(ClipboardManager::class.java)) {
            "ClipboardManager is not available."
        }
    }

    Column(
        verticalArrangement = Arrangement.spacedBy(reviewCurrentCardSectionSpacing),
        modifier = sectionModifier.fillMaxWidth()
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth()
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelLargeEmphasized,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = labelModifier
                    .clickable(role = Role.Button, onClick = onSelectText)
                    .semantics {
                        contentDescription = selectTextContentDescription
                    }
            )
            if (repetitionCount != null) {
                Spacer(modifier = Modifier.weight(1f))
                ReviewRepetitionCount(
                    reps = repetitionCount,
                    formattedReps = NumberFormat.getIntegerInstance(locale).format(repetitionCount)
                )
            }
        }
        key(cardId) {
            SelectionContainer {
                ReviewRenderedContentView(
                    content = content,
                    renderMarkdownImmediately = renderMarkdownImmediately,
                    reviewImagePreparer = reviewImagePreparer,
                    reviewAudioPlayback = reviewAudioPlayback,
                    mediaFiles = mediaFiles,
                    modifier = contentModifier
                )
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth()
        ) {
            Spacer(modifier = Modifier.weight(1f))

            FilledIconButton(
                onClick = {
                    val markdown: String = reviewSideMarkdownForClipboard(sourceText = sourceText)
                    clipboardManager.setPrimaryClip(ClipData.newPlainText(label, markdown))
                    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                        Toast.makeText(context, copiedMessage, Toast.LENGTH_SHORT).show()
                    }
                },
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                    contentColor = MaterialTheme.colorScheme.onSurface
                ),
                modifier = Modifier
                    .testTag(copyButtonTag)
                    .minimumInteractiveComponentSize()
                    .size(reviewSideActionButtonSize)
            ) {
                Icon(
                    painter = painterResource(id = R.drawable.review_content_copy_rounded),
                    contentDescription = copyContentDescription,
                    modifier = Modifier.size(reviewSideActionIconSize)
                )
            }

            if (showSpeechButton) {
                FilledIconButton(
                    onClick = onToggleSpeech,
                    colors = IconButtonDefaults.filledIconButtonColors(
                        containerColor = if (isSpeechPlaying) {
                            MaterialTheme.colorScheme.secondaryContainer
                        } else {
                            MaterialTheme.colorScheme.surfaceContainerHighest
                        },
                        contentColor = if (isSpeechPlaying) {
                            MaterialTheme.colorScheme.onSecondaryContainer
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        }
                    ),
                    modifier = Modifier
                        .minimumInteractiveComponentSize()
                        .size(reviewSideActionButtonSize)
                ) {
                    Icon(
                        painter = painterResource(id = R.drawable.review_volume_up_rounded),
                        contentDescription = if (isSpeechPlaying) {
                            stringResource(
                                id = R.string.review_stop_speech,
                                bidiWrap(
                                    text = label,
                                    locale = locale
                                )
                            )
                        } else {
                            stringResource(
                                id = R.string.review_speak,
                                bidiWrap(
                                    text = label,
                                    locale = locale
                                )
                            )
                        },
                        modifier = Modifier.size(reviewSideActionIconSize)
                    )
                }
            }

            FilledIconButton(
                onClick = onEditCard,
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                    contentColor = MaterialTheme.colorScheme.onSurface
                ),
                modifier = Modifier
                    .testTag(editButtonTag)
                    .minimumInteractiveComponentSize()
                    .size(reviewSideActionButtonSize)
            ) {
                Icon(
                    painter = painterResource(id = R.drawable.review_edit_rounded),
                    contentDescription = stringResource(id = R.string.review_edit_card_content_description),
                    modifier = Modifier.size(reviewSideActionIconSize)
                )
            }

            if (showAiButton) {
                val openAi = checkNotNull(onOpenAi)
                FilledIconButton(
                    onClick = openAi,
                    colors = IconButtonDefaults.filledIconButtonColors(
                        containerColor = MaterialTheme.colorScheme.primary,
                        contentColor = MaterialTheme.colorScheme.onPrimary
                    ),
                    modifier = Modifier
                        .testTag(reviewAiCardButtonTag)
                        .minimumInteractiveComponentSize()
                        .size(reviewSideActionButtonSize)
                ) {
                    Text(
                        text = stringResource(R.string.review_ai_action_label),
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1
                    )
                }
            }
        }
    }
}

@Composable
private fun ReviewCardTags(
    tags: List<String>,
    noTagsLabel: String,
    endBleed: Dp,
    onOpenTags: () -> Unit,
    onRequestTagFilter: (String) -> Unit
) {
    // Without this the 48dp minimum would grow the line past the 32dp chip; hit testing still expands taps to 48dp.
    CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides Dp.Unspecified) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(reviewTagChipSpacing),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = reviewMetadataLineMinHeight)
        ) {
            IconButton(
                onClick = onOpenTags,
                colors = IconButtonDefaults.iconButtonColors(
                    contentColor = MaterialTheme.colorScheme.onSurfaceVariant
                ),
                // The line keeps only the glyph's width, so the glyph sits on the content edge as the card's text does;
                // the chip-high button overflows it evenly.
                modifier = Modifier
                    .width(reviewMetadataIconSize)
                    .requiredSize(reviewMetadataLineMinHeight)
                    .testTag(reviewTagsButtonTag)
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.Label,
                    contentDescription = stringResource(id = R.string.review_tags_title),
                    modifier = Modifier.size(reviewMetadataIconSize)
                )
            }
            if (tags.isEmpty()) {
                Text(
                    text = noTagsLabel,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
            } else {
                ReviewCardTagChipRow(
                    tags = tags,
                    spacing = reviewTagChipSpacing,
                    endBleed = endBleed,
                    onRequestTagFilter = onRequestTagFilter,
                    modifier = Modifier.weight(1f)
                )
            }
        }
    }
}
