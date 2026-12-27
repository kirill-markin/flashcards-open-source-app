package com.flashcardsopensourceapp.feature.cards.catalog

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsCatalogSort
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.ui.TransientMessageController
import com.flashcardsopensourceapp.data.local.model.catalog.CatalogBrowseIndexCacheState
import com.flashcardsopensourceapp.data.local.model.catalog.CatalogBrowseIndexDeck
import com.flashcardsopensourceapp.data.local.repository.catalog.CatalogBrowseIndexRepository
import com.flashcardsopensourceapp.data.local.repository.catalog.CatalogDeckPageRepository
import com.flashcardsopensourceapp.feature.cards.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import java.util.Locale

private const val catalogViewModelLogTag: String = "CatalogViewModel"
private const val catalogPrefetchDeckCount: Int = 10
private const val catalogSearchDelayMillis: Long = 500L

sealed interface CatalogContentUiState {
    data object Loading : CatalogContentUiState
    data object LoadFailed : CatalogContentUiState

    data class Ready(
        val decks: List<CatalogBrowseIndexDeck>,
        val availableLanguageCodes: List<String>,
        val usesAudienceLanguages: Boolean,
        val locale: Locale,
        val isCatalogEmpty: Boolean
    ) : CatalogContentUiState
}

data class CatalogUiState(
    val searchQuery: String,
    val languageFilter: CatalogLanguageFilter,
    val sortOrder: CatalogSortOrder,
    val content: CatalogContentUiState
)

private enum class CatalogRefreshStatus {
    IDLE,
    RUNNING,
    FAILED
}

private sealed interface CatalogSearchableIndexState {
    data object Loading : CatalogSearchableIndexState
    data object Empty : CatalogSearchableIndexState

    data class Ready(
        val decks: List<CatalogSearchableDeck>,
        val availableLanguageCodes: List<String>,
        val audienceByLocale: Map<String, String>?,
        val usesAudienceLanguages: Boolean
    ) : CatalogSearchableIndexState
}

private data class CatalogQueryInputs(
    val searchQuery: String,
    val languageSelection: CatalogLanguageSelection?,
    val sortOrder: CatalogSortOrder,
    val locale: Locale
)

class CatalogViewModel(
    private val analytics: Analytics,
    private val catalogBrowseIndexRepository: CatalogBrowseIndexRepository,
    private val catalogDeckPageRepository: CatalogDeckPageRepository,
    private val messageController: TransientMessageController,
    private val strings: CatalogStringResolver
) : ViewModel() {
    private val searchQuery = MutableStateFlow(value = "")
    // Null until the person picks a language, so the default follows the app language and the index.
    private val languageSelection = MutableStateFlow<CatalogLanguageSelection?>(value = null)
    private val sortOrder = MutableStateFlow(value = CatalogSortOrder.RELEVANCE)
    private val locale = MutableStateFlow<Locale?>(value = null)
    private val refreshStatus = MutableStateFlow(value = CatalogRefreshStatus.IDLE)
    private var refreshJob: Job? = null
    private var prefetchJob: Job? = null
    private var searchJob: Job? = null
    private var filterJob: Job? = null

    private val searchableIndex = catalogBrowseIndexRepository.observeCacheState().map { cacheState ->
        when (cacheState) {
            CatalogBrowseIndexCacheState.Loading -> CatalogSearchableIndexState.Loading
            CatalogBrowseIndexCacheState.Empty -> CatalogSearchableIndexState.Empty
            is CatalogBrowseIndexCacheState.Ready -> {
                val decks = makeCatalogSearchableDecks(decks = cacheState.index.decks)
                CatalogSearchableIndexState.Ready(
                    decks = decks,
                    availableLanguageCodes = catalogAvailableLanguageCodes(decks = decks),
                    audienceByLocale = cacheState.index.audienceByLocale,
                    usesAudienceLanguages = cacheState.index.audienceByLocale != null ||
                        cacheState.index.decks.any { deck -> deck.audienceLanguageTags != null }
                )
            }
        }
    }

    private val queryInputs = combine(
        searchQuery,
        languageSelection,
        sortOrder,
        locale.filterNotNull()
    ) { query, selection, order, currentLocale ->
        CatalogQueryInputs(
            searchQuery = query,
            languageSelection = selection,
            sortOrder = order,
            locale = currentLocale
        )
    }

    val uiState: StateFlow<CatalogUiState> = combine(
        searchableIndex,
        queryInputs,
        refreshStatus
    ) { index, inputs, status ->
        val readyIndex = index as? CatalogSearchableIndexState.Ready
        val availableLanguageCodes = readyIndex?.availableLanguageCodes.orEmpty()
        val languageFilter = resolveLanguageFilter(index = readyIndex, inputs = inputs)
        CatalogUiState(
            searchQuery = inputs.searchQuery,
            languageFilter = languageFilter,
            sortOrder = inputs.sortOrder,
            content = when (index) {
                is CatalogSearchableIndexState.Ready -> CatalogContentUiState.Ready(
                    decks = queryCatalogDecks(
                        decks = index.decks,
                        searchQuery = inputs.searchQuery,
                        languageFilter = languageFilter,
                        sortOrder = inputs.sortOrder,
                        locale = inputs.locale
                    ),
                    availableLanguageCodes = availableLanguageCodes,
                    usesAudienceLanguages = index.usesAudienceLanguages,
                    locale = inputs.locale,
                    isCatalogEmpty = index.decks.isEmpty()
                )

                CatalogSearchableIndexState.Loading,
                CatalogSearchableIndexState.Empty -> if (status == CatalogRefreshStatus.FAILED) {
                    CatalogContentUiState.LoadFailed
                } else {
                    CatalogContentUiState.Loading
                }
            }
        )
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = CatalogUiState(
            searchQuery = "",
            languageFilter = CatalogLanguageFilter.AllLanguages,
            sortOrder = CatalogSortOrder.RELEVANCE,
            content = CatalogContentUiState.Loading
        )
    )

    fun updateLocale(locale: Locale) {
        this.locale.value = locale
    }

    fun updateSearchQuery(query: String) {
        if (searchQuery.value == query) return
        val generation = analytics.reviewTimingGeneration()
        searchQuery.value = query
        searchJob?.cancel()
        if (generation == null || query.isBlank()) return
        searchJob = viewModelScope.launch {
            delay(catalogSearchDelayMillis)
            analytics.trackReviewTiming(AnalyticsEvent.CatalogSearched(query, currentResultCount()), generation)
        }
    }

    private suspend fun currentResultCount(): Int {
        return uiState.mapNotNull { state ->
            val filter = languageSelection.value?.filter
            if (state.searchQuery != searchQuery.value || (filter != null && state.languageFilter != filter)) {
                return@mapNotNull null
            }
            (state.content as? CatalogContentUiState.Ready)?.decks?.size
        }.first()
    }

    fun selectLanguageFilter(selection: CatalogLanguageSelection) {
        val changed = selection.filter != (languageSelection.value?.filter ?: uiState.value.languageFilter)
        val generation = analytics.reviewTimingGeneration()
        languageSelection.value = selection
        if (!changed) return
        filterJob?.cancel()
        if (generation == null) return
        filterJob = viewModelScope.launch {
            analytics.trackReviewTiming(AnalyticsEvent.CatalogFiltered(currentResultCount()), generation)
        }
    }

    private fun resolveLanguageFilter(
        index: CatalogSearchableIndexState.Ready?,
        inputs: CatalogQueryInputs
    ): CatalogLanguageFilter {
        val selection = inputs.languageSelection ?: return defaultCatalogLanguageFilter(
            availableLanguageCodes = index?.availableLanguageCodes.orEmpty(),
            appLocale = inputs.locale,
            audienceByLocale = index?.audienceByLocale
        )
        val filter = selection.filter
        if (index == null || filter !is CatalogLanguageFilter.Language) {
            return filter
        }

        val selectedFromAudienceIndex = !selection.fromLegacyIndex
        if (index.usesAudienceLanguages == selectedFromAudienceIndex) {
            return filter
        }

        val languageCode = filter.languageCode
        val isSplitLegacyGroup = selection.fromLegacyIndex && index.usesAudienceLanguages &&
            (index.audienceByLocale.orEmpty().values.asSequence() + index.availableLanguageCodes.asSequence())
                .any { audience -> audience != languageCode && audience.substringBefore('-') == languageCode }
        if (languageCode in index.availableLanguageCodes && !isSplitLegacyGroup) {
            languageSelection.compareAndSet(
                expect = selection,
                update = selection.copy(fromLegacyIndex = !index.usesAudienceLanguages)
            )
            return filter
        }

        languageSelection.compareAndSet(
            expect = selection,
            update = CatalogLanguageSelection(filter = CatalogLanguageFilter.AllLanguages, fromLegacyIndex = false)
        )
        return CatalogLanguageFilter.AllLanguages
    }

    fun selectSortOrder(sortOrder: CatalogSortOrder) {
        if (this.sortOrder.value == sortOrder) return
        val generation = analytics.reviewTimingGeneration()
        this.sortOrder.value = sortOrder
        if (generation == null) return
        val sort = when (sortOrder) {
            CatalogSortOrder.RELEVANCE -> AnalyticsCatalogSort.RELEVANCE
            CatalogSortOrder.TITLE -> AnalyticsCatalogSort.TITLE
            CatalogSortOrder.NEWEST -> AnalyticsCatalogSort.NEWEST
        }
        viewModelScope.launch {
            analytics.trackReviewTiming(AnalyticsEvent.CatalogSorted(sort, currentResultCount()), generation)
        }
    }

    fun prefetchDeckPages(shownDecks: List<CatalogBrowseIndexDeck>) {
        prefetchJob?.cancel()
        prefetchJob = viewModelScope.launch {
            delay(catalogSearchDelayMillis)
            catalogDeckPageRepository.prefetchDeckPages(decks = shownDecks.take(catalogPrefetchDeckCount))
        }
    }

    fun revalidate() {
        if (refreshJob?.isActive == true) {
            return
        }
        refreshJob = viewModelScope.launch {
            refreshStatus.value = CatalogRefreshStatus.RUNNING
            try {
                catalogBrowseIndexRepository.revalidateIfStale()
                refreshStatus.value = CatalogRefreshStatus.IDLE
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                Log.w(catalogViewModelLogTag, "event=catalog_browse_index_revalidate_failed", error)
                refreshStatus.value = CatalogRefreshStatus.FAILED
                if (catalogBrowseIndexRepository.observeCacheState().value is CatalogBrowseIndexCacheState.Ready) {
                    messageController.showMessage(message = strings.get(R.string.catalog_refresh_failed))
                }
            }
        }
    }
}
