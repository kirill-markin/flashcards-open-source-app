package com.flashcardsopensourceapp.data.local.repository.review

import android.net.Uri
import android.util.Log
import androidx.room.withTransaction
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.FirstReviewOnboardingSource
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardWithRelations
import com.flashcardsopensourceapp.data.local.database.entities.MediaBlobCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.database.review.ReviewBucket
import com.flashcardsopensourceapp.data.local.database.review.ReviewDueBadgeCountRow
import com.flashcardsopensourceapp.data.local.database.review.loadTimelineRevision
import com.flashcardsopensourceapp.data.local.database.review.startTimelineTracking
import com.flashcardsopensourceapp.data.local.database.review.stopTimelineTracking
import com.flashcardsopensourceapp.data.local.database.review.timelineContentTables
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.DeckSummary
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.media.buildMediaBlobCacheRelativePath
import com.flashcardsopensourceapp.data.local.model.media.normalizeMediaSha256
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.PracticeAdvance
import com.flashcardsopensourceapp.data.local.model.review.PracticeSession
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingPreferences
import com.flashcardsopensourceapp.data.local.model.review.ReviewCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.review.ReviewSchedule
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilterOptions
import com.flashcardsopensourceapp.data.local.model.review.WorkspaceReviewDueCount
import com.flashcardsopensourceapp.data.local.model.review.WorkspaceReviewDueForecast
import com.flashcardsopensourceapp.data.local.model.review.ReviewQueueHead
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryInputs
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryResult
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.review.ReviewTimelinePage
import com.flashcardsopensourceapp.data.local.model.scheduling.WorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.model.review.buildBoundedReviewSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.review.buildReviewDeckFilterOptions
import com.flashcardsopensourceapp.data.local.model.scheduling.computeReviewSchedule
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.scheduling.makeDefaultWorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.model.review.resolveReviewFilterFromTagNames
import com.flashcardsopensourceapp.data.local.model.review.toReviewCard
import com.flashcardsopensourceapp.data.local.repository.CardUnavailableException
import com.flashcardsopensourceapp.data.local.repository.ReviewRepository
import com.flashcardsopensourceapp.data.local.repository.ReviewTimelinePins
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptCounters
import com.flashcardsopensourceapp.data.local.review.prompts.countReviewPromptDays
import com.flashcardsopensourceapp.data.local.review.prompts.reviewPromptDayOf
import com.flashcardsopensourceapp.data.local.review.prompts.reviewPromptDayStartMillis
import com.flashcardsopensourceapp.data.local.review.prompts.reviewPromptTimeBucketMillis
import com.flashcardsopensourceapp.data.local.repository.cards.toCardSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runLocalOutboxMutationTransaction
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.loadCurrentWorkspaceOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.observeCurrentWorkspace
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.repository.workspace.toWorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.time.ZoneId
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference

@OptIn(ExperimentalCoroutinesApi::class)
private fun observeLocalReviewActionScope(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    workspaceIds: Flow<String?>
): Flow<Result<ReviewActionScope?>> {
    val accountChanges = preferencesStore.observeCloudSettings().flatMapLatest { settings ->
        if (settings.cloudState == CloudAccountState.GUEST) {
            preferencesStore.observePendingGuestUpgrade().map { Result.success(Unit) }
                .catch { error -> emit(Result.failure(error)) }
        } else flowOf(Result.success(Unit))
    }
    return combine(
        workspaceIds.distinctUntilChanged(),
        database.invalidationTracker.createFlow("app_local_settings"),
        accountChanges,
        preferencesStore.observeServerConfiguration(),
        preferencesStore.observeCloudCredentialRecoveryState()
    ) { workspaceId, _, account, _, _ ->
        if (workspaceId == null) return@combine Result.success<ReviewActionScope?>(null)
        try {
            account.getOrThrow()
            database.withTransaction {
                val persisted = database.appLocalSettingsDao().loadSettings()
                val settings = preferencesStore.currentCloudSettings()
                if (persisted == null || !persisted.matchesReviewIdentity(settings) ||
                    (settings.activeWorkspaceId != null && settings.activeWorkspaceId != workspaceId)
                ) return@withTransaction Result.success<ReviewActionScope?>(null)
                // Wait for Room and preferences to agree without reporting a workspace exit.
                if (persisted.updatedAtMillis != settings.updatedAtMillis ||
                    persisted.linkedEmail != settings.linkedEmail
                ) return@withTransaction null
                Result.success(preferencesStore.resolveReviewActionScope(database, workspaceId))
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Log.e("LocalReviewRepository", "Could not verify the review workspace", error)
            Result.failure(error)
        }
    }.filterNotNull().distinctUntilChanged().flowOn(Dispatchers.IO)
}

internal fun observeLocalReviewScope(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore
): Flow<ReviewScope?> {
    val workspaceIds = observeCurrentWorkspace(database, preferencesStore).map { it?.workspaceId }
    return observeLocalReviewActionScope(database, preferencesStore, workspaceIds)
        .map { result -> result.getOrNull()?.let { ReviewScope(it.owner.key, it.workspaceId) } }
        .distinctUntilChanged()
}

@OptIn(ExperimentalCoroutinesApi::class)
class LocalReviewRepository(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val reviewPreferencesStore: ReviewPreferencesStore,
    private val syncLocalStore: SyncLocalStore,
    private val localProgressCacheStore: LocalProgressCacheStore,
    private val timeProvider: TimeProvider,
    private val mediaAssetFileCacheRootDirectory: File,
    private val mediaAssetDownloadUrlLoader: ReviewMediaAssetDownloadUrlLoader,
    private val mediaAssetDownloader: ReviewMediaAssetDownloader,
    private val analytics: Analytics,
    private val onFirstReviewOnboardingPersistenceFailed: (Exception) -> Unit,
    private val onFirstReviewOnboardingSaved: () -> Unit
) : ReviewRepository {
    private val mediaAssetDownloadLocksMutex = Mutex()
    private val mediaAssetDownloadLocks: MutableMap<String, Mutex> = mutableMapOf()

    override fun observeReviewSession(
        selectedFilter: ReviewFilter,
        queryInputs: Flow<ReviewSessionQueryInputs>
    ): Flow<ReviewSessionSnapshot> {
        return observeReviewSessionWithInputs(
            selectedFilter = selectedFilter,
            queryInputs = queryInputs
        ).map { result -> result.snapshot }
    }

    override fun observeReviewSessionWithInputs(
        selectedFilter: ReviewFilter,
        queryInputs: Flow<ReviewSessionQueryInputs>
    ): Flow<ReviewSessionQueryResult> {
        return combine(
            observeReviewScope(),
            database.deckDao().observeDecks()
        ) { scope, decks ->
            scope to decks
        }.flatMapLatest { (scope, decks) ->
            if (scope == null) {
                return@flatMapLatest flowOf(
                    ReviewSessionQueryResult(
                        workspaceId = null,
                        queryInputs = null,
                        snapshot = makeEmptyReviewSessionSnapshot(
                            nowMillis = System.currentTimeMillis()
                        ),
                        countedCardVersions = emptySet(),
                        timelineCount = 0,
                        workspaceHasCards = false,
                        recoveryDueCount = 0,
                        nextRefreshAtMillis = null
                    )
                )
            }

            val workspaceId: String = scope.workspaceId
            val decksForResolution: List<DeckSummary> = decks.filter { deck ->
                deck.workspaceId == workspaceId && deck.deletedAtMillis == null
            }.map { deck ->
                toReviewDeckSummary(
                    deck = deck,
                    dueCards = 0
                )
            }

            // One default per workspace, so a missing settings row does not make every base new.
            val defaultSettings: WorkspaceSchedulerSettings = makeDefaultWorkspaceSchedulerSettings(
                workspaceId = workspaceId,
                updatedAtMillis = System.currentTimeMillis()
            )
            combine(
                observeReviewTagNamesOffRatingPath(database = database, workspaceId = workspaceId),
                database.workspaceSchedulerSettingsDao().observeWorkspaceSchedulerSettings(
                    workspaceId = workspaceId
                )
            ) { storedTagNames, settingsEntity ->
                val resolvedFilter: ReviewFilter = resolveReviewFilterFromTagNames(
                    selectedFilter = selectedFilter,
                    decks = decksForResolution,
                    tagNames = storedTagNames
                )
                val settings: WorkspaceSchedulerSettings = settingsEntity?.let(::toWorkspaceSchedulerSettings)
                    ?: defaultSettings

                ReviewSessionQueryBase(
                    scope = scope,
                    resolvedFilter = resolvedFilter,
                    predicate = makeReviewQueuePredicate(
                        selectedFilter = resolvedFilter,
                        decks = decksForResolution,
                        storedTagNames = storedTagNames
                    ),
                    decksForResolution = decksForResolution,
                    storedTagNames = storedTagNames,
                    settings = settings
                )
            }.distinctUntilChanged().flatMapLatest { queryBase ->
                queryInputs.distinctUntilChanged().flatMapLatest { inputs ->
                    observeBoundedReviewSession(
                        queryBase = queryBase,
                        inputs = inputs
                    )
                }
            }
        }
    }

    private fun observeBoundedReviewSession(
        queryBase: ReviewSessionQueryBase,
        inputs: ReviewSessionQueryInputs
    ): Flow<ReviewSessionQueryResult> {
        val pendingReviewedCards: Set<PendingReviewedCard> = inputs.pendingReviewedCards
        val nowMillis: Long = inputs.nowMillis
        val queueLoadLimit: Int = reviewSessionCanonicalQueueSize +
            pendingReviewedCards.size +
            reviewSessionQueueLookaheadSize

        val trackedCardIds: List<String> = (
            listOfNotNull(inputs.presentedCardId, inputs.preparedNextCardId) +
                pendingReviewedCards.map(PendingReviewedCard::cardId)
            ).distinct()

        return database.observeReviewChanges(queryBase.scope, "cards", "card_tags", "tags").map {
            // The counts and card versions must agree even if a rating commits between reads.
            val rows: BoundedReviewRows = database.withTransaction {
                val workspace = database.readReview(queryBase.scope, nowMillis)
                val filtered = workspace.filtered(queryBase.predicate)
                val dueCount = filtered.dueCount()
                val workspaceDueCount = if (dueCount.dueCount == 0 &&
                    queryBase.predicate.tagPredicate != ReviewTagPredicate.None
                ) {
                    workspace.dueCount()
                } else {
                    null
                }
                val totalCount = observeReviewTotalCount(
                    database = database,
                    workspaceId = queryBase.scope.workspaceId,
                    predicate = queryBase.predicate
                ).first()
                val workspaceHasCards = totalCount > 0 || (workspaceDueCount?.dueCount ?: 0) > 0 ||
                    database.reviewCountDao().observeLiveCardCount(workspaceId = queryBase.scope.workspaceId).first() > 0
                BoundedReviewRows(
                    queueCards = filtered.activeCards(queueLoadLimit),
                    dueCount = dueCount,
                    workspaceDueCount = workspaceDueCount,
                    workspaceHasCards = workspaceHasCards,
                    totalCount = totalCount,
                    timelineCount = totalCount - filtered.holds.size,
                    trackedCards = observeTrackedReviewCards(
                        database = database,
                        workspaceId = queryBase.scope.workspaceId,
                        cardIds = trackedCardIds.filterNot(filtered.holds::containsKey)
                    ).first()
                )
            }
            val queueCards: List<CardSummary> = rows.queueCards.map(::toCardSummary)
            val trackedCards: List<CardSummary> = rows.trackedCards.map(::toCardSummary)
            val countedCardVersions: Set<PendingReviewedCard> = rows.queueCards.asSequence()
                .plus(rows.trackedCards.asSequence().filter { card ->
                    isCardCountedInReviewScope(
                        card = card,
                        predicate = queryBase.predicate,
                        nowMillis = nowMillis
                    )
                })
                .map { row -> PendingReviewedCard(cardId = row.card.cardId, updatedAtMillis = row.card.updatedAtMillis) }
                .toSet()

            val canonicalCandidates: List<CardSummary> = queueCards.filter { card ->
                matchesPendingReviewedCard(
                    pendingReviewedCards = pendingReviewedCards,
                    card = card
                ).not()
            }
            val canonicalCards: List<CardSummary> = canonicalCandidates.take(reviewSessionCanonicalQueueSize)
            val pendingMatchingCount: Int = pendingReviewedCards.count(countedCardVersions::contains)

            val presentedCardStillInReview: CardSummary? = resolvePinnedCardStillInReview(
                canonicalCards = canonicalCards,
                loadedPinnedCard = trackedCards.firstOrNull { card -> card.cardId == inputs.presentedCardId },
                pinnedCardId = inputs.presentedCardId,
                pendingReviewedCards = pendingReviewedCards,
                selectedFilter = queryBase.resolvedFilter,
                decks = queryBase.decksForResolution,
                nowMillis = nowMillis
            )
            val preparedNextCardStillInReview: CardSummary? = resolvePinnedCardStillInReview(
                canonicalCards = canonicalCards,
                loadedPinnedCard = trackedCards.firstOrNull { card -> card.cardId == inputs.preparedNextCardId },
                pinnedCardId = inputs.preparedNextCardId,
                pendingReviewedCards = pendingReviewedCards,
                selectedFilter = queryBase.resolvedFilter,
                decks = queryBase.decksForResolution,
                nowMillis = nowMillis
            )
            val presentedCard: CardSummary? = resolvePresentedCardSummary(
                canonicalCards = canonicalCards,
                presentedCardStillInReview = presentedCardStillInReview,
                presentedCardId = inputs.presentedCardId,
                preparedNextCardStillInReview = preparedNextCardStillInReview
            )

            val snapshot: ReviewSessionSnapshot = buildBoundedReviewSessionSnapshot(
                selectedFilter = queryBase.resolvedFilter,
                decks = queryBase.decksForResolution,
                canonicalCards = canonicalCards,
                presentedCard = presentedCard,
                preparedNextCard = resolvePreparedNextCardSummary(
                    canonicalCards = canonicalCards,
                    presentedCard = presentedCard,
                    preparedNextCardStillInReview = preparedNextCardStillInReview
                ),
                dueCount = rows.dueCount.dueCount,
                remainingCount = rows.dueCount.dueCount - pendingMatchingCount,
                totalCount = rows.totalCount,
                hasMoreCards = canonicalCandidates.size > reviewSessionCanonicalQueueSize ||
                    queueCards.size == queueLoadLimit,
                reviewTagNames = queryBase.storedTagNames,
                nextDueAtMillis = rows.dueCount.nextDueAtMillis,
                settings = queryBase.settings,
                reviewedAtMillis = nowMillis
            )
            ReviewSessionQueryResult(
                workspaceId = queryBase.scope.workspaceId,
                queryInputs = inputs,
                snapshot = snapshot,
                countedCardVersions = countedCardVersions,
                timelineCount = rows.timelineCount,
                workspaceHasCards = rows.workspaceHasCards,
                recoveryDueCount = rows.workspaceDueCount?.dueCount ?: 0,
                nextRefreshAtMillis = listOfNotNull(
                    rows.dueCount.nextDueAtMillis,
                    rows.workspaceDueCount?.nextDueAtMillis
                ).minOrNull()
            )
        }
    }

    override fun observeReviewFilterOptions(): Flow<ReviewFilterOptions> {
        return observeReviewScope().flatMapLatest { scope ->
            if (scope == null) {
                return@flatMapLatest flowOf(ReviewFilterOptions(emptyList(), emptyList()))
            }
            database.observeReviewChanges(scope, "cards", "card_tags", "tags", "decks")
                .observeAtReviewDueClock(
                    read = { now ->
                        database.withTransaction {
                            val workspace = database.readReview(scope, now)
                            val count = workspace.dueCount()
                            val rows = database.reviewCountDao().observeReviewTagDueCards(scope.workspaceId, now)
                                .first().filterNot { it.cardId in workspace.holds }
                            val decks = database.deckDao().loadDecks(scope.workspaceId).filter { it.deletedAtMillis == null }
                            val storedTags = database.tagDao().loadReviewTagNames(scope.workspaceId)
                            ReviewFilterOptions(
                                deckFilters = buildReviewDeckFilterOptions(reviewDeckSummaries(decks, rows, count.dueCount)),
                                tagFilters = buildReviewTagFilterOptionsFromRows(rows, storedTags)
                            ) to count.nextDueAtMillis
                        }
                    },
                    nextDueAtMillis = { it.second }
                ).map { it.first }
        }
    }

    override fun observeWorkspaceReviewDueCount(): Flow<WorkspaceReviewDueCount?> {
        return observeReviewScope().flatMapLatest { scope ->
            if (scope == null) flowOf(null) else observeWorkspaceDueCount(database, scope)
        }.distinctUntilChanged()
    }

    override fun observeReviewQueueHead(): Flow<ReviewQueueHead?> {
        return observeReviewScope().flatMapLatest { scope ->
            if (scope == null) {
                flowOf(null)
            } else {
                observeWidgetReviewQueueHead(
                    database = database,
                    scope = scope,
                    savedPredicates = observeSavedReviewQueuePredicate(workspaceId = scope.workspaceId)
                )
            }
        }.distinctUntilChanged()
    }

    override fun observeReviewActionScope(workspaceIds: Flow<String?>): Flow<Result<ReviewActionScope?>> =
        observeLocalReviewActionScope(database, preferencesStore, workspaceIds)

    override fun observeReviewOwner(): Flow<ReviewOwner> =
        observeReviewActionScope(observeReviewWorkspaceId()).mapNotNull { it.getOrNull()?.owner }

    override fun isCurrentReviewScope(scope: ReviewActionScope): Boolean = scope.isCurrent(preferencesStore)

    private fun observeReviewScope(): Flow<ReviewScope?> = observeLocalReviewScope(database, preferencesStore)

    override fun observeReviewTiming(): Flow<ReviewTimingPreferences> =
        preferencesStore.observeAccountPreferences().map { it.reviewTiming }.distinctUntilChanged()

    override fun currentReviewTiming(): ReviewTimingPreferences = preferencesStore.preferencesWithSubmittedTiming().reviewTiming

    override fun observePracticeSession(
        scope: ReviewActionScope,
        selectedFilter: Flow<ReviewFilter>
    ): Flow<PracticeSession> = flow {
        var session: PracticeSession? = null
        combine(
            database.invalidationTracker.createFlow("cards", "card_tags", "tags", "decks"),
            selectedFilter.distinctUntilChanged()
        ) { _, filter -> filter }.collect { filter ->
            if (!isCurrentReviewScope(scope)) return@collect
            val predicate = database.withTransaction {
                if (filter is ReviewFilter.Deck) {
                    // The Review observer resolves a deleted deck into a new scope with its own timers.
                    val deck = database.deckDao().loadDeck(filter.deckId) ?: return@withTransaction null
                    if (deck.workspaceId != scope.workspaceId || deck.deletedAtMillis != null) return@withTransaction null
                    makeReviewQueuePredicate(
                        toReviewDeckSummary(deck, 0).filterDefinition,
                        database.reviewQueueDao().loadTimelineTagNames(scope.workspaceId)
                    )
                } else database.reviewTimelinePredicate(scope.workspaceId, filter)
            } ?: return@collect
            if (!isCurrentReviewScope(scope)) return@collect
            val previous = session
            val window = previous?.window()
            val active = if (previous == null || (window != null && window.current == null && !window.isLoading)) {
                PracticeSession(database.reviewQueueDao(), scope.workspaceId, filter, predicate, timeProvider)
            } else {
                previous.invalidateCards(predicate)
                previous
            }
            session = active
            emit(active)
        }
    }.flowOn(Dispatchers.IO)

    override fun observeWorkspaceReviewDueForecast(dayCount: Int): Flow<WorkspaceReviewDueForecast?> {
        return observeReviewWorkspaceId().flatMapLatest { workspaceId ->
            if (workspaceId == null) {
                flowOf(null)
            } else {
                observeUpcomingWorkspaceReviewDueDays(
                    database = database,
                    workspaceId = workspaceId,
                    dayCount = dayCount,
                    timeProvider = timeProvider
                ).map { days ->
                    WorkspaceReviewDueForecast(workspaceId = workspaceId, days = days)
                }
            }
        }.distinctUntilChanged()
    }

    private fun observeReviewWorkspaceId(): Flow<String?> {
        return observeCurrentWorkspace(
            database = database,
            preferencesStore = preferencesStore
        ).map { workspace -> workspace?.workspaceId }.distinctUntilChanged()
    }

    private fun observeSavedReviewQueuePredicate(workspaceId: String): Flow<ReviewQueuePredicate> {
        return combine(
            reviewPreferencesStore.observeSelectedReviewFilter(workspaceId = workspaceId),
            database.deckDao().observeDecks(),
            observeReviewTagNamesOffRatingPath(database = database, workspaceId = workspaceId)
        ) { selectedFilter, decks, storedTagNames ->
            val decksForResolution: List<DeckSummary> = decks.filter { deck ->
                deck.workspaceId == workspaceId && deck.deletedAtMillis == null
            }.map { deck ->
                toReviewDeckSummary(
                    deck = deck,
                    dueCards = 0
                )
            }
            makeReviewQueuePredicate(
                selectedFilter = resolveReviewFilterFromTagNames(
                    selectedFilter = selectedFilter,
                    decks = decksForResolution,
                    tagNames = storedTagNames
                ),
                decks = decksForResolution,
                storedTagNames = storedTagNames
            )
        }.distinctUntilChanged()
    }

    override fun observeReviewMediaAssets(): Flow<List<MediaAsset>> {
        return observeCurrentWorkspace(
            database = database,
            preferencesStore = preferencesStore
        ).flatMapLatest { workspace ->
            if (workspace == null) {
                return@flatMapLatest flowOf<List<MediaAsset>>(emptyList())
            }

            database.mediaAssetDao().observeMediaAssets(workspaceId = workspace.workspaceId).map { mediaAssets ->
                mediaAssets.map(::toMediaAsset)
            }
        }
    }

    override suspend fun loadReviewMediaAssetDownloadUrl(mediaAssetId: String): MediaAssetDownloadUrl {
        val reviewMediaAsset: ReviewMediaAssetLookup = loadActiveReviewMediaAsset(mediaAssetId = mediaAssetId)

        val downloadUrl: MediaAssetDownloadUrl = mediaAssetDownloadUrlLoader.loadMediaAssetDownloadUrl(
            workspaceId = reviewMediaAsset.workspaceId,
            mediaAssetId = reviewMediaAsset.mediaAsset.mediaAssetId
        )
        return validateReviewMediaAssetDownloadUrl(
            downloadUrl = downloadUrl,
            mediaAsset = reviewMediaAsset.mediaAsset,
            workspaceId = reviewMediaAsset.workspaceId
        )
    }

    override suspend fun loadReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile {
        val reviewMediaAsset: ReviewMediaAssetLookup = loadActiveReviewMediaAsset(mediaAssetId = mediaAssetId)
        val mediaAsset: MediaAssetEntity = reviewMediaAsset.mediaAsset
        val sha256: String = normalizeMediaSha256(rawSha256 = mediaAsset.sha256)
        val downloadLock: Mutex = mediaDownloadLock(sha256 = sha256)
        val cachedFile: File? = downloadLock.withLock {
            loadUsableCachedReviewMediaFile(
                mediaAsset = mediaAsset,
                sha256 = sha256,
                nowMillis = System.currentTimeMillis()
            )
        }
        val localFile: File = cachedFile ?: run {
            // Cloud operations may materialize media while holding the cloud lock.
            // Never request source credentials while holding the SHA lock.
            val downloadUrl: MediaAssetDownloadUrl = validateReviewMediaAssetDownloadUrl(
                downloadUrl = mediaAssetDownloadUrlLoader.loadMediaAssetDownloadUrl(
                    workspaceId = reviewMediaAsset.workspaceId,
                    mediaAssetId = mediaAsset.mediaAssetId
                ),
                mediaAsset = mediaAsset,
                workspaceId = reviewMediaAsset.workspaceId
            )
            downloadLock.withLock {
                loadUsableCachedReviewMediaFile(
                    mediaAsset = mediaAsset,
                    sha256 = sha256,
                    nowMillis = System.currentTimeMillis()
                ) ?: downloadReviewMediaFile(
                    mediaAsset = mediaAsset,
                    sha256 = sha256,
                    downloadUrl = downloadUrl
                )
            }
        }

        return ReviewMediaAssetFile(
            mediaAsset = toMediaAsset(mediaAsset = mediaAsset),
            uri = Uri.fromFile(localFile).toString()
        )
    }

    private suspend fun loadActiveReviewMediaAsset(mediaAssetId: String): ReviewMediaAssetLookup {
        val normalizedMediaAssetId = mediaAssetId.trim()
        require(normalizedMediaAssetId.isNotEmpty()) {
            "Managed media download requires a media asset id."
        }

        val workspace: WorkspaceEntity = requireNotNull(
            loadCurrentWorkspaceOrNull(
                database = database,
                preferencesStore = preferencesStore
            )
        ) {
            "Managed media download requires an active workspace."
        }
        val mediaAsset: MediaAssetEntity = requireNotNull(
            database.mediaAssetDao().loadMediaAsset(mediaAssetId = normalizedMediaAssetId)
        ) {
            "Cannot load managed media asset: $normalizedMediaAssetId"
        }
        require(mediaAsset.workspaceId == workspace.workspaceId) {
            "Cannot load media asset '${mediaAsset.mediaAssetId}' from workspace '${mediaAsset.workspaceId}' " +
                "while current workspace is '${workspace.workspaceId}'."
        }
        require(mediaAsset.deletedAtMillis == null) {
            "Cannot load deleted media asset: ${mediaAsset.mediaAssetId}"
        }

        return ReviewMediaAssetLookup(
            workspaceId = workspace.workspaceId,
            mediaAsset = mediaAsset
        )
    }

    private suspend fun mediaDownloadLock(sha256: String): Mutex {
        return mediaAssetDownloadLocksMutex.withLock {
            mediaAssetDownloadLocks.getOrPut(sha256) {
                Mutex()
            }
        }
    }

    private suspend fun loadUsableCachedReviewMediaFile(
        mediaAsset: MediaAssetEntity,
        sha256: String,
        nowMillis: Long
    ): File? {
        val mediaBlobCache: MediaBlobCacheEntity = database.mediaTransferDao()
            .loadMediaBlobCache(sha256 = sha256)
            ?: return null
        validateReviewMediaBlobCache(
            mediaBlobCache = mediaBlobCache,
            mediaAsset = mediaAsset,
            sha256 = sha256
        )

        val cachedFile: File = resolveMediaBlobCacheFile(localRelativePath = mediaBlobCache.localRelativePath)
        if (isUsableCachedReviewMediaFile(
                cachedFile = cachedFile,
                mediaBlobCache = mediaBlobCache
            )
        ) {
            database.mediaTransferDao().updateMediaBlobCacheLastAccessed(
                sha256 = sha256,
                lastAccessedAtMillis = nowMillis
            )
            return cachedFile
        }

        database.mediaTransferDao().deleteMediaBlobCache(sha256 = sha256)
        deleteInvalidReviewMediaFile(cachedFile = cachedFile)
        return null
    }

    private suspend fun downloadReviewMediaFile(
        mediaAsset: MediaAssetEntity,
        sha256: String,
        downloadUrl: MediaAssetDownloadUrl
    ): File {
        val localRelativePath: String = buildMediaBlobCacheRelativePath(sha256 = sha256)
        val targetFile: File = resolveMediaBlobCacheFile(localRelativePath = localRelativePath)
        val parentDirectory: File = requireNotNull(targetFile.parentFile) {
            "Managed media cache target file must have a parent directory: ${targetFile.absolutePath}"
        }
        if (parentDirectory.exists().not() && parentDirectory.mkdirs().not()) {
            throw IOException("Cannot create managed media cache directory: ${parentDirectory.absolutePath}")
        }
        val temporaryFile = File(
            parentDirectory,
            "${targetFile.name}.download"
        )

        try {
            val downloadedMediaAsset: DownloadedReviewMediaAsset = mediaAssetDownloader.downloadMediaAsset(
                url = downloadUrl.url,
                targetFile = temporaryFile,
                expectedSizeBytes = mediaAsset.sizeBytes,
                expectedSha256 = sha256
            )
            validateDownloadedReviewMediaAsset(
                downloadedMediaAsset = downloadedMediaAsset,
                mediaAsset = mediaAsset,
                sha256 = sha256
            )
            moveReviewMediaFileIntoCacheAtomically(
                temporaryFile = temporaryFile,
                targetFile = targetFile
            )
            val nowMillis = System.currentTimeMillis()
            database.mediaTransferDao().upsertMediaBlobCache(
                mediaBlobCache = MediaBlobCacheEntity(
                    sha256 = sha256,
                    mimeType = mediaAsset.mimeType,
                    sizeBytes = mediaAsset.sizeBytes,
                    localRelativePath = localRelativePath,
                    createdAtMillis = nowMillis,
                    lastAccessedAtMillis = nowMillis,
                    sourceMediaAssetId = mediaAsset.mediaAssetId
                )
            )
            return targetFile
        } catch (error: Throwable) {
            deleteTemporaryReviewMediaFile(temporaryFile = temporaryFile, cause = error)
            throw error
        }
    }

    private val observedTimeline = AtomicReference<ReviewTimeline?>()

    private suspend fun loadTimeline(
        scope: ReviewScope, filter: ReviewFilter, read: ReviewRead, revision: Long
    ): ReviewTimeline {
        val future = read.keys(listOf(ReviewBucket.FUTURE), after = null, limit = 1).firstOrNull()?.key?.dueAtMillis
        return ReviewTimeline(scope, filter, read, revision, future)
    }

    override fun observeReviewTimelineInvalidations(selectedFilter: ReviewFilter): Flow<Unit> =
        observeReviewScope().flatMapLatest { scope ->
            if (scope == null) return@flatMapLatest flowOf(Unit)
            database.invalidationTracker.createFlow(*timelineContentTables.toTypedArray(), "decks").flatMapLatest {
                // Resolve live tag names once per content change, never on a deadline or deferral write.
                val predicate = database.withTransaction {
                    database.reviewTimelinePredicate(scope.workspaceId, selectedFilter)
                }
                database.observeDeferralChanges(scope).observeAtReviewDueClock(
                    read = { now ->
                        database.withTransaction {
                            val read = database.readReview(scope, now).filtered(predicate)
                            loadTimeline(scope, selectedFilter, read, database.loadTimelineRevision())
                        }
                    },
                    nextDueAtMillis = ReviewTimeline::expiresAtMillis
                ).distinctUntilChanged { previous, current ->
                    previous.firstFutureAtMillis == current.firstFutureAtMillis &&
                        previous.read.holds.keys == current.read.holds.keys
                }.map { timeline -> observedTimeline.set(timeline) }
            }.onCompletion {
                observedTimeline.set(null)
                withContext(NonCancellable) { database.withTransaction { database.stopTimelineTracking() } }
            }.onStart {
                withContext(NonCancellable) { database.withTransaction { database.startTimelineTracking() } }
            }
        }

    override suspend fun loadReviewTimelinePage(
        selectedFilter: ReviewFilter,
        pendingReviewedCards: Set<PendingReviewedCard>,
        offset: Int,
        limit: Int,
        pins: ReviewTimelinePins?
    ): ReviewTimelinePage = database.withTransaction {
        require(offset >= 0) { "Review timeline offset must be non-negative." }
        require(limit > 0) { "Review timeline limit must be positive." }
        val workspace = loadCurrentWorkspaceOrNull(database, preferencesStore)
            ?: return@withTransaction ReviewTimelinePage(emptyList(), false)
        val actionScope = preferencesStore.resolveReviewActionScope(database, workspace.workspaceId)
        if (pins != null && !actionScope.sameOwnerAndWorkspace(pins.scope)) {
            return@withTransaction ReviewTimelinePage(emptyList(), false)
        }
        val scope = ReviewScope(actionScope.owner.key, workspace.workspaceId)
        val now = timeProvider.currentTimeMillis()
        val observed = observedTimeline.get()?.takeIf { it.scope == scope && it.filter == selectedFilter }
        val predicate = database.reviewTimelinePredicate(scope.workspaceId, selectedFilter)
        // A schedule reset can commit before Room delivers its card invalidation, without a deferral write.
        val current = database.readReview(scope, now).filtered(predicate)
        val timeline = if (observed == null) {
            ReviewTimeline(scope, selectedFilter, current, revision = null, firstFutureAtMillis = null)
        } else {
            val revision = database.loadTimelineRevision()
            observed.takeIf { it.canContinue(current, revision) }
                ?: loadTimeline(scope, selectedFilter, current, revision).also {
                    observedTimeline.compareAndSet(observed, it)
                }
        }
        val pinnedIds = listOfNotNull(pins?.presentedCardId, pins?.preparedNextCardId).distinct()
        timeline.page(current, pendingReviewedCards, pinnedIds, offset, limit)
    }

    override suspend fun loadReviewPromptCounters(nowMillis: Long, zoneId: ZoneId): ReviewPromptCounters {
        val reviewLogDao = database.reviewLogDao()
        val today = reviewPromptDayOf(epochMillis = nowMillis, zoneId = zoneId)
        return ReviewPromptCounters(
            totalReviews = reviewLogDao.countReviewLogs(),
            reviewsToday = reviewLogDao.countReviewLogsBetween(
                startMillis = reviewPromptDayStartMillis(day = today, zoneId = zoneId),
                endMillis = reviewPromptDayStartMillis(day = today.plusDays(1L), zoneId = zoneId)
            ),
            reviewDays = countReviewPromptDays(
                timeBuckets = reviewLogDao.loadDistinctReviewTimeBuckets(bucketMillis = reviewPromptTimeBucketMillis),
                zoneId = zoneId
            )
        )
    }

    override suspend fun loadActiveReviewCard(selectedFilter: ReviewFilter, cardId: String): ReviewCard? =
        database.withTransaction {
            val workspace = loadCurrentWorkspaceOrNull(database, preferencesStore) ?: return@withTransaction null
            database.loadEligibleReviewCard(
                ownerKey = preferencesStore.resolveReviewActionScope(database, workspace.workspaceId).owner.key,
                workspaceId = workspace.workspaceId,
                selectedFilter = selectedFilter,
                cardId = cardId,
                nowMillis = timeProvider.currentTimeMillis()
            )?.let { toReviewCard(it) }
        }

    override suspend fun deferReviewCard(
        scope: ReviewActionScope,
        selectedFilter: ReviewFilter,
        card: ReviewCard,
        tappedAtMillis: Long,
        delaySeconds: Int
    ) = withContext(Dispatchers.IO) {
        runLocalOutboxMutationTransaction(database, preferencesStore) {
            val eligible = requirePresentedReviewCard(scope, selectedFilter, card, tappedAtMillis)
            check(syncLocalStore.saveReviewDeferral(scope.deferral(eligible, tappedAtMillis, delaySeconds))) {
                "A pending deferral superseded this action for card ${card.cardId}."
            }
        }
    }

    override suspend fun recordPracticeAnswer(
        scope: ReviewActionScope,
        selectedFilter: ReviewFilter,
        advance: PracticeAdvance,
        rating: ReviewRating,
        zoneId: ZoneId
    ) = withContext(Dispatchers.IO) {
        val answer = scope.practiceAnswer(advance, rating, zoneId)
        runLocalOutboxMutationTransaction(database, preferencesStore) {
            scope.requireCurrent(database, preferencesStore)
            val active = database.loadSelectedActiveCard(scope.workspaceId, selectedFilter, answer.cardId)
                ?: throw CardUnavailableException(answer.cardId)
            if (toReviewCard(active) != advance.presentation.card) throw CardUnavailableException(answer.cardId)
            check(syncLocalStore.savePracticeAnswer(answer)) {
                "Practice attempt ${answer.attemptId} already exists."
            }
        }
    }

    private suspend fun requirePresentedReviewCard(
        scope: ReviewActionScope,
        selectedFilter: ReviewFilter,
        card: ReviewCard,
        tappedAtMillis: Long
    ): CardSummary {
        scope.requireCurrent(database, preferencesStore)
        return database.loadEligibleReviewCard(
            scope.owner.key, scope.workspaceId, selectedFilter, card.cardId, tappedAtMillis
        )?.takeIf { toReviewCard(it) == card } ?: throw CardUnavailableException(card.cardId)
    }

    override suspend fun recordReview(
        scope: ReviewActionScope,
        selectedFilter: ReviewFilter,
        card: ReviewCard,
        rating: ReviewRating,
        reviewedAtMillis: Long
    ) = saveReview(card.cardId, rating, reviewedAtMillis) {
        requirePresentedReviewCard(scope, selectedFilter, card, reviewedAtMillis)
    }

    override suspend fun recordReview(cardId: String, rating: ReviewRating, reviewedAtMillis: Long) =
        saveReview(cardId, rating, reviewedAtMillis) {
            val row = requireNotNull(database.cardDao().observeCardWithRelations(cardId).first()) {
                "Cannot load review card relations for card: $cardId"
            }
            toCardSummary(row)
        }

    private suspend fun saveReview(
        cardId: String,
        rating: ReviewRating,
        reviewedAtMillis: Long,
        loadCardSummary: suspend () -> CardSummary
    ) {
        preferencesStore.runWithLocalOutboxMutationAllowed {
            val onboardingOwner = preferencesStore.firstReviewOnboardingOwner()
            val committedReviewLog: ReviewLogEntity = database.withTransaction {
                val card: CardEntity = requireNotNull(database.cardDao().loadCard(cardId = cardId)) {
                    "Cannot review missing card: $cardId"
                }
                if (card.deletedAtMillis != null || card.status == CardStatus.SUSPENDED) {
                    throw CardUnavailableException(cardId = cardId)
                }
                val schedulerSettingsEntity: WorkspaceSchedulerSettingsEntity = requireNotNull(
                    database.workspaceSchedulerSettingsDao().loadWorkspaceSchedulerSettings(
                        workspaceId = card.workspaceId
                    )
                ) {
                    "Scheduler settings are required before reviewing card: $cardId"
                }
                val cardSummary = loadCardSummary()
                val schedule: ReviewSchedule = computeReviewSchedule(
                    card = cardSummary,
                    settings = toWorkspaceSchedulerSettings(schedulerSettingsEntity),
                    rating = rating,
                    reviewedAtMillis = reviewedAtMillis
                )

                val reviewedCard = card.copy(
                    dueAtMillis = schedule.dueAtMillis,
                    updatedAtMillis = syncLocalStore.nextCardMutationTime(card, reviewedAtMillis),
                    reps = schedule.reps,
                    lapses = schedule.lapses,
                    fsrsCardState = schedule.fsrsCardState,
                    fsrsStepIndex = schedule.fsrsStepIndex,
                    fsrsStability = schedule.fsrsStability,
                    fsrsDifficulty = schedule.fsrsDifficulty,
                    fsrsLastReviewedAtMillis = schedule.fsrsLastReviewedAtMillis,
                    fsrsScheduledDays = schedule.fsrsScheduledDays
                )
                database.cardDao().updateCard(card = reviewedCard)
                val reviewLog: ReviewLogEntity = ReviewLogEntity(
                    reviewLogId = UUID.randomUUID().toString(),
                    workspaceId = card.workspaceId,
                    cardId = cardId,
                    replicaId = preferencesStore.currentCloudSettings().installationId,
                    clientEventId = UUID.randomUUID().toString(),
                    rating = rating,
                    reviewedAtMillis = reviewedAtMillis,
                    reviewedAtServerIso = formatIsoTimestamp(reviewedAtMillis),
                    reviewedTimeZone = timeProvider.currentZoneId().id
                )
                database.reviewLogDao().insertReviewLog(reviewLog = reviewLog)
                localProgressCacheStore.recordReviewInTransaction(
                    reviewLog = reviewLog,
                    updatedAtMillis = reviewedAtMillis
                )
                syncLocalStore.enqueueReviewEventAppend(reviewLog)
                syncLocalStore.enqueueCardUpsert(
                    card = reviewedCard,
                    tags = cardSummary.tags,
                    affectsReviewSchedule = true,
                    status = null,
                    statusOnly = false,
                    reviewScheduleCardDelta = 0,
                    cardAdditionOwner = null
                )
                reviewLog
            }
            localProgressCacheStore.publishCommittedReview(reviewLog = committedReviewLog)
            try {
                if (preferencesStore.saveFirstReviewOnboardingCompletedForOwner(true, onboardingOwner)) {
                    analytics.track(AnalyticsEvent.FirstReviewOnboardingCompleted(FirstReviewOnboardingSource.REVIEW))
                }
                if (preferencesStore.pendingFirstReviewOnboardingEdit() != null) {
                    onFirstReviewOnboardingSaved()
                }
            } catch (error: Exception) {
                onFirstReviewOnboardingPersistenceFailed(error)
            }
        }
    }

    private fun resolveMediaBlobCacheFile(localRelativePath: String): File {
        val cacheRootDirectory = mediaAssetFileCacheRootDirectory.canonicalFile
        val cacheFile = File(cacheRootDirectory, localRelativePath).canonicalFile
        val cacheRootPath = cacheRootDirectory.path
        val cacheFilePath = cacheFile.path
        require(cacheFilePath == cacheRootPath || cacheFilePath.startsWith(prefix = "$cacheRootPath${File.separator}")) {
            "Managed media cache path escapes cache root: root='$cacheRootPath' relativePath='$localRelativePath'."
        }
        return cacheFile
    }

    private fun validateReviewMediaBlobCache(
        mediaBlobCache: MediaBlobCacheEntity,
        mediaAsset: MediaAssetEntity,
        sha256: String
    ): Unit {
        check(mediaBlobCache.sha256 == sha256) {
            "Managed media cache SHA-256 mismatch: expected '$sha256' but found '${mediaBlobCache.sha256}'."
        }
        check(mediaBlobCache.localRelativePath == buildMediaBlobCacheRelativePath(sha256 = sha256)) {
            "Managed media cache path mismatch for sha256 '$sha256': " +
                "expected '${buildMediaBlobCacheRelativePath(sha256 = sha256)}' " +
                "but found '${mediaBlobCache.localRelativePath}'."
        }
        check(mediaBlobCache.sizeBytes == mediaAsset.sizeBytes) {
            "Managed media cache size mismatch for asset '${mediaAsset.mediaAssetId}' sha256 '$sha256': " +
                "asset sizeBytes=${mediaAsset.sizeBytes} cache sizeBytes=${mediaBlobCache.sizeBytes}."
        }
    }

    private fun isUsableCachedReviewMediaFile(
        cachedFile: File,
        mediaBlobCache: MediaBlobCacheEntity
    ): Boolean {
        if (cachedFile.exists().not()) {
            return false
        }
        if (cachedFile.isFile.not()) {
            return false
        }
        return cachedFile.length() == mediaBlobCache.sizeBytes
    }

    private fun deleteInvalidReviewMediaFile(cachedFile: File): Unit {
        if (cachedFile.exists().not()) {
            return
        }
        if (cachedFile.deleteRecursively().not()) {
            throw IOException("Cannot delete invalid managed media cache file: ${cachedFile.absolutePath}")
        }
    }

    private fun validateDownloadedReviewMediaAsset(
        downloadedMediaAsset: DownloadedReviewMediaAsset,
        mediaAsset: MediaAssetEntity,
        sha256: String
    ): Unit {
        check(downloadedMediaAsset.sizeBytes == mediaAsset.sizeBytes) {
            "Managed media download size mismatch for asset '${mediaAsset.mediaAssetId}': " +
                "expected ${mediaAsset.sizeBytes} byte(s) but received ${downloadedMediaAsset.sizeBytes} byte(s)."
        }
        check(downloadedMediaAsset.sha256 == sha256) {
            "Managed media download SHA-256 mismatch for asset '${mediaAsset.mediaAssetId}': " +
                "expected '$sha256' but received '${downloadedMediaAsset.sha256}'."
        }
    }

    private fun moveReviewMediaFileIntoCacheAtomically(
        temporaryFile: File,
        targetFile: File
    ): Unit {
        if (targetFile.exists() && targetFile.deleteRecursively().not()) {
            throw IOException("Cannot replace existing managed media cache file: ${targetFile.absolutePath}")
        }

        try {
            Files.move(
                temporaryFile.toPath(),
                targetFile.toPath(),
                StandardCopyOption.ATOMIC_MOVE
            )
        } catch (error: AtomicMoveNotSupportedException) {
            throw IOException(
                "Atomic managed media cache move is not supported from temporary file " +
                    "'${temporaryFile.absolutePath}' to '${targetFile.absolutePath}'.",
                error
            )
        }
    }

    private fun deleteTemporaryReviewMediaFile(
        temporaryFile: File,
        cause: Throwable
    ): Unit {
        if (temporaryFile.exists().not()) {
            return
        }
        if (temporaryFile.delete().not()) {
            cause.addSuppressed(
                IOException("Cannot delete temporary managed media download file: ${temporaryFile.absolutePath}")
            )
        }
    }
}

private data class BoundedReviewRows(
    val queueCards: List<CardWithRelations>,
    val dueCount: ReviewDueBadgeCountRow,
    val workspaceDueCount: ReviewDueBadgeCountRow?,
    val workspaceHasCards: Boolean,
    val totalCount: Int,
    val timelineCount: Int,
    val trackedCards: List<CardWithRelations>
)

private data class ReviewMediaAssetLookup(
    val workspaceId: String,
    val mediaAsset: MediaAssetEntity
)

private fun toMediaAsset(mediaAsset: MediaAssetEntity): MediaAsset {
    return MediaAsset(
        mediaAssetId = mediaAsset.mediaAssetId,
        workspaceId = mediaAsset.workspaceId,
        mimeType = mediaAsset.mimeType,
        sizeBytes = mediaAsset.sizeBytes,
        sha256 = mediaAsset.sha256,
        sourceUrl = mediaAsset.sourceUrl,
        createdAtMillis = mediaAsset.createdAtMillis,
        clientUpdatedAtMillis = mediaAsset.clientUpdatedAtMillis,
        lastModifiedByReplicaId = mediaAsset.lastModifiedByReplicaId,
        lastOperationId = mediaAsset.lastOperationId,
        updatedAtMillis = mediaAsset.updatedAtMillis,
        deletedAtMillis = mediaAsset.deletedAtMillis
    )
}

private fun validateReviewMediaAssetDownloadUrl(
    downloadUrl: MediaAssetDownloadUrl,
    mediaAsset: MediaAssetEntity,
    workspaceId: String
): MediaAssetDownloadUrl {
    val responseMediaAsset: MediaAsset = downloadUrl.mediaAsset
    check(responseMediaAsset.mediaAssetId == mediaAsset.mediaAssetId) {
        "Media asset download URL response asset mismatch: expected '${mediaAsset.mediaAssetId}' " +
            "but received '${responseMediaAsset.mediaAssetId}'."
    }
    check(responseMediaAsset.workspaceId == workspaceId) {
        "Media asset download URL response workspace mismatch for asset '${mediaAsset.mediaAssetId}': " +
            "expected '$workspaceId' but received '${responseMediaAsset.workspaceId}'."
    }
    check(responseMediaAsset.deletedAtMillis == null) {
        "Media asset download URL response returned deleted media asset '${responseMediaAsset.mediaAssetId}' " +
            "with deletedAtMillis=${responseMediaAsset.deletedAtMillis}."
    }
    return downloadUrl.copy(mediaAsset = toMediaAsset(mediaAsset = mediaAsset))
}
