package com.flashcardsopensourceapp.feature.review

import android.util.Log
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewAction
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewActionFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.core.ui.bidiWrap
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext

@Composable
fun ReviewQueueRoute(
    viewModel: ReviewViewModel,
    mode: AnalyticsReviewMode,
    analytics: Analytics,
    onOpenCard: (String) -> Unit,
    onBack: () -> Unit
) {
    val presentation by viewModel.presentationState.collectAsStateWithLifecycle()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val state = presentation.uiState
    val resources = LocalResources.current
    val filter = bidiWrap(state.selectedFilterTitle, currentResourceLocale(resources))
    val title = "${stringResource(mode.titleResource)} · $filter"
    if (mode == AnalyticsReviewMode.REVIEW) {
        // The departing observer clears its pages. Only the resumed entry may own the next one.
        val initialGeneration = remember(viewModel) { state.previewGeneration }
        LaunchedEffect(lifecycle, viewModel) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                viewModel.observePreview()
            }
        }
        val preview = if (state.previewGeneration == initialGeneration) {
            state.copy(previewItems = emptyList(), isPreviewLoading = true, previewErrorMessage = "")
        } else state
        ReviewPreviewRoute(
            uiState = preview.copy(selectedFilterTitle = title),
            onLoadNextPreviewPageIfNeeded = viewModel::loadNextPreviewPageIfNeeded,
            onRetryPreview = viewModel::retryPreview,
            onOpenCard = onOpenCard,
            onBack = onBack
        )
        return
    }

    val texts = remember(resources) { ReviewTextProvider(resources) }
    var retry by remember { mutableIntStateOf(0) }
    var preview by remember(viewModel, state.sessionWorkspaceId, state.selectedFilter) {
        mutableStateOf(loadingPracticePreview(0L))
    }
    LaunchedEffect(lifecycle, viewModel, state.sessionWorkspaceId, state.selectedFilter, retry) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            val generation = analytics.reviewTimingGeneration()
            try {
                viewModel.prewarmReviewMode(mode)
                viewModel.observePracticePreview().collectLatest { cursor ->
                    preview = loadingPracticePreview(preview.generation + 1L)
                    if (cursor == null) return@collectLatest
                    while (true) {
                        val page = cursor.loadNextPage(reviewPreviewPageSize) ?: return@collectLatest
                        val previous = preview
                        preview = withContext(Dispatchers.Default) { previous.append(page, texts) }
                        if (!page.hasMoreCards) break
                        snapshotFlow { preview.isLoading }.first { it }
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                Log.e("ReviewQueue", "Could not load the Practice queue", error)
                preview = preview.copy(isLoading = false, error = texts.reviewQueueCouldNotBeLoaded)
                if (generation != null) {
                    analytics.trackReviewTiming(
                        AnalyticsEvent.ReviewActionFailed(
                            AnalyticsReviewAction.OpenQueue(mode),
                            AnalyticsReviewActionFailureReason.STORAGE_ERROR
                        ),
                        generation
                    )
                }
            }
        }
    }
    val page = preview
    ReviewPreviewRoute(
        uiState = state.copy(
            selectedFilterTitle = title,
            previewGeneration = page.generation,
            previewItems = page.items,
            isPreviewLoading = page.isLoading,
            hasMorePreviewCards = page.hasMoreCards,
            previewErrorMessage = page.error
        ),
        onLoadNextPreviewPageIfNeeded = { id ->
            if (page === preview && page.hasMoreCards && page.items.lastOrNull()?.itemId == id && page.error.isEmpty()) {
                preview = page.copy(isLoading = true)
            }
        },
        onRetryPreview = { retry++ },
        onOpenCard = onOpenCard,
        onBack = onBack
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReviewPreviewRoute(
    uiState: ReviewUiState,
    onLoadNextPreviewPageIfNeeded: (String) -> Unit,
    onRetryPreview: () -> Unit,
    onOpenCard: (String) -> Unit,
    onBack: () -> Unit
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(uiState.selectedFilterTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                },
                navigationIcon = {
                    IconButton(onClick = onBack, modifier = Modifier.testTag(reviewPreviewBackButtonTag)) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                            contentDescription = stringResource(id = R.string.review_preview_back_content_description)
                        )
                    }
                }
            )
        }
    ) { innerPadding ->
        LazyColumn(
            contentPadding = PaddingValues(
                start = 16.dp,
                top = innerPadding.calculateTopPadding() + 16.dp,
                end = 16.dp,
                bottom = innerPadding.calculateBottomPadding() + 16.dp
            ),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.fillMaxSize()
        ) {
            if (uiState.isPreviewLoading && uiState.previewItems.isEmpty()) {
                item {
                    LoadingReviewState()
                }
            } else if (uiState.previewItems.isEmpty() && uiState.previewErrorMessage.isNotEmpty()) {
                item {
                    Box(modifier = Modifier.testTag(reviewPreviewErrorTag)) {
                        PreviewErrorCard(
                            message = uiState.previewErrorMessage,
                            onRetry = onRetryPreview
                        )
                    }
                }
            } else if (uiState.previewItems.isEmpty()) {
                item {
                    StaticEmptyReviewState(
                        title = stringResource(id = R.string.review_preview_empty_title),
                        body = stringResource(id = R.string.review_preview_empty_body)
                    )
                }
            } else {
                itemsIndexed(
                    items = uiState.previewItems,
                    key = { _, item ->
                        item.itemId
                    }
                ) { index, item ->
                    when (item) {
                        is ReviewPreviewListItem.SectionHeader -> {
                            PreviewSectionSeparator(title = item.title)
                        }

                        is ReviewPreviewListItem.CardEntry -> {
                            PreviewCardRow(
                                item = item,
                                onOpenCard = onOpenCard
                            )

                            if (index == uiState.previewItems.lastIndex && uiState.hasMorePreviewCards &&
                                uiState.previewErrorMessage.isEmpty()
                            ) {
                                LaunchedEffect(item.itemId, uiState.previewItems.size, uiState.previewGeneration) {
                                    onLoadNextPreviewPageIfNeeded(item.presentation.card.cardId)
                                }
                            }
                        }
                    }
                }

                if (uiState.previewErrorMessage.isNotEmpty()) {
                    item {
                        PreviewErrorCard(
                            message = uiState.previewErrorMessage,
                            onRetry = onRetryPreview
                        )
                    }
                } else if (uiState.isPreviewLoading) {
                    item {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(16.dp)
                        ) {
                            CircularProgressIndicator()
                        }
                    }
                }
            }
        }
    }
}
