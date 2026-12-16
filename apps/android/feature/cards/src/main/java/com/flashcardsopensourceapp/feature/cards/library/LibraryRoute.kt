package com.flashcardsopensourceapp.feature.cards.library

import androidx.annotation.DrawableRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedListItem
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.LocalFlashcardsAppearance
import com.flashcardsopensourceapp.feature.cards.R
import com.flashcardsopensourceapp.feature.cards.formatCardsCount
import com.flashcardsopensourceapp.feature.cards.libraryCardsRowTag
import com.flashcardsopensourceapp.feature.cards.libraryDeckCatalogRowTag
import com.flashcardsopensourceapp.feature.cards.libraryDecksRowTag
import com.flashcardsopensourceapp.feature.cards.libraryExportRowTag
import com.flashcardsopensourceapp.feature.cards.libraryImportRowTag
import com.flashcardsopensourceapp.feature.cards.libraryScreenTag
import com.flashcardsopensourceapp.feature.cards.libraryTagsRowTag

@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun LibraryRoute(
    uiState: LibraryUiState,
    onOpenCards: () -> Unit,
    onOpenTags: () -> Unit,
    onOpenDecks: () -> Unit,
    onOpenDeckCatalog: () -> Unit,
    onOpenImport: () -> Unit,
    onOpenExport: () -> Unit
) {
    Scaffold(
        topBar = {
            TopAppBar(
                expandedHeight = 80.dp,
                title = {
                    Text(
                        text = stringResource(id = R.string.library_title),
                        style = MaterialTheme.typography.headlineLargeEmphasized,
                        fontWeight = FontWeight.Bold
                    )
                }
            )
        }
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding)
                .testTag(libraryScreenTag)
        ) {
            item {
                LibraryRootSectionTitle(title = stringResource(id = R.string.library_your_cards_section_title))
            }
            item {
                LibraryRootRow(
                    title = stringResource(id = R.string.library_cards_title),
                    summary = stringResource(id = R.string.library_cards_summary),
                    count = uiState.cardsCount,
                    icon = R.drawable.ms_style,
                    index = 0,
                    groupSize = 3,
                    testTag = libraryCardsRowTag,
                    onClick = onOpenCards
                )
            }
            item {
                LibraryRootRow(
                    title = stringResource(id = R.string.library_tags_title),
                    summary = stringResource(id = R.string.library_tags_summary),
                    count = uiState.tagsCount,
                    icon = R.drawable.ms_sell,
                    index = 1,
                    groupSize = 3,
                    testTag = libraryTagsRowTag,
                    onClick = onOpenTags
                )
            }
            item {
                LibraryRootRow(
                    title = stringResource(id = R.string.library_decks_title),
                    summary = stringResource(id = R.string.library_decks_summary),
                    count = uiState.decksCount,
                    icon = R.drawable.ms_collections_bookmark,
                    index = 2,
                    groupSize = 3,
                    testTag = libraryDecksRowTag,
                    onClick = onOpenDecks
                )
            }
            item {
                LibraryRootSectionTitle(title = stringResource(id = R.string.library_add_cards_section_title))
            }
            item {
                LibraryRootRow(
                    title = stringResource(id = R.string.library_deck_catalog_title),
                    summary = stringResource(id = R.string.library_deck_catalog_summary),
                    count = null,
                    icon = R.drawable.ms_library_books,
                    index = 0,
                    groupSize = 2,
                    testTag = libraryDeckCatalogRowTag,
                    onClick = onOpenDeckCatalog
                )
            }
            item {
                LibraryRootRow(
                    title = stringResource(id = R.string.library_import_title),
                    summary = stringResource(id = R.string.library_import_sources_summary),
                    count = null,
                    icon = R.drawable.ms_download,
                    index = 1,
                    groupSize = 2,
                    testTag = libraryImportRowTag,
                    onClick = onOpenImport
                )
            }
            item {
                LibraryRootSectionTitle(title = stringResource(id = R.string.library_transfer_section_title))
            }
            item {
                LibraryRootRow(
                    title = stringResource(id = R.string.library_export_title),
                    summary = stringResource(id = R.string.library_export_summary),
                    count = null,
                    icon = R.drawable.ms_upload,
                    index = 0,
                    groupSize = 1,
                    testTag = libraryExportRowTag,
                    onClick = onOpenExport
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun LibraryRootSectionTitle(title: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.titleSmallEmphasized,
        color = when (LocalFlashcardsAppearance.current) {
            FlashcardsAppearance.DARK -> MaterialTheme.colorScheme.secondary
            FlashcardsAppearance.LIGHT -> MaterialTheme.colorScheme.onSurfaceVariant
        },
        modifier = Modifier
            .padding(start = 28.dp, top = 20.dp, end = 16.dp, bottom = 12.dp)
            .semantics { heading() }
    )
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun LibraryRootRow(
    title: String,
    summary: String,
    count: Int?,
    @DrawableRes icon: Int,
    index: Int,
    groupSize: Int,
    testTag: String,
    onClick: () -> Unit
) {
    val resources = LocalResources.current
    val trailingContent: (@Composable () -> Unit)? = count?.let { rowCount ->
        {
            Text(
                text = formatCardsCount(resources = resources, count = rowCount),
                style = MaterialTheme.typography.titleMediumEmphasized,
                color = MaterialTheme.colorScheme.onSurface,
                textAlign = TextAlign.End
            )
        }
    }

    SegmentedListItem(
        onClick = onClick,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = ListItemDefaults.SegmentedGap / 2)
            .testTag(tag = testTag),
        shapes = ListItemDefaults.segmentedShapes(index, groupSize),
        colors = ListItemDefaults.segmentedColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 15.dp),
        verticalAlignment = Alignment.CenterVertically,
        leadingContent = {
            Surface(shape = CircleShape, color = MaterialTheme.colorScheme.secondaryContainer) {
                Box(modifier = Modifier.size(42.dp), contentAlignment = Alignment.Center) {
                    Icon(
                        painter = painterResource(id = icon),
                        contentDescription = null,
                        modifier = Modifier.size(23.dp)
                    )
                }
            }
        },
        supportingContent = { Text(summary) },
        trailingContent = trailingContent
    ) {
        Text(text = title, style = MaterialTheme.typography.titleMedium)
    }
}

@Composable
internal fun LibrarySectionTitle(title: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.titleSmall,
        color = MaterialTheme.colorScheme.primary,
        modifier = Modifier
            .padding(start = 16.dp, top = 24.dp, end = 16.dp, bottom = 8.dp)
            .semantics { heading() }
    )
}

@Composable
internal fun LibraryRow(
    title: String,
    summary: String?,
    count: Int?,
    testTag: String,
    onClick: () -> Unit
) {
    val resources = LocalResources.current
    val trailingContent: (@Composable () -> Unit)? = count?.let { rowCount ->
        {
            Box(
                modifier = Modifier
                    .width(IntrinsicSize.Max)
                    .fillMaxHeight(),
                contentAlignment = Alignment.CenterEnd
            ) {
                Text(
                    text = formatCardsCount(resources = resources, count = rowCount),
                    style = MaterialTheme.typography.labelLarge,
                    textAlign = TextAlign.End
                )
            }
        }
    }

    val supportingContent: (@Composable () -> Unit)? = summary?.let { rowSummary ->
        {
            Text(rowSummary)
        }
    }

    // Material 3 top-aligns the trailing slot when supporting text wraps.
    val rowHeight = if (count != null) Modifier.height(IntrinsicSize.Min) else Modifier

    ListItem(
        content = {
            Text(title)
        },
        supportingContent = supportingContent,
        trailingContent = trailingContent,
        modifier = Modifier
            .testTag(testTag)
            .clickable(onClick = onClick)
            .then(rowHeight)
    )
}
