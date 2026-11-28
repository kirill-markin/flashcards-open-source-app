package com.flashcardsopensourceapp.feature.cards.editor

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.flashcardsopensourceapp.data.local.cloud.sync.LocalOutboxWritesBlockedException
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.CardEdits
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.applyTagSelectionChanges
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTags
import com.flashcardsopensourceapp.data.local.model.media.ManagedImageMarkdownMatch
import com.flashcardsopensourceapp.data.local.model.media.findManagedImageMarkdownMatches
import com.flashcardsopensourceapp.data.local.model.media.managedImageStateReplacements
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspaceTagSummary
import com.flashcardsopensourceapp.data.local.repository.CardUnavailableException
import com.flashcardsopensourceapp.data.local.repository.CardsRepository
import com.flashcardsopensourceapp.data.local.repository.WorkspaceRepository
import com.flashcardsopensourceapp.feature.cards.CardsTextProvider
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

private data class CardEditorDraftState(
    val frontText: String,
    val backText: String,
    val savedFrontText: String,
    val savedBackText: String,
    val frontTextSelection: CardEditorTextSelection,
    val backTextSelection: CardEditorTextSelection,
    val selectedTags: List<String>,
    val savedTags: List<String>,
    val savedStatus: CardStatus,
    val statusChange: CardStatus?,
    val frontTextErrorMessage: String,
    val backTextErrorMessage: String,
    val tagsErrorMessage: String,
    val errorMessage: String,
    val isDirty: Boolean,
    val hasLoadedInitialValues: Boolean,
    val isCardUnavailable: Boolean,
    val editingWorkspaceId: String?,
    val schedulingMetadata: CardEditorSchedulingMetadata?
)

class CardEditorViewModel(
    private val cardsRepository: CardsRepository,
    private val workspaceRepository: WorkspaceRepository,
    editingCardId: String?,
    private val textProvider: CardsTextProvider
) : ViewModel() {
    private val inputState = MutableStateFlow(
        value = CardEditorDraftState(
            frontText = "",
            backText = "",
            savedFrontText = "",
            savedBackText = "",
            frontTextSelection = CardEditorTextSelection(start = 0, end = 0),
            backTextSelection = CardEditorTextSelection(start = 0, end = 0),
            selectedTags = emptyList(),
            savedTags = emptyList(),
            savedStatus = CardStatus.ACTIVE,
            statusChange = null,
            frontTextErrorMessage = "",
            backTextErrorMessage = "",
            tagsErrorMessage = "",
            errorMessage = "",
            isDirty = false,
            hasLoadedInitialValues = editingCardId == null,
            isCardUnavailable = false,
            editingWorkspaceId = null,
            schedulingMetadata = null
        )
    )

    val uiState: StateFlow<CardEditorUiState>

    init {
        if (editingCardId != null) {
            viewModelScope.launch {
                cardsRepository.observeCard(cardId = editingCardId).collect { card ->
                    if (card == null || card.deletedAtMillis != null) {
                        markCardUnavailable()
                        return@collect
                    }

                    val schedulingMetadata = CardEditorSchedulingMetadata(
                        dueAtMillis = card.dueAtMillis,
                        reps = card.reps,
                        lapses = card.lapses
                    )
                    inputState.update { state ->
                        if (state.isCardUnavailable) {
                            return@update state
                        }
                        if (state.hasLoadedInitialValues) {
                            val refreshedFrontText = refreshCardEditorText(
                                text = state.frontText,
                                savedText = state.savedFrontText,
                                selection = state.frontTextSelection,
                                observedText = card.frontText
                            )
                            val refreshedBackText = refreshCardEditorText(
                                text = state.backText,
                                savedText = state.savedBackText,
                                selection = state.backTextSelection,
                                observedText = card.backText
                            )
                            return@update state.copy(
                                frontText = refreshedFrontText.text,
                                backText = refreshedBackText.text,
                                savedFrontText = card.frontText,
                                savedBackText = card.backText,
                                frontTextSelection = refreshedFrontText.selection,
                                backTextSelection = refreshedBackText.selection,
                                selectedTags = applyTagSelectionChanges(
                                    savedTags = state.savedTags,
                                    selectedTags = state.selectedTags,
                                    currentTags = card.tags
                                ),
                                savedTags = card.tags,
                                savedStatus = card.status,
                                statusChange = state.statusChange?.takeUnless { status -> status == card.status },
                                schedulingMetadata = schedulingMetadata
                            )
                        }
                        state.copy(
                            frontText = card.frontText,
                            backText = card.backText,
                            savedFrontText = card.frontText,
                            savedBackText = card.backText,
                            selectedTags = card.tags,
                            savedTags = card.tags,
                            savedStatus = card.status,
                            hasLoadedInitialValues = true,
                            editingWorkspaceId = card.workspaceId,
                            schedulingMetadata = schedulingMetadata
                        )
                    }
                }
            }
        }

        uiState = combine(
            workspaceRepository.observeWorkspaceTagsSummary(),
            inputState
        ) { tagsSummary, currentState ->
            CardEditorUiState(
                isLoading = currentState.hasLoadedInitialValues.not(),
                isCardUnavailable = currentState.isCardUnavailable,
                title = if (editingCardId == null) textProvider.newCardTitle else textProvider.editCardTitle,
                isEditing = editingCardId != null,
                editingWorkspaceId = currentState.editingWorkspaceId,
                frontText = currentState.frontText,
                backText = currentState.backText,
                frontTextSelection = clampCardEditorTextSelection(
                    selection = currentState.frontTextSelection,
                    text = currentState.frontText
                ),
                backTextSelection = clampCardEditorTextSelection(
                    selection = currentState.backTextSelection,
                    text = currentState.backText
                ),
                frontManagedImageReferences = parseManagedImageReferences(text = currentState.frontText),
                backManagedImageReferences = parseManagedImageReferences(text = currentState.backText),
                selectedTags = normalizeTags(
                    values = currentState.selectedTags,
                    referenceTags = tagsSummary.tags.map(WorkspaceTagSummary::tag)
                ),
                status = currentState.statusChange ?: currentState.savedStatus,
                availableTagSuggestions = tagsSummary.tags,
                schedulingMetadata = currentState.schedulingMetadata,
                frontTextErrorMessage = currentState.frontTextErrorMessage,
                backTextErrorMessage = currentState.backTextErrorMessage,
                tagsErrorMessage = currentState.tagsErrorMessage,
                errorMessage = currentState.errorMessage,
                isDirty = currentState.isDirty
            )
        }.stateIn(
            scope = viewModelScope,
            started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
            initialValue = CardEditorUiState(
                isLoading = editingCardId != null,
                isCardUnavailable = false,
                title = if (editingCardId == null) textProvider.newCardTitle else textProvider.editCardTitle,
                isEditing = editingCardId != null,
                editingWorkspaceId = null,
                frontText = "",
                backText = "",
                frontTextSelection = CardEditorTextSelection(start = 0, end = 0),
                backTextSelection = CardEditorTextSelection(start = 0, end = 0),
                frontManagedImageReferences = emptyList(),
                backManagedImageReferences = emptyList(),
                selectedTags = emptyList(),
                status = CardStatus.ACTIVE,
                availableTagSuggestions = emptyList(),
                schedulingMetadata = null,
                frontTextErrorMessage = "",
                backTextErrorMessage = "",
                tagsErrorMessage = "",
                errorMessage = "",
                isDirty = false
            )
        )
    }

    fun updateFrontText(
        frontText: String,
        selection: CardEditorTextSelection
    ) {
        inputState.update { state ->
            state.copy(
                frontText = frontText,
                frontTextSelection = clampCardEditorTextSelection(
                    selection = selection,
                    text = frontText
                ),
                frontTextErrorMessage = "",
                errorMessage = "",
                isDirty = true
            )
        }
    }

    fun updateBackText(
        backText: String,
        selection: CardEditorTextSelection
    ) {
        inputState.update { state ->
            state.copy(
                backText = backText,
                backTextSelection = clampCardEditorTextSelection(
                    selection = selection,
                    text = backText
                ),
                backTextErrorMessage = "",
                errorMessage = "",
                isDirty = true
            )
        }
    }

    fun updateFrontTextSelection(selection: CardEditorTextSelection) {
        inputState.update { state ->
            state.copy(
                frontTextSelection = clampCardEditorTextSelection(
                    selection = selection,
                    text = state.frontText
                )
            )
        }
    }

    fun updateBackTextSelection(selection: CardEditorTextSelection) {
        inputState.update { state ->
            state.copy(
                backTextSelection = clampCardEditorTextSelection(
                    selection = selection,
                    text = state.backText
                )
            )
        }
    }

    fun insertManagedImageMarkdown(
        field: CardEditorTextField,
        markdown: String
    ) {
        val normalizedMarkdown = markdown.trim()
        require(normalizedMarkdown.isNotBlank()) {
            "Managed image markdown must not be blank."
        }

        inputState.update { state ->
            when (field) {
                CardEditorTextField.FRONT -> {
                    val edit = insertMarkdownAtSelection(
                        text = state.frontText,
                        selection = state.frontTextSelection,
                        markdown = normalizedMarkdown
                    )
                    state.copy(
                        frontText = edit.text,
                        frontTextSelection = edit.selection,
                        frontTextErrorMessage = "",
                        errorMessage = "",
                        isDirty = true
                    )
                }

                CardEditorTextField.BACK -> {
                    val edit = insertMarkdownAtSelection(
                        text = state.backText,
                        selection = state.backTextSelection,
                        markdown = normalizedMarkdown
                    )
                    state.copy(
                        backText = edit.text,
                        backTextSelection = edit.selection,
                        backTextErrorMessage = "",
                        errorMessage = "",
                        isDirty = true
                    )
                }
            }
        }
    }

    fun removeManagedImageReference(
        field: CardEditorTextField,
        referenceKey: String
    ) {
        require(referenceKey.isNotBlank()) {
            "Managed image reference key must not be blank."
        }

        inputState.update { state ->
            when (field) {
                CardEditorTextField.FRONT -> {
                    val edit = removeManagedImageReferenceFromText(
                        text = state.frontText,
                        selection = state.frontTextSelection,
                        referenceKey = referenceKey
                    ) ?: return@update state.copy(
                        errorMessage = textProvider.imageReferenceMissing
                    )
                    state.copy(
                        frontText = edit.text,
                        frontTextSelection = edit.selection,
                        frontTextErrorMessage = "",
                        errorMessage = "",
                        isDirty = true
                    )
                }

                CardEditorTextField.BACK -> {
                    val edit = removeManagedImageReferenceFromText(
                        text = state.backText,
                        selection = state.backTextSelection,
                        referenceKey = referenceKey
                    ) ?: return@update state.copy(
                        errorMessage = textProvider.imageReferenceMissing
                    )
                    state.copy(
                        backText = edit.text,
                        backTextSelection = edit.selection,
                        backTextErrorMessage = "",
                        errorMessage = "",
                        isDirty = true
                    )
                }
            }
        }
    }

    fun toggleTag(tag: String) {
        val referenceTags = currentReferenceTags()
        inputState.update { state ->
            state.copy(
                selectedTags = normalizeTags(
                    values = toggleTagSelection(
                        selectedTags = state.selectedTags,
                        tag = tag
                    ),
                    referenceTags = referenceTags
                ),
                tagsErrorMessage = "",
                errorMessage = "",
                isDirty = true
            )
        }
    }

    fun addTag(rawValue: String) {
        val referenceTags = currentReferenceTags()
        val normalizedTag = normalizeTags(
            values = listOf(rawValue),
            referenceTags = referenceTags + uiState.value.selectedTags
        ).firstOrNull()

        if (normalizedTag == null) {
            inputState.update { state ->
                state.copy(
                    tagsErrorMessage = textProvider.enterTagBeforeAdding,
                    errorMessage = "",
                    isDirty = true
                )
            }
            return
        }

        inputState.update { state ->
            state.copy(
                selectedTags = normalizeTags(
                    values = state.selectedTags + normalizedTag,
                    referenceTags = referenceTags
                ),
                tagsErrorMessage = "",
                errorMessage = "",
                isDirty = true
            )
        }
    }

    fun removeTag(tag: String) {
        inputState.update { state ->
            state.copy(
                selectedTags = state.selectedTags.filter { value ->
                    value != tag
                },
                tagsErrorMessage = "",
                errorMessage = "",
                isDirty = true
            )
        }
    }

    fun updateStatus(status: CardStatus) {
        inputState.update { state ->
            state.copy(
                statusChange = status.takeUnless { it == state.savedStatus },
                errorMessage = "",
                isDirty = true
            )
        }
    }

    suspend fun save(editingCardId: String?): CardDraft? {
        val state = inputState.value
        if (!state.hasLoadedInitialValues || state.isCardUnavailable) return null
        val isCreating = editingCardId == null
        val savesFrontText = isCreating || state.frontText.trim() != state.savedFrontText.trim()
        val savesBackText = isCreating || state.backText.trim() != state.savedBackText.trim()
        val validation = validateCardEditorInput(
            frontText = state.frontText.takeIf { savesFrontText },
            backText = state.backText.takeIf { savesBackText },
            textProvider = textProvider
        )

        if (validation.isValid.not()) {
            inputState.update { currentState ->
                currentState.copy(
                    frontTextErrorMessage = validation.frontTextErrorMessage,
                    backTextErrorMessage = validation.backTextErrorMessage,
                    errorMessage = validation.errorMessage
                )
            }
            return null
        }

        val cardDraft = buildCardEditorDraft(
            frontText = state.frontText,
            backText = state.backText,
            selectedTags = state.selectedTags,
            referenceTags = currentReferenceTags(),
            status = state.statusChange
        )

        val savedDraft = try {
            if (editingCardId == null) {
                cardsRepository.createCard(cardDraft = cardDraft)
                cardDraft
            } else {
                cardsRepository.applyCardEdits(
                    cardId = editingCardId,
                    edits = CardEdits(
                        frontText = cardDraft.frontText.takeIf { savesFrontText },
                        backText = cardDraft.backText.takeIf { savesBackText },
                        savedFrontText = state.savedFrontText,
                        savedBackText = state.savedBackText,
                        savedTags = state.savedTags,
                        selectedTags = cardDraft.tags,
                        status = cardDraft.status
                    )
                )
            }
        } catch (error: CardUnavailableException) {
            markCardUnavailable()
            return null
        } catch (error: LocalOutboxWritesBlockedException) {
            showWritesBlocked()
            return null
        }

        inputState.update { currentState ->
            currentState.copy(
                frontTextErrorMessage = "",
                backTextErrorMessage = "",
                tagsErrorMessage = "",
                errorMessage = "",
                isDirty = false
            )
        }
        return savedDraft
    }

    suspend fun delete(editingCardId: String): Boolean {
        return try {
            cardsRepository.deleteCard(cardId = editingCardId)
            true
        } catch (error: LocalOutboxWritesBlockedException) {
            showWritesBlocked()
            false
        }
    }

    private fun markCardUnavailable() {
        inputState.update { state ->
            state.copy(
                errorMessage = textProvider.cardUnavailable,
                hasLoadedInitialValues = true,
                isCardUnavailable = true
            )
        }
    }

    private fun showWritesBlocked() {
        inputState.update { state ->
            if (state.isCardUnavailable) state else state.copy(errorMessage = textProvider.writesBlocked)
        }
    }

    private fun currentReferenceTags(): List<String> {
        return uiState.value.availableTagSuggestions.map(WorkspaceTagSummary::tag)
    }
}

private data class CardEditorValidationResult(
    val isValid: Boolean,
    val frontTextErrorMessage: String,
    val backTextErrorMessage: String,
    val errorMessage: String
)

private data class CardEditorTextEditResult(
    val text: String,
    val selection: CardEditorTextSelection
)

private fun validateCardEditorInput(
    frontText: String?,
    backText: String?,
    textProvider: CardsTextProvider
): CardEditorValidationResult {
    val frontTextErrorMessage = if (frontText?.isBlank() == true) {
        textProvider.frontTextRequired
    } else {
        ""
    }
    val backTextErrorMessage = if (backText?.isBlank() == true) {
        textProvider.backTextRequired
    } else {
        ""
    }

    return CardEditorValidationResult(
        isValid = frontTextErrorMessage.isEmpty() && backTextErrorMessage.isEmpty(),
        frontTextErrorMessage = frontTextErrorMessage,
        backTextErrorMessage = backTextErrorMessage,
        errorMessage = frontTextErrorMessage.ifEmpty { backTextErrorMessage }
    )
}

private fun toggleTagSelection(selectedTags: List<String>, tag: String): List<String> {
    if (selectedTags.contains(tag)) {
        return selectedTags.filter { value ->
            value != tag
        }
    }

    return selectedTags + tag
}

// An image reference, optionally titled, followed only by spaces/tabs at the end of the text.
private val trailingImageMarkdownRegex = Regex("""!\[[^\]\n]*]\([^\s)]+(?:\s+"[^"\n]*")?\)[ \t]*\z""")

private fun insertMarkdownAtSelection(
    text: String,
    selection: CardEditorTextSelection,
    markdown: String
): CardEditorTextEditResult {
    val normalizedSelection = clampCardEditorTextSelection(selection = selection, text = text)
    val textBeforeSelection = text.substring(startIndex = 0, endIndex = normalizedSelection.start)
    val prefix = if (textBeforeSelection.endsWith("\n") || normalizedSelection.start == 0) {
        ""
    } else if (trailingImageMarkdownRegex.containsMatchIn(input = textBeforeSelection)) {
        // Images in one paragraph render as a gallery.
        " "
    } else {
        "\n\n"
    }
    val suffix = if (text.substring(startIndex = normalizedSelection.end).startsWith("\n") ||
        normalizedSelection.end == text.length
    ) {
        ""
    } else {
        "\n\n"
    }
    val insertedMarkdown = "$prefix$markdown$suffix"
    val updatedText = text.replaceRange(
        startIndex = normalizedSelection.start,
        endIndex = normalizedSelection.end,
        replacement = insertedMarkdown
    )
    val cursorIndex = normalizedSelection.start + insertedMarkdown.length
    return CardEditorTextEditResult(
        text = updatedText,
        selection = CardEditorTextSelection(start = cursorIndex, end = cursorIndex)
    )
}

private fun removeManagedImageReferenceFromText(
    text: String,
    selection: CardEditorTextSelection,
    referenceKey: String
): CardEditorTextEditResult? {
    val match = findManagedImageMarkdownMatches(text = text).firstOrNull { currentMatch ->
        currentMatch.toEditorReference().referenceKey == referenceKey
    } ?: return null
    val updatedText = text.removeRange(
        startIndex = match.markdownRange.first,
        endIndex = match.markdownRange.last + 1
    )
    return CardEditorTextEditResult(
        text = updatedText,
        selection = shiftSelectionAfterRemoval(
            selection = selection,
            removedStartIndex = match.markdownRange.first,
            removedEndIndexExclusive = match.markdownRange.last + 1
        )
    )
}

private fun parseManagedImageReferences(text: String): List<CardEditorManagedImageReference> {
    return findManagedImageMarkdownMatches(text = text).map(ManagedImageMarkdownMatch::toEditorReference)
}

private fun ManagedImageMarkdownMatch.toEditorReference(): CardEditorManagedImageReference {
    return CardEditorManagedImageReference(
        referenceKey = "${markdownRange.first}:${markdownRange.last + 1}:${reference.mediaAssetId}",
        mediaAssetId = reference.mediaAssetId,
        state = reference.state,
        label = label.trim().ifEmpty { null }
    )
}

private fun refreshCardEditorText(
    text: String,
    savedText: String,
    selection: CardEditorTextSelection,
    observedText: String
): CardEditorTextEditResult {
    if (observedText == savedText) return CardEditorTextEditResult(text = text, selection = selection)
    if (text.trim() == savedText.trim()) {
        return CardEditorTextEditResult(
            text = observedText,
            selection = clampCardEditorTextSelection(selection = selection, text = observedText)
        )
    }

    val replacements = managedImageStateReplacements(
        savedText = savedText,
        draftText = text,
        currentText = observedText
    )

    var refreshedText: String = text
    var refreshedSelection: CardEditorTextSelection = selection
    replacements.forEach { (range, replacement) ->
        refreshedText = refreshedText.replaceRange(
            range = range,
            replacement = replacement
        )
        refreshedSelection = shiftSelectionAfterReplacement(
            selection = refreshedSelection,
            replacedStartIndex = range.first,
            replacedEndIndexExclusive = range.last + 1,
            replacementLength = replacement.length
        )
    }

    return CardEditorTextEditResult(
        text = refreshedText,
        selection = clampCardEditorTextSelection(
            selection = refreshedSelection,
            text = refreshedText
        )
    )
}

private fun clampCardEditorTextSelection(
    selection: CardEditorTextSelection,
    text: String
): CardEditorTextSelection {
    val start = selection.start.coerceIn(minimumValue = 0, maximumValue = text.length)
    val end = selection.end.coerceIn(minimumValue = 0, maximumValue = text.length)
    val normalizedStart = minOf(start, end)
    val normalizedEnd = maxOf(start, end)
    return CardEditorTextSelection(start = normalizedStart, end = normalizedEnd)
}

private fun shiftSelectionAfterReplacement(
    selection: CardEditorTextSelection,
    replacedStartIndex: Int,
    replacedEndIndexExclusive: Int,
    replacementLength: Int
): CardEditorTextSelection {
    val shiftedStart: Int = shiftTextOffsetAfterReplacement(
        offset = selection.start,
        replacedStartIndex = replacedStartIndex,
        replacedEndIndexExclusive = replacedEndIndexExclusive,
        replacementLength = replacementLength
    )
    val shiftedEnd: Int = shiftTextOffsetAfterReplacement(
        offset = selection.end,
        replacedStartIndex = replacedStartIndex,
        replacedEndIndexExclusive = replacedEndIndexExclusive,
        replacementLength = replacementLength
    )
    return CardEditorTextSelection(
        start = minOf(shiftedStart, shiftedEnd),
        end = maxOf(shiftedStart, shiftedEnd)
    )
}

private fun shiftTextOffsetAfterReplacement(
    offset: Int,
    replacedStartIndex: Int,
    replacedEndIndexExclusive: Int,
    replacementLength: Int
): Int {
    val replacedLength: Int = replacedEndIndexExclusive - replacedStartIndex
    return when {
        offset <= replacedStartIndex -> offset
        offset >= replacedEndIndexExclusive -> offset + replacementLength - replacedLength
        else -> replacedStartIndex + minOf(offset - replacedStartIndex, replacementLength)
    }
}

private fun shiftSelectionAfterRemoval(
    selection: CardEditorTextSelection,
    removedStartIndex: Int,
    removedEndIndexExclusive: Int
): CardEditorTextSelection {
    val removedLength = removedEndIndexExclusive - removedStartIndex
    val shiftedStart = shiftTextOffsetAfterRemoval(
        offset = selection.start,
        removedStartIndex = removedStartIndex,
        removedEndIndexExclusive = removedEndIndexExclusive,
        removedLength = removedLength
    )
    val shiftedEnd = shiftTextOffsetAfterRemoval(
        offset = selection.end,
        removedStartIndex = removedStartIndex,
        removedEndIndexExclusive = removedEndIndexExclusive,
        removedLength = removedLength
    )
    return CardEditorTextSelection(
        start = minOf(shiftedStart, shiftedEnd),
        end = maxOf(shiftedStart, shiftedEnd)
    )
}

private fun shiftTextOffsetAfterRemoval(
    offset: Int,
    removedStartIndex: Int,
    removedEndIndexExclusive: Int,
    removedLength: Int
): Int {
    return when {
        offset <= removedStartIndex -> offset
        offset >= removedEndIndexExclusive -> offset - removedLength
        else -> removedStartIndex
    }
}
