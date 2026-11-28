package com.flashcardsopensourceapp.feature.cards.editor

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.AccessTime
import androidx.compose.material.icons.outlined.Autorenew
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.ui.R as CoreUiR
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.feature.cards.R
import com.flashcardsopensourceapp.feature.cards.cardEditorBackSummaryCardTag
import com.flashcardsopensourceapp.feature.cards.cardEditorFrontSummaryCardTag
import com.flashcardsopensourceapp.feature.cards.cardEditorSaveButtonTag
import com.flashcardsopensourceapp.feature.cards.cardEditorStatusSwitchTag
import com.flashcardsopensourceapp.feature.cards.cardEditorTagsSummaryCardTag
import com.flashcardsopensourceapp.feature.cards.formatCardsCount
import com.flashcardsopensourceapp.feature.cards.formatCardsDueLabel
import com.flashcardsopensourceapp.feature.cards.formatCardsTagSelectionSummary
import com.flashcardsopensourceapp.feature.cards.formatCardsTextPreview
import com.flashcardsopensourceapp.feature.cards.formatCardStatus

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CardEditorRoute(
    uiState: CardEditorUiState,
    onOpenFrontTextEditor: () -> Unit,
    onOpenBackTextEditor: () -> Unit,
    onOpenTagsEditor: () -> Unit,
    onEditWithAi: (() -> Unit)?,
    onRemoveTag: (String) -> Unit,
    onStatusChange: (CardStatus) -> Unit,
    onSave: () -> Unit,
    onResetProgress: (() -> Unit)?,
    onDelete: (() -> Unit)?,
    onBack: () -> Unit
) {
    val resources = LocalContext.current.resources
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(uiState.title)
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                            contentDescription = stringResource(id = R.string.cards_editor_back_content_description)
                        )
                    }
                }
            )
        }
    ) { innerPadding ->
        if (uiState.isLoading) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
            ) {
                CircularProgressIndicator()
            }
            return@Scaffold
        }

        if (uiState.isCardUnavailable) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .padding(16.dp)
            ) {
                Card(modifier = Modifier.fillMaxWidth()) {
                    Text(
                        text = uiState.errorMessage,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(20.dp)
                    )
                }
                OutlinedButton(
                    onClick = onBack,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 16.dp)
                ) {
                    Text(stringResource(id = R.string.cards_editor_back_content_description))
                }
            }
            return@Scaffold
        }

        LazyColumn(
            contentPadding = PaddingValues(
                start = 16.dp,
                top = innerPadding.calculateTopPadding() + 16.dp,
                end = 16.dp,
                bottom = innerPadding.calculateBottomPadding() + 32.dp
            ),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            modifier = Modifier.fillMaxSize()
        ) {
            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    Text(
                        text = stringResource(id = R.string.cards_editor_guidance),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(16.dp)
                    )
                }
            }

            if (uiState.errorMessage.isNotEmpty()) {
                item {
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Text(
                            text = uiState.errorMessage,
                            color = MaterialTheme.colorScheme.error,
                            modifier = Modifier.padding(16.dp)
                        )
                    }
                }
            }

            if (onEditWithAi != null) {
                item {
                    OutlinedButton(
                        onClick = onEditWithAi,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text(stringResource(id = R.string.cards_edit_with_ai))
                    }
                }
            }

            item {
                Text(
                    text = stringResource(id = R.string.cards_text_section),
                    style = MaterialTheme.typography.titleSmall
                )
            }

            item {
                NavigationSummaryCard(
                    modifier = Modifier.testTag(cardEditorFrontSummaryCardTag),
                    title = stringResource(id = R.string.cards_front_title),
                    summary = formatCardsTextPreview(resources = resources, text = uiState.frontText),
                    supportingText = stringResource(id = R.string.cards_front_supporting_text),
                    icon = {
                        Icon(
                            imageVector = Icons.Outlined.Description,
                            contentDescription = null
                        )
                    },
                    contentSource = uiState.frontText,
                    onClick = onOpenFrontTextEditor
                )
            }

            if (uiState.frontTextErrorMessage.isNotEmpty()) {
                item {
                    Text(
                        text = uiState.frontTextErrorMessage,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(start = 16.dp)
                    )
                }
            }

            item {
                NavigationSummaryCard(
                    modifier = Modifier.testTag(cardEditorBackSummaryCardTag),
                    title = stringResource(id = R.string.cards_back_title),
                    summary = formatCardsTextPreview(resources = resources, text = uiState.backText),
                    supportingText = stringResource(id = R.string.cards_back_supporting_text),
                    icon = {
                        Icon(
                            imageVector = Icons.Outlined.Description,
                            contentDescription = null
                        )
                    },
                    contentSource = uiState.backText,
                    onClick = onOpenBackTextEditor
                )
            }

            if (uiState.backTextErrorMessage.isNotEmpty()) {
                item {
                    Text(
                        text = uiState.backTextErrorMessage,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(start = 16.dp)
                    )
                }
            }

            item {
                Text(
                    text = stringResource(id = R.string.cards_metadata_section),
                    style = MaterialTheme.typography.titleSmall
                )
            }

            item {
                NavigationSummaryCard(
                    modifier = Modifier.testTag(cardEditorTagsSummaryCardTag),
                    title = stringResource(id = R.string.cards_tags_title),
                    summary = formatCardsTagSelectionSummary(resources = resources, tags = uiState.selectedTags),
                    supportingText = if (uiState.availableTagSuggestions.isEmpty()) {
                        stringResource(id = R.string.cards_tags_summary_no_workspace_tags)
                    } else {
                        stringResource(
                            id = R.string.cards_tags_summary_workspace_tags_available_label,
                            uiState.availableTagSuggestions.size
                        )
                    },
                    icon = {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.Label,
                            contentDescription = null
                        )
                    },
                    onClick = onOpenTagsEditor
                )
            }

            if (uiState.tagsErrorMessage.isNotEmpty()) {
                item {
                    Text(
                        text = uiState.tagsErrorMessage,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(start = 16.dp)
                    )
                }
            }

            if (uiState.selectedTags.isNotEmpty()) {
                item {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        uiState.selectedTags.forEach { tag ->
                            InputChip(
                                selected = true,
                                onClick = {
                                    onRemoveTag(tag)
                                },
                                label = {
                                    Text(tag)
                                },
                                trailingIcon = {
                                    Icon(
                                        imageVector = Icons.Outlined.Close,
                                        contentDescription = null
                                    )
                                }
                            )
                        }
                    }
                }
            }

            item {
                val isSuspended = uiState.status == CardStatus.SUSPENDED
                ListItem(
                    headlineContent = { Text(stringResource(CoreUiR.string.card_review_status)) },
                    supportingContent = { Text(formatCardStatus(resources = resources, status = uiState.status)) },
                    trailingContent = {
                        Switch(checked = isSuspended, onCheckedChange = null)
                    },
                    modifier = Modifier
                        .testTag(cardEditorStatusSwitchTag)
                        .toggleable(value = isSuspended, role = Role.Switch) { checked ->
                            onStatusChange(if (checked) CardStatus.SUSPENDED else CardStatus.ACTIVE)
                        }
                )
            }

            if (uiState.isEditing) {
                val metadata = requireNotNull(uiState.schedulingMetadata) {
                    "Scheduling metadata must be available before rendering an edit card."
                }
                item {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        CardEditorMetadataItem(
                            icon = Icons.Outlined.AccessTime,
                            label = stringResource(
                                id = R.string.cards_due_label,
                                formatCardsDueLabel(
                                    resources = resources,
                                    dueAtMillis = metadata.dueAtMillis
                                )
                            )
                        )
                        CardEditorMetadataItem(
                            icon = Icons.Outlined.Autorenew,
                            label = stringResource(
                                id = R.string.cards_reps_label,
                                formatCardsCount(resources = resources, count = metadata.reps)
                            )
                        )
                        CardEditorMetadataItem(
                            icon = Icons.Outlined.WarningAmber,
                            label = stringResource(
                                id = R.string.cards_lapses_label,
                                formatCardsCount(resources = resources, count = metadata.lapses)
                            )
                        )
                    }
                }
            }

            item {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    OutlinedButton(
                        onClick = onBack,
                        modifier = Modifier.weight(1f)
                    ) {
                        Text(stringResource(id = R.string.cards_cancel))
                    }
                    Button(
                        onClick = onSave,
                        modifier = Modifier
                            .weight(1f)
                            .testTag(cardEditorSaveButtonTag)
                    ) {
                        Text(stringResource(id = R.string.cards_save))
                    }
                }
            }

            if (onDelete != null) {
                item {
                    HorizontalDivider()
                }

                if (onResetProgress != null) {
                    item {
                        OutlinedButton(
                            onClick = onResetProgress,
                            modifier = Modifier.fillMaxWidth().testTag("card_editor_reset_progress")
                        ) {
                            Text(stringResource(R.string.cards_editor_reset_progress))
                        }
                    }
                }

                item {
                    OutlinedButton(
                        onClick = onDelete,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text(stringResource(id = R.string.cards_delete_card))
                    }
                }
            }
        }
    }
}

@Composable
fun CardEditorLoadingOrUnavailableRoute(
    uiState: CardEditorUiState,
    onBack: () -> Unit
) {
    require(uiState.isLoading || uiState.isCardUnavailable) {
        "Loading or unavailable card editor route requires a matching UI state."
    }
    val unavailableAction: () -> Unit = {
        error("Card editor actions are unavailable while the card is loading or unavailable.")
    }
    CardEditorRoute(
        uiState = uiState,
        onOpenFrontTextEditor = unavailableAction,
        onOpenBackTextEditor = unavailableAction,
        onOpenTagsEditor = unavailableAction,
        onEditWithAi = null,
        onRemoveTag = { unavailableAction() },
        onStatusChange = { unavailableAction() },
        onSave = unavailableAction,
        onResetProgress = null,
        onDelete = null,
        onBack = onBack
    )
}

@Composable
private fun CardEditorMetadataItem(
    icon: ImageVector,
    label: String
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant
        )
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
    }
}
