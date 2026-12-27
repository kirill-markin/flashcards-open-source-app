package com.flashcardsopensourceapp.feature.cards.list

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.ui.TransientMessageController
import com.flashcardsopensourceapp.core.ui.VisibleAppScreen
import com.flashcardsopensourceapp.core.ui.VisibleAppScreenRepository
import com.flashcardsopensourceapp.data.local.model.cards.CardFilter
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.repository.CardsRepository
import com.flashcardsopensourceapp.data.local.repository.WorkspaceRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncCompletion
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEvent
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncOutcome
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.feature.cards.CardsTextProvider
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

private const val cardsSearchDelayMillis = 500L

private data class CardsQueryResult(
    val query: String,
    val filter: CardFilter,
    val cards: List<CardSummary>
)

@OptIn(ExperimentalCoroutinesApi::class)
class CardsViewModel(
    private val analytics: Analytics,
    private val cardsRepository: CardsRepository,
    private val autoSyncEventRepository: AutoSyncEventRepository,
    private val messageController: TransientMessageController,
    visibleAppScreenRepository: VisibleAppScreenRepository,
    workspaceRepository: WorkspaceRepository,
    private val textProvider: CardsTextProvider
) : ViewModel() {
    private var searchJob: Job? = null
    private val searchQuery = MutableStateFlow(value = "")
    private val activeFilter = MutableStateFlow(
        value = CardFilter(
            tags = emptyList()
        )
    )

    private val cardsFlow = combine(
        searchQuery,
        activeFilter
    ) { query, filter ->
        query to filter
    }.flatMapLatest { (query, filter) ->
        cardsRepository.observeCards(
            searchQuery = query,
            filter = filter
        ).map { cards -> CardsQueryResult(query, filter, cards) }
    }
    private val visibleAppScreenState = visibleAppScreenRepository.observeVisibleAppScreen().stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = VisibleAppScreen.OTHER
    )
    private var pendingAutoSyncRequestId: String? = null
    private var cardsSignatureAtAutoSyncStart: CardsVisibleSignature? = null
    private var lastVisibleAutoSyncChangeSignature: CardsVisibleSignature? = null

    val uiState: StateFlow<CardsUiState> = combine(
        cardsFlow,
        workspaceRepository.observeWorkspaceTagsSummary(),
        searchQuery,
        activeFilter
    ) { result, tagsSummary, query, filter ->
        CardsUiState(
            isLoading = false,
            hasMatchingResults = result.query == query && result.filter == filter,
            searchQuery = query,
            activeFilter = filter,
            availableTagSuggestions = tagsSummary.tags,
            cards = result.cards
        )
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = CardsUiState(
            isLoading = true,
            hasMatchingResults = false,
            searchQuery = "",
            activeFilter = CardFilter(tags = emptyList()),
            availableTagSuggestions = emptyList(),
            cards = emptyList()
        )
    )

    init {
        observeAutoSyncDrivenCardsChanges()
    }

    fun updateSearchQuery(query: String) {
        if (searchQuery.value == query) return
        val generation = analytics.reviewTimingGeneration()
        searchQuery.value = query
        searchJob?.cancel()
        val trimmed = query.trim()
        if (generation == null || trimmed.isEmpty()) return
        searchJob = viewModelScope.launch {
            delay(cardsSearchDelayMillis)
            val result = uiState.first { state ->
                state.hasMatchingResults && state.searchQuery == query && state.activeFilter == activeFilter.value
            }
            analytics.trackReviewTiming(
                event = AnalyticsEvent.LibrarySearched(
                    queryLength = trimmed.codePointCount(0, trimmed.length),
                    resultCount = result.cards.size
                ),
                generation = generation
            )
        }
    }

    fun applyFilter(filter: CardFilter) {
        if (activeFilter.value == filter) return
        activeFilter.value = filter
        analytics.track(AnalyticsEvent.LibraryFiltered)
    }

    fun clearFilter() {
        applyFilter(CardFilter(tags = emptyList()))
    }

    private fun observeAutoSyncDrivenCardsChanges() {
        viewModelScope.launch {
            autoSyncEventRepository.observeAutoSyncEvents().collect { event ->
                when (event) {
                    is AutoSyncEvent.Requested -> {
                        handleAutoSyncRequested(request = event.request)
                    }

                    is AutoSyncEvent.Completed -> {
                        handleAutoSyncCompleted(completion = event.completion)
                    }
                }
            }
        }
    }

    private fun handleAutoSyncRequested(request: AutoSyncRequest) {
        if (request.allowsVisibleChangeMessage.not()) {
            return
        }
        if (visibleAppScreenState.value != VisibleAppScreen.CARDS) {
            return
        }

        pendingAutoSyncRequestId = request.requestId
        cardsSignatureAtAutoSyncStart = buildCardsVisibleSignature(uiState = uiState.value)
    }

    private fun handleAutoSyncCompleted(completion: AutoSyncCompletion) {
        if (completion.request.requestId != pendingAutoSyncRequestId) {
            return
        }

        pendingAutoSyncRequestId = null
        val cardsSignatureBeforeSync = cardsSignatureAtAutoSyncStart
        cardsSignatureAtAutoSyncStart = null

        if (completion.outcome !is AutoSyncOutcome.Succeeded) {
            return
        }
        if (completion.request.allowsVisibleChangeMessage.not()) {
            return
        }
        if (visibleAppScreenState.value != VisibleAppScreen.CARDS) {
            return
        }

        val currentCardsSignature = buildCardsVisibleSignature(uiState = uiState.value)
        if (cardsSignatureBeforeSync == null || cardsSignatureBeforeSync == currentCardsSignature) {
            return
        }
        if (currentCardsSignature == lastVisibleAutoSyncChangeSignature) {
            return
        }

        lastVisibleAutoSyncChangeSignature = currentCardsSignature
        messageController.showMessage(message = textProvider.cardsUpdatedOnAnotherDeviceMessage)
    }
}

private data class VisibleCardSignature(
    val cardId: String,
    val frontText: String,
    val tags: List<String>,
    val dueAtMillis: Long?
)

private data class CardsVisibleSignature(
    val searchQuery: String,
    val activeFilter: CardFilter,
    val cards: List<VisibleCardSignature>
)

private fun buildCardsVisibleSignature(uiState: CardsUiState): CardsVisibleSignature {
    return CardsVisibleSignature(
        searchQuery = uiState.searchQuery,
        activeFilter = uiState.activeFilter,
        cards = uiState.cards.map { card ->
            VisibleCardSignature(
                cardId = card.cardId,
                frontText = card.frontText,
                tags = card.tags,
                dueAtMillis = card.dueAtMillis
            )
        }
    )
}
