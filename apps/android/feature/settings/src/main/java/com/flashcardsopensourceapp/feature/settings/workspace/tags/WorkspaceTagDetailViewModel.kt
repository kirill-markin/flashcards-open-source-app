package com.flashcardsopensourceapp.feature.settings.workspace.tags

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.flashcardsopensourceapp.data.local.model.cards.CardFilter
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.isNewCard
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.repository.CardsRepository
import com.flashcardsopensourceapp.data.local.repository.ReviewRepository
import com.flashcardsopensourceapp.data.local.repository.WorkspaceRepository
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn

data class WorkspaceTagDetailUiState(
    val cards: List<CardSummary>,
    val newCards: Int,
    val dueCards: Int
)

class WorkspaceTagDetailViewModel(
    cardsRepository: CardsRepository,
    reviewRepository: ReviewRepository,
    workspaceRepository: WorkspaceRepository,
    workspaceId: String,
    tag: String
) : ViewModel() {
    private val tagKey = normalizeTagKey(tag)

    private val content = combine(
        workspaceRepository.observeWorkspace(),
        cardsRepository.observeCards(searchQuery = "", filter = CardFilter(tags = listOf(tag)))
    ) { workspace, cards ->
        val matchingCards = cards.filter { card ->
            workspace?.workspaceId == workspaceId && card.workspaceId == workspaceId
        }
        WorkspaceTagDetailUiState(
            cards = matchingCards,
            newCards = matchingCards.count(::isNewCard),
            dueCards = 0
        )
    }

    val uiState: StateFlow<WorkspaceTagDetailUiState?> = combine(
        content,
        reviewRepository.observeReviewFilterOptions()
    ) { detail, options ->
        val due = options.tagFilters.firstOrNull { normalizeTagKey(it.tag) == tagKey }
        detail.copy(dueCards = if (detail.cards.isEmpty()) 0 else due?.totalCount ?: 0)
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        initialValue = null
    )
}

fun createWorkspaceTagDetailViewModelFactory(
    cardsRepository: CardsRepository,
    reviewRepository: ReviewRepository,
    workspaceRepository: WorkspaceRepository,
    workspaceId: String,
    tag: String
): ViewModelProvider.Factory {
    return viewModelFactory {
        initializer {
            WorkspaceTagDetailViewModel(
                cardsRepository = cardsRepository,
                reviewRepository = reviewRepository,
                workspaceRepository = workspaceRepository,
                workspaceId = workspaceId,
                tag = tag
            )
        }
    }
}
