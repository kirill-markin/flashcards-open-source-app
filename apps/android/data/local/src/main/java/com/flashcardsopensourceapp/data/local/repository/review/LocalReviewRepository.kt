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
import com.flashcardsopensourceapp.data.local.repository.media.MediaStillSyncingException
import com.flashcardsopensourceapp.data.local.repository.media.MediaStorageFullException
import com.flashcardsopensourceapp.data.local.repository.media.ProtectedMediaOriginalException
import com.flashcardsopensourceapp.data.local.repository.media.isMediaStorageFull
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
import kotlinx.coroutines.flow.MutableSharedFlow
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

    private val verifiedFiles = VerifiedMediaFiles()
    internal val mediaCacheChanges = MutableSharedFlow<String>(extraBufferCapacity = 32)

    internal suspend fun inspectMediaFile(asset: MediaAssetEntity): MediaFileState {
        return try {
            val sha = normalizeMediaSha256(asset.sha256)
            val file = resolveMediaBlobCacheFile(buildMediaBlobCacheRelativePath(sha))
            val lock = mediaDownloadLock(sha)
            if (!lock.tryLock()) return verifiedFiles.inspect(file, asset)
            try {
                val state = inspectLockedTarget(file, asset)
                if (state == MediaFileState.VERIFIED || recoverMediaFile(asset, sha, file)) MediaFileState.VERIFIED else state
            } finally {
                lock.unlock()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            if (error.isMediaStorageFull()) throw error
            Log.w("OfflineMedia", "event=inspect_failed sha=${asset.sha256} type=${error.javaClass.simpleName}")
            MediaFileState.CORRUPT
        }
    }

    internal suspend fun findCachedReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile? =
        withContext(Dispatchers.IO) {
            val owner = preferencesStore.mediaOwner()
            val asset = loadActiveReviewMediaAsset(mediaAssetId).mediaAsset
            val sha = normalizeMediaSha256(asset.sha256)
            val file = resolveMediaBlobCacheFile(buildMediaBlobCacheRelativePath(sha))
            if (verifiedFiles.inspect(file, asset) != MediaFileState.VERIFIED) return@withContext null
            requireActiveMedia(asset)
            owner.requireCurrent(preferencesStore)
            ReviewMediaAssetFile(toMediaAsset(asset), Uri.fromFile(file).toString())
        }

    override suspend fun loadCachedReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile =
        findCachedReviewMediaAssetFile(mediaAssetId)
            ?: throw ReviewMediaAssetDownloadValidationException("No verified local file for media asset $mediaAssetId")

    override suspend fun loadReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile =
        withContext(Dispatchers.IO) {
            val asset = loadActiveReviewMediaAsset(mediaAssetId).mediaAsset
            try {
                loadMediaFile(asset, { mediaAssetDownloadUrlLoader.openSession(asset.workspaceId) }) {}
            } finally {
                mediaCacheChanges.emit(asset.sha256.lowercase())
            }
        }

    internal suspend fun openAutomaticSession(workspaceId: String): MediaDownloadSession =
        mediaAssetDownloadUrlLoader.openAutomaticSession(workspaceId)

    internal suspend fun downloadOfflineMedia(
        asset: MediaAssetEntity,
        session: MediaDownloadSession,
        checkTransfer: suspend () -> Unit
    ) {
        loadMediaFile(asset, { session }, checkTransfer)
        mediaCacheChanges.emit(normalizeMediaSha256(asset.sha256))
    }

    private suspend fun loadMediaFile(
        asset: MediaAssetEntity,
        openSession: suspend () -> MediaDownloadSession,
        checkTransfer: suspend () -> Unit
    ): ReviewMediaAssetFile {
        val sha = normalizeMediaSha256(asset.sha256)
        val owner = preferencesStore.mediaOwner()
        val lock = mediaDownloadLock(sha)
        val cached = lock.withLock { loadUsableCachedReviewMediaFile(asset, sha) }
        val file = cached ?: run {
            // Workspace forks can hold the cloud lock while loading files. Acquire credentials
            // outside the digest lock and release the cloud lock before requesting any bytes.
            checkTransfer()
            val session = openSession()
            owner.requireCurrent(preferencesStore)
            val url = validateReviewMediaAssetDownloadUrl(session.loadUrl(asset.mediaAssetId), asset, asset.workspaceId)
            lock.withLock {
                checkTransfer()
                session.checkOwner()
                loadUsableCachedReviewMediaFile(asset, sha) ?: downloadReviewMediaFile(asset, sha, url, owner) {
                    checkTransfer()
                    session.checkOwner()
                }
            }
        }
        owner.requireCurrent(preferencesStore)
        return ReviewMediaAssetFile(toMediaAsset(asset), Uri.fromFile(file).toString())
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
        val mediaAsset = database.mediaAssetDao().loadMediaAsset(normalizedMediaAssetId)
            ?: throw MediaStillSyncingException()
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

    private suspend fun loadUsableCachedReviewMediaFile(asset: MediaAssetEntity, sha: String): File? {
        val path = buildMediaBlobCacheRelativePath(sha)
        val file = resolveMediaBlobCacheFile(path)
        if (inspectLockedTarget(file, asset) != MediaFileState.VERIFIED) {
            requireReplaceable(file, sha)
            return if (recoverMediaFile(asset, sha, file)) file else null
        }
        val dao = database.mediaTransferDao()
        val entry = dao.loadMediaBlobCache(sha)
        if (entry == null || entry.localRelativePath != path || entry.sizeBytes != asset.sizeBytes) {
            // A process can die between the atomic rename and the Room commit.
            database.withTransaction {
                requireActiveMedia(asset)
                registerMediaFile(asset, sha, path)
            }
        } else {
            dao.updateMediaBlobCacheLastAccessed(sha, System.currentTimeMillis())
        }
        return file
    }

    private suspend fun requireActiveMedia(asset: MediaAssetEntity) {
        check(loadCurrentWorkspaceOrNull(database, preferencesStore)?.workspaceId == asset.workspaceId &&
            database.mediaAssetDao().loadMediaAsset(asset.mediaAssetId) == asset
        ) { "Managed media changed during download: ${asset.mediaAssetId}" }
    }

    private suspend fun registerMediaFile(asset: MediaAssetEntity, sha: String, path: String) {
        val now = System.currentTimeMillis()
        database.mediaTransferDao().upsertMediaBlobCache(
            MediaBlobCacheEntity(sha, asset.mimeType, asset.sizeBytes, path, now, now, asset.mediaAssetId)
        )
    }

    private fun stagedFile(target: File) = File(target.parentFile, "${target.name}.download")

    private suspend fun requireReplaceable(file: File, sha: String) {
        if (file.exists() && database.mediaAssetDao().hasUnsentOriginal(sha)) throw ProtectedMediaOriginalException()
    }

    private suspend fun inspectLockedTarget(target: File, asset: MediaAssetEntity): MediaFileState {
        val state = verifiedFiles.inspect(target, asset)
        if (state == MediaFileState.VERIFIED) {
            val staged = stagedFile(target)
            for (duplicate in listOf(staged, resolvePartialReviewMediaDownloadFile(staged))) {
                if (duplicate.isFile && !duplicate.delete()) {
                    Log.w("OfflineMedia", "event=duplicate_cleanup_failed sha=${asset.sha256}")
                }
            }
        }
        return state
    }

    private suspend fun recoverMediaFile(asset: MediaAssetEntity, sha: String, target: File): Boolean {
        val staged = stagedFile(target)
        val partial = resolvePartialReviewMediaDownloadFile(staged)
        val owner = preferencesStore.mediaOwner()
        for (candidate in listOf(staged, partial)) {
            if (!candidate.isFile || (candidate == partial && candidate.length() != asset.sizeBytes)) continue
            if (verifiedFiles.inspect(candidate, asset) == MediaFileState.VERIFIED) {
                publishMediaFile(asset, sha, candidate, target, owner)
                return true
            }
            if (!candidate.delete()) throw IOException("Cannot discard corrupt managed media download: $candidate")
        }
        return false
    }

    private suspend fun publishMediaFile(
        asset: MediaAssetEntity, sha: String, staged: File, target: File, owner: MediaDownloadOwner
    ) {
        try {
            database.withTransaction {
                requireActiveMedia(asset)
                requireReplaceable(target, sha)
                preferencesStore.requirePersistedCloudSettings()
                // Settings and server changes publish under the same monitor. Never acquire the
                // cloud operation lock here: the digest lock is held.
                synchronized(preferencesStore) {
                    owner.requireCurrent(preferencesStore)
                    moveReviewMediaFileIntoCacheAtomically(staged, target)
                }
                registerMediaFile(asset, sha, buildMediaBlobCacheRelativePath(sha))
            }
        } catch (error: ProtectedMediaOriginalException) {
            // Authoring may have published the same digest while the network transfer was running.
            if (inspectLockedTarget(target, asset) != MediaFileState.VERIFIED) throw error
        }
    }

    private suspend fun downloadReviewMediaFile(
        mediaAsset: MediaAssetEntity,
        sha256: String,
        downloadUrl: MediaAssetDownloadUrl,
        owner: MediaDownloadOwner,
        checkTransfer: suspend () -> Unit
    ): File {
        val target = resolveMediaBlobCacheFile(buildMediaBlobCacheRelativePath(sha256))
        val parentDirectory = requireNotNull(target.parentFile)
        if (!parentDirectory.isDirectory && !parentDirectory.mkdirs() && !parentDirectory.isDirectory) {
            if (mediaAssetFileCacheRootDirectory.usableSpace == 0L) throw MediaStorageFullException()
            throw IOException("Cannot create managed media cache directory: ${parentDirectory.absolutePath}")
        }
        val staged = stagedFile(target)
        val partial = resolvePartialReviewMediaDownloadFile(staged)
        if (mediaAsset.sizeBytes - partial.length() > parentDirectory.usableSpace) throw MediaStorageFullException()
        val downloaded = mediaAssetDownloader.downloadMediaAsset(downloadUrl.url, staged, mediaAsset.sizeBytes, sha256)
        validateDownloadedReviewMediaAsset(downloaded, mediaAsset, sha256)
        checkTransfer()
        publishMediaFile(mediaAsset, sha256, staged, target, owner)
        return target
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
    if (responseMediaAsset.sizeBytes != mediaAsset.sizeBytes ||
        normalizeMediaSha256(responseMediaAsset.sha256) != normalizeMediaSha256(mediaAsset.sha256)
    ) throw MediaStillSyncingException()
    return downloadUrl.copy(mediaAsset = toMediaAsset(mediaAsset = mediaAsset))
}
