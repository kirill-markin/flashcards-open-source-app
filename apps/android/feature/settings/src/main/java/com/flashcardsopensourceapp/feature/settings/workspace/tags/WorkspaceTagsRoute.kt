package com.flashcardsopensourceapp.feature.settings.workspace.tags

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material3.Badge
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.flashcardsopensourceapp.core.ui.R as CoreUiR
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeSnapshot
import com.flashcardsopensourceapp.data.local.review.RecentTagBadgeStore
import com.flashcardsopensourceapp.feature.settings.R

const val workspaceTagsSearchFieldTag: String = "workspace_tags_search_field"

fun workspaceTagRowTag(tag: String): String {
    return "workspace_tag_row_${normalizeTagKey(tag = tag)}"
}

fun workspaceTagCardsCountTag(tag: String): String {
    return "workspace_tag_cards_count_${normalizeTagKey(tag = tag)}"
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WorkspaceTagsRoute(
    uiState: WorkspaceTagsUiState,
    recentTagBadges: RecentTagBadgeStore,
    onSearchQueryChange: (String) -> Unit,
    onOpenTag: (String) -> Unit,
    onBack: () -> Unit
) {
    val workspaceId = uiState.workspaceId
    val lifecycleOwner = LocalLifecycleOwner.current
    val badgeSnapshot by produceState<RecentTagBadgeSnapshot?>(null, recentTagBadges, workspaceId, lifecycleOwner) {
        if (workspaceId == null) return@produceState
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            try {
                recentTagBadges.observeRecentTagBadges().collect { value = it }
            } finally {
                value = null
            }
        }
    }

    val recentTagKeys = recentTagBadges.recentTagKeysForWorkspace(snapshot = badgeSnapshot, workspaceId = workspaceId)

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(stringResource(R.string.settings_workspace_tags_title))
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                            contentDescription = stringResource(R.string.settings_back_content_description)
                        )
                    }
                }
            )
        }
    ) { innerPadding ->
        LazyColumn(
            contentPadding = PaddingValues(
                start = 16.dp,
                top = 16.dp,
                end = 16.dp,
                bottom = 24.dp
            ),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding)
                .imePadding()
        ) {
            item {
                OutlinedTextField(
                    value = uiState.searchQuery,
                    onValueChange = onSearchQueryChange,
                    label = {
                        Text(stringResource(R.string.settings_workspace_tags_search_label))
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag(tag = workspaceTagsSearchFieldTag)
                )
            }

            if (uiState.tags.isEmpty()) {
                item {
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Text(
                            text = if (uiState.searchQuery.isEmpty()) {
                                stringResource(R.string.settings_workspace_tags_empty)
                            } else {
                                stringResource(R.string.settings_workspace_tags_empty_search)
                            },
                            modifier = Modifier.padding(20.dp)
                        )
                    }
                }
            } else {
                items(uiState.tags, key = { tag -> tag.tag }) { tagSummary ->
                    ListItem(
                        content = {
                            Text(tagSummary.tag)
                        },
                        supportingContent = {
                            Text(
                                pluralStringResource(
                                    R.plurals.settings_tag_cards_count,
                                    tagSummary.cardsCount,
                                    tagSummary.cardsCount
                                ),
                                modifier = Modifier.testTag(
                                    tag = workspaceTagCardsCountTag(tag = tagSummary.tag)
                                )
                            )
                        },
                        trailingContent = if (normalizeTagKey(tagSummary.tag) in recentTagKeys) {
                            {
                                Badge(
                                    containerColor = MaterialTheme.colorScheme.secondaryContainer,
                                    contentColor = MaterialTheme.colorScheme.onSecondaryContainer
                                ) {
                                    Text(stringResource(CoreUiR.string.tag_recent_badge))
                                }
                            }
                        } else {
                            null
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(CardDefaults.shape)
                            .testTag(tag = workspaceTagRowTag(tag = tagSummary.tag))
                            .clickable {
                                onOpenTag(tagSummary.tag)
                            }
                    )
                }
            }

            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    ListItem(
                        content = {
                            Text(stringResource(R.string.settings_workspace_tags_total_cards_title))
                        },
                        supportingContent = {
                            Column(
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Text(
                                    text = pluralStringResource(
                                        id = R.plurals.settings_cards_count,
                                        count = uiState.totalCards,
                                        uiState.totalCards
                                    )
                                )
                                Text(
                                    stringResource(R.string.settings_workspace_tags_total_cards_body),
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                        }
                    )
                }
            }
        }
    }
}
