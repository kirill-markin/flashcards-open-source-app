package com.flashcardsopensourceapp.data.local.cloud.sync

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryEvent
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryPullResponse
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.database.sync.PracticeHistoryCheckpoint
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.parseIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.sync.CloudAuthenticatedAccountIdentity
import com.flashcardsopensourceapp.data.local.model.sync.PracticeHistoryAnswer
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map

data class ReviewHistoryChangedEvent(
    val workspaceIds: Set<String>,
    val latestReviewedAtMillis: Long?
)

private data class PendingReviewHistoryChangedEvent(
    val eventId: Long,
    val event: ReviewHistoryChangedEvent
)

internal class ReviewHistoryChangePublisher {
    private val reviewHistoryChangedEvents = MutableStateFlow<PendingReviewHistoryChangedEvent?>(value = null)
    private var isReviewHistoryChangeBatchActive: Boolean = false
    private var pendingReviewHistoryChangedEvent: ReviewHistoryChangedEvent? = null
    private var nextReviewHistoryChangedEventId: Long = 0L

    fun observeReviewHistoryChangedEvents(): Flow<ReviewHistoryChangedEvent> {
        return reviewHistoryChangedEvents
            .filterNotNull()
            .map { pendingEvent -> pendingEvent.event }
    }

    fun beginReviewHistoryChangeBatch() {
        check(isReviewHistoryChangeBatchActive.not()) {
            "Review history change batch is already active."
        }
        isReviewHistoryChangeBatchActive = true
        pendingReviewHistoryChangedEvent = null
    }

    fun flushReviewHistoryChangeBatch() {
        check(isReviewHistoryChangeBatchActive) {
            "Review history change batch is not active."
        }
        isReviewHistoryChangeBatchActive = false
        val event = pendingReviewHistoryChangedEvent
        pendingReviewHistoryChangedEvent = null
        if (event != null) {
            publishReviewHistoryChangedEvent(event = event)
        }
    }

    fun discardReviewHistoryChangeBatch() {
        check(isReviewHistoryChangeBatchActive) {
            "Review history change batch is not active."
        }
        isReviewHistoryChangeBatchActive = false
        pendingReviewHistoryChangedEvent = null
    }

    fun recordReviewHistoryChangedEvent(event: ReviewHistoryChangedEvent) {
        if (isReviewHistoryChangeBatchActive.not()) {
            publishReviewHistoryChangedEvent(event = event)
            return
        }

        pendingReviewHistoryChangedEvent = mergeReviewHistoryChangedEvents(
            existingEvent = pendingReviewHistoryChangedEvent,
            newEvent = event
        )
    }

    fun publishReviewHistoryChangedEvent(event: ReviewHistoryChangedEvent) {
        nextReviewHistoryChangedEventId += 1L
        reviewHistoryChangedEvents.value = PendingReviewHistoryChangedEvent(
            eventId = nextReviewHistoryChangedEventId,
            event = event
        )
    }

    private fun mergeReviewHistoryChangedEvents(
        existingEvent: ReviewHistoryChangedEvent?,
        newEvent: ReviewHistoryChangedEvent
    ): ReviewHistoryChangedEvent {
        if (existingEvent == null) {
            return newEvent
        }

        return ReviewHistoryChangedEvent(
            workspaceIds = existingEvent.workspaceIds + newEvent.workspaceIds,
            latestReviewedAtMillis = listOfNotNull(
                existingEvent.latestReviewedAtMillis,
                newEvent.latestReviewedAtMillis
            ).maxOrNull()
        )
    }
}

internal class SyncReviewHistoryLocalStore(
    private val database: AppDatabase,
    private val localProgressCacheStore: LocalProgressCacheStore,
    private val reviewHistoryChangePublisher: ReviewHistoryChangePublisher
) {
    suspend fun applyPageInTransaction(
        ownerKey: String,
        workspaceId: String,
        afterReviewSequenceId: Long,
        page: RemoteReviewHistoryPullResponse
    ) {
        require(page.reviewEvents.all { it.workspaceId == workspaceId }) {
            "Review history contains events outside workspace '$workspaceId'."
        }
        if (page.reviewEvents.isEmpty()) return
        applyReviewHistory(page.reviewEvents)

        // Sequences are ordered but not contiguous. Only the last row has an exact cursor.
        val cache = database.progressLocalCacheDao()
        val personal = page.reviewEvents.map { it.reviewEventId }.chunked(500).flatMap {
            cache.personalIds(ownerKey, workspaceId, it)
        }.toSet()
        val last = page.reviewEvents.lastIndex
        page.reviewEvents.forEachIndexed { index, event ->
            if (event.reviewEventId !in personal) return@forEachIndexed
            val through = page.nextReviewSequenceId - (last - index)
            val after = if (index == last) through - 1 else afterReviewSequenceId + index
            cache.confirmReview(ownerKey, workspaceId, event.reviewEventId, after, through)
        }
    }

    suspend fun applyReviewHistory(events: List<RemoteReviewHistoryEvent>) {
        if (events.isEmpty()) {
            return
        }
        val reviewLogs = events.map { event ->
            ReviewLogEntity(
                reviewLogId = event.reviewEventId,
                workspaceId = event.workspaceId,
                cardId = event.cardId,
                replicaId = event.replicaId,
                clientEventId = event.clientEventId,
                rating = ReviewRating.entries[event.rating],
                reviewedAtMillis = parseIsoTimestamp(event.reviewedAtClient),
                reviewedAtServerIso = event.reviewedAtServer,
                reviewedTimeZone = event.reviewedTimeZone
            )
        }
        var newReviewLogs: List<ReviewLogEntity> = emptyList()
        database.withTransaction {
            val existingReviewLogs = database.reviewLogDao().loadReviewLogs(
                reviewLogIds = reviewLogs.map(ReviewLogEntity::reviewLogId)
            )
            val existingReviewLogIds = existingReviewLogs.mapTo(
                destination = mutableSetOf(),
                transform = ReviewLogEntity::reviewLogId
            )
            newReviewLogs = reviewLogs.filter { reviewLog ->
                reviewLog.reviewLogId !in existingReviewLogIds
            }
            database.reviewLogDao().insertReviewLogs(reviewLogs = reviewLogs)
            localProgressCacheStore.applyReviewHistoryInTransaction(
                reviewLogs = reviewLogs,
                existingReviewLogs = existingReviewLogs,
                updatedAtMillis = System.currentTimeMillis()
            )
        }
        if (newReviewLogs.isNotEmpty()) {
            reviewHistoryChangePublisher.recordReviewHistoryChangedEvent(
                event = ReviewHistoryChangedEvent(
                    workspaceIds = newReviewLogs.map(ReviewLogEntity::workspaceId).toSet(),
                    latestReviewedAtMillis = newReviewLogs.maxOf(ReviewLogEntity::reviewedAtMillis)
                )
            )
        }
    }
}

internal data class PracticeHistoryCursor(
    val checkpoint: PracticeHistoryCheckpoint,
    val previousAccountId: String,
    val canonicalAccountId: String?
) {
    val afterPracticeSequenceId: Long? get() = when (canonicalAccountId) {
        null -> null
        previousAccountId -> checkpoint.lastPracticeSequenceId
        else -> 0L
    }
}

internal class SyncHistoryPageStore(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val settings: CloudSettings,
    private val apiBaseUrl: String,
    private val workspaceId: String,
    private val authenticatedIdentity: CloudAuthenticatedAccountIdentity?
) {
    private val localUserId = checkNotNull(settings.linkedUserId)
    private val ownerKey = reviewModeOwnerKey(settings, apiBaseUrl)
    private val stateStore = SyncStateLocalStore(database)

    fun requireCurrentOwner() {
        check(preferencesStore.currentCloudSettings() == settings &&
            preferencesStore.currentServerConfiguration().apiBaseUrl == apiBaseUrl &&
            preferencesStore.currentAccountDeletionState() == AccountDeletionState.Hidden &&
            preferencesStore.loadCloudCredentialRecoveryState() == null
        ) { "Cloud account or workspace changed while pulling history for '$workspaceId'." }
    }

    suspend fun beginPracticeHistory(): PracticeHistoryCursor = database.withTransaction {
        val cursor = loadCheckpoint()
        if (cursor.previousAccountId == cursor.canonicalAccountId || !cursor.checkpoint.hasHydratedPracticeHistory) {
            return@withTransaction cursor
        }
        val incomplete = cursor.checkpoint.copy(hasHydratedPracticeHistory = false)
        database.syncStateDao().savePracticeHistoryCheckpoint(incomplete)
        requireCurrentOwner()
        cursor.copy(checkpoint = incomplete)
    }

    suspend fun loadCheckpoint(): PracticeHistoryCursor {
        requireCurrentOwner()
        val bindings = database.syncStateDao().loadPracticeHistoryAccountIds(ownerKey, workspaceId)
        val previous = if (bindings.isEmpty()) localUserId else bindings.single()
        val identity = authenticatedIdentity
        val canonical = if (identity == null) {
            // A legacy host can identify its own user, but cannot prove a prior account union.
            localUserId.takeIf { previous == it }
        } else {
            check(localUserId in identity.linkedAccountIds && previous in identity.linkedAccountIds &&
                identity.canonicalAccountId in identity.linkedAccountIds &&
                identity.originalClientUserId in identity.linkedAccountIds
            ) { "Cloud account does not own the practice history checkpoint for workspace '$workspaceId'." }
            identity.canonicalAccountId
        }
        return PracticeHistoryCursor(stateStore.loadPracticeHistoryCheckpoint(ownerKey, workspaceId), previous, canonical)
    }

    suspend fun applyPage(
        reviewHistory: SyncReviewHistoryLocalStore,
        cursor: PracticeHistoryCursor?,
        afterReviewSequenceId: Long,
        page: RemoteReviewHistoryPullResponse
    ) {
        requireCurrentOwner()
        val practiceHistory = page.practiceHistory?.takeIf { cursor?.afterPracticeSequenceId != null }
        val answers = practiceHistory?.practiceAnswers.orEmpty().map { it.toEntity(ownerKey) }
        database.withTransaction {
            if (cursor != null) {
                check(loadCheckpoint() == cursor) {
                    "Practice history checkpoint changed while pulling workspace '$workspaceId'."
                }
                if (practiceHistory != null && cursor.previousAccountId != cursor.canonicalAccountId) {
                    val canonical = checkNotNull(cursor.canonicalAccountId)
                    val stateDao = database.syncStateDao()
                    stateDao.deletePracticeHistoryBinding(ownerKey, workspaceId)
                    if (canonical != localUserId) stateDao.insertPracticeHistoryBinding(ownerKey, workspaceId, canonical)
                    // Transferred attempts keep their IDs and server times, but receive new sequence positions.
                    database.reviewModeDao().clearTransferredPracticeSequences(ownerKey, workspaceId)
                }
            }
            if (answers.isNotEmpty()) {
                database.reviewModeDao().savePracticeAnswers(ownerKey, workspaceId, answers)
            }
            reviewHistory.applyPageInTransaction(ownerKey, workspaceId, afterReviewSequenceId, page)
            stateStore.saveHistoryCheckpointsInTransaction(
                workspaceId = workspaceId,
                checkpoint = cursor?.checkpoint,
                practiceHistory = practiceHistory,
                nextReviewSequenceId = page.nextReviewSequenceId,
                hasMoreReviews = page.hasMore
            )
            requireCurrentOwner()
        }
    }
}

private fun PracticeHistoryAnswer.toEntity(ownerKey: String): PracticeAnswerEntity = PracticeAnswerEntity(
    ownerKey = ownerKey,
    workspaceId = workspaceId,
    attemptId = attemptId,
    cardId = cardId,
    sessionId = sessionId,
    rating = rating,
    answeredAtMillis = answeredAtMillis,
    timeZone = timeZone,
    localDate = localDate,
    answeredAtServerIso = answeredAtServer,
    practiceSequenceId = practiceSequenceId,
    progressAfterSequence = null,
    delaySeconds = delaySeconds,
    shownEarly = shownEarly
)
