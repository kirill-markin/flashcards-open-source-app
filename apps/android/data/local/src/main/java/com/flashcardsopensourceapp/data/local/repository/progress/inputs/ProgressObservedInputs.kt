package com.flashcardsopensourceapp.data.local.repository.progress.inputs

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLeaderboardCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalCacheStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalDayCountEntity
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReview
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReviewDay
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewHistoryStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCardDueEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSeriesCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressStreakLeaderboardCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSummaryCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.database.review.ensurePromptIndex
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.verifiedUpgradeGuestIdOrNull
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressCancellationCache
import com.flashcardsopensourceapp.data.local.repository.review.matchesReviewIdentity
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map

// The two whole-history reads: every card's due date and personal Review history.
// They stay off the rating path: LocalProgressRepository collects them only while Progress is
// visible, at start, and once after scheduleDeferredProgressRefresh. Each delivery is a new
// instance, which is how the repository tells new heavy inputs from a light-only change.
// See docs/fsrs-scheduling-logic.md#non-blocking-review.
internal data class ProgressHeavyInputs(
    val reviewScheduleCards: List<ProgressReviewScheduleCardDueEntity>,
    val reviewsByOwner: Map<String, List<PersonalReview>>,
    val cancelledReviewsByOwner: Map<String, List<PersonalReview>>
)

internal data class ProgressObservedInputs(
    val cloudSettings: CloudSettings,
    val workspaces: List<WorkspaceEntity>,
    val practice: ProgressPracticeInputs,
    val practiceSnapshot: ProgressPracticeSnapshot?,
    val localDayCounts: List<ProgressLocalDayCountEntity>,
    val reviewHistoryStates: List<ProgressReviewHistoryStateEntity>,
    val localCacheStates: List<ProgressLocalCacheStateEntity>,
    val pendingReviewOutboxEntries: List<OutboxEntryEntity>,
    val pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    val syncStates: List<SyncStateEntity>,
    val syncStatus: SyncStatusSnapshot,
    val summaryCaches: List<ProgressSummaryCacheEntity>,
    val seriesCaches: List<ProgressSeriesCacheEntity>,
    val reviewScheduleCaches: List<ProgressReviewScheduleCacheEntity>,
    val leaderboardCaches: List<ProgressLeaderboardCacheEntity>,
    val streakLeaderboardCaches: List<ProgressStreakLeaderboardCacheEntity>,
    val heavyInputs: ProgressHeavyInputs
)

private data class ProgressObservedBaseInputs(
    val cloudSettings: CloudSettings,
    val workspaces: List<WorkspaceEntity>,
    val practice: ProgressPracticeInputs,
    val localDayCounts: List<ProgressLocalDayCountEntity>,
    val reviewHistoryStates: List<ProgressReviewHistoryStateEntity>,
    val localCacheStates: List<ProgressLocalCacheStateEntity>,
    val pendingReviewOutboxEntries: List<OutboxEntryEntity>,
    val pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    val syncStates: List<SyncStateEntity>,
    val syncStatus: SyncStatusSnapshot
)

private data class ProgressLocalCacheObservedInputs(
    val localDayCounts: List<ProgressLocalDayCountEntity>,
    val reviewHistoryStates: List<ProgressReviewHistoryStateEntity>,
    val localCacheStates: List<ProgressLocalCacheStateEntity>
)

private data class ProgressOwnerInputs(
    val cloudSettings: CloudSettings,
    val workspaces: List<WorkspaceEntity>,
    val practice: ProgressPracticeInputs
)

private data class ProgressSyncObservedInputs(
    val pendingReviewOutboxEntries: List<OutboxEntryEntity>,
    val pendingCardUpsertOutboxEntries: List<OutboxEntryEntity>,
    val syncStates: List<SyncStateEntity>,
    val syncStatus: SyncStatusSnapshot
)

private data class ProgressObservedSummaryInputs(
    val baseInputs: ProgressObservedBaseInputs,
    val summaryCaches: List<ProgressSummaryCacheEntity>
)

private data class ProgressObservedSeriesInputs(
    val summaryInputs: ProgressObservedSummaryInputs,
    val seriesCaches: List<ProgressSeriesCacheEntity>
)

internal fun observeProgressHeavyInputs(
    database: AppDatabase,
    timeProvider: TimeProvider
): Flow<ProgressHeavyInputs> {
    val localCacheDao = database.progressLocalCacheDao()
    return combine(
        database.progressCardDao().observeProgressReviewScheduleCardDueDates(),
        localCacheDao.observePersonalReviews()
    ) { cards, reviews ->
        val (cancelled, active) = reviews.partition { it.cancelled }
        ProgressHeavyInputs(
            cards,
            active.groupBy({ it.review.ownerKey }, { it.review }),
            cancelled.groupBy({ it.review.ownerKey }, { it.review })
        )
    }
}

internal suspend fun CloudPreferencesStore.progressPracticeOwner(settings: CloudSettings, apiBaseUrl: String): String? {
    if (apiBaseUrl.isBlank() || settings.linkedUserId?.isBlank() == true) return null
    val owner = when {
        settings.cloudState == CloudAccountState.GUEST && settings.linkedUserId == null -> {
            val workspaceId = settings.activeWorkspaceId ?: settings.linkedWorkspaceId ?: return null
            settings.copy(linkedUserId = verifiedUpgradeGuestIdOrNull(workspaceId) ?: return null)
        }
        settings.linkedUserId == null && (settings.cloudState == CloudAccountState.LINKED || settings.installationId.isBlank()) -> return null
        else -> settings
    }
    return reviewModeOwnerKey(owner, apiBaseUrl)
}

internal suspend fun AppDatabase.loadProgressPracticeIdentity(
    owner: String, workspaceIds: Collection<String>
): ProgressPracticeIdentity {
    val bindings = workspaceIds.associateWith { workspace ->
        val accounts = syncStateDao().loadPracticeHistoryAccountIds(owner, workspace)
        if (accounts.isEmpty()) null else accounts.single()
    }
    return ProgressPracticeIdentity(owner, bindings)
}

internal suspend fun AppDatabase.matchesProgressPracticeIdentity(
    settings: CloudSettings, identity: ProgressPracticeIdentity
): Boolean {
    if (appLocalSettingsDao().loadSettings()?.matchesReviewIdentity(settings) != true) return false
    val workspaces = workspaceDao().loadWorkspaces().map(WorkspaceEntity::workspaceId)
    return loadProgressPracticeIdentity(identity.ownerKey, workspaces) == identity
}

private suspend fun AppDatabase.readPracticeProgress(
    owner: String,
    settings: CloudSettings,
    workspaceIds: List<String>,
    previous: ProgressPracticeInputs?
): ProgressPracticeInputs = withTransaction {
    val identity = loadProgressPracticeIdentity(owner, workspaceIds)
    val newWriter = ensureAnswerTracking()
    if (newWriter || previous == null) openHelper.writableDatabase.ensurePromptIndex()
    val changes = drainAnswerChanges(owner)
    val prior = previous?.takeIf {
        !newWriter && it.identity == identity && workspaceIds.none { id -> changes[id]?.scopeDeleted == true }
    }
    if (prior == null) workspaceIds.forEach { rememberPendingReviews(owner, it, settings) }
    val dao = reviewModeDao()
    val versions = workspaceIds.map { workspace ->
        val state = syncStateDao().loadReviewModeSyncState(owner, workspace)
        val study = studyDao().state(owner, workspace)
        PracticeProgressVersion(
            workspace, state?.practiceRevision ?: 0L, state?.lastPracticeSequenceId ?: 0L,
            state?.hasHydratedPracticeHistory == true, dao.latestLocalPracticeRowId(owner, workspace) ?: 0L,
            study?.cancellationCursor ?: 0L, study?.reconciliationError
        )
    }
    val cache = progressLocalCacheDao()
    val dates = mutableMapOf<String, Map<String, Long?>>()
    val study = versions.associate { version ->
        val workspace = version.workspaceId
        val old = prior?.versions?.firstOrNull { it.workspaceId == workspace }
        val previousStudy = prior?.study?.get(workspace)?.takeIf {
            old != null && old.reconciliationError == version.reconciliationError &&
                version.practiceRevision >= old.practiceRevision && version.lastPracticeSequenceId >= old.lastPracticeSequenceId
        }
        val delta = changes[workspace]
        val changed = delta?.ids.orEmpty()
        if (previousStudy == null) {
            dates[workspace] = dao.loadPracticeDates(owner, workspace).associate { it.localDate to it.sequenceId }
            return@associate workspace to ProgressStudyWorkspace(
                cache.cancelledAnswers(owner, workspace).associateBy { it.actionId },
                cache.reviewDays(owner, workspace).associateBy { it.localDate },
                cache.unsequencedReviews(owner, workspace).associateBy { it.actionId },
                dao.unsequencedPractice(owner, workspace).associateBy { it.attemptId },
                studyDao().pendingReviewGradeCount(owner, workspace)
            )
        }
        val previousDates = prior.firstSequencesByDate.getValue(workspace)
        if (changed.isEmpty()) {
            dates[workspace] = previousDates
            return@associate workspace to previousStudy
        }
        val batches = changed.chunked(500)
        val cancelled = previousStudy.cancellationsById.withChanges(
            changed, batches.flatMap { cache.cancelledAnswers(owner, workspace, it) }.associateBy { it.actionId }
        )
        val reviews = batches.flatMap { cache.changedReviews(owner, workspace, it) }
        val practice = batches.flatMap { dao.changedPractice(owner, workspace, it) }
        val pendingReviews = previousStudy.pendingReviews.withChanges(
            changed, reviews.filter { it.throughSequence == null }.associateBy { it.actionId }
        )
        val pendingPractice = previousStudy.pendingPractice.withChanges(
            changed, practice.filter { it.sequenceId == null }.associateBy { it.attemptId }
        )
        val reviewDays = previousStudy.reviewDays.toMutableMap()
        for (review in reviews) {
            val date = review.localDate ?: continue
            val through = review.throughSequence ?: continue
            val day = reviewDays[date]
            reviewDays[date] = PersonalReviewDay(
                date, maxOf(day?.afterSequence ?: 0L, review.afterSequence), maxOf(day?.throughSequence ?: 0L, through)
            )
        }
        // Keep confirmed minima. Pending dates are rebuilt only from surviving attempts,
        // including a confirmation that moves an answer across midnight.
        val days = previousDates.filterValues { it != null }.toMutableMap()
        for (answer in practice) {
            val sequence = answer.sequenceId ?: continue
            days[answer.localDate] = minOf(days[answer.localDate] ?: sequence, sequence)
        }
        val cancelledReviews = mutableSetOf<String>()
        val cancelledPractice = mutableSetOf<String>()
        for (id in changed) {
            val answer = cancelled[id] ?: continue
            val date = answer.localDate ?: continue
            if (answer.throughSequence == null || previousStudy.cancellationsById[id] != null) continue
            if (answer.isPractice) cancelledPractice.add(date) else cancelledReviews.add(date)
        }
        for (date in cancelledReviews) {
            val day = cache.reviewDay(owner, workspace, date)
            if (day == null) reviewDays.remove(date) else reviewDays[date] = day
        }
        for (date in cancelledPractice) {
            val first = dao.firstPracticeSequence(owner, workspace, date)
            if (first == null) days.remove(date) else days[date] = first
        }
        for (answer in pendingPractice.values) days.putIfAbsent(answer.localDate, null)
        dates[workspace] = days
        workspace to ProgressStudyWorkspace(
            cancelled, reviewDays, pendingReviews, pendingPractice,
            previousStudy.pendingReviewGradeCount + (delta?.pendingReviewDelta ?: 0L)
        )
    }
    if (prior != null && prior.versions == versions && prior.study == study && prior.firstSequencesByDate == dates) {
        return@withTransaction prior
    }
    val cancellationCache = prior?.cancellationCache?.takeIf {
        study.all { (id, current) -> prior.study[id]?.cancellationsById === current.cancellationsById }
    } ?: ProgressCancellationCache(study.values.map { it.cancelled })
    ProgressPracticeInputs(identity, versions, dates, study, cancellationCache)
}

@OptIn(ExperimentalCoroutinesApi::class)
private fun observeProgressOwners(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore
): Flow<ProgressOwnerInputs> {
    return combine(
        preferencesStore.observeCloudSettings(),
        preferencesStore.observeServerConfiguration(),
        database.workspaceDao().observeWorkspaces()
    ) { settings, server, workspaces ->
        Triple(settings, workspaces, preferencesStore.progressPracticeOwner(settings, server.apiBaseUrl))
    }.distinctUntilChanged().flatMapLatest { (settings, workspaces, owner) ->
        val workspaceIds = workspaces.map(WorkspaceEntity::workspaceId)
        if (owner == null || workspaceIds.isEmpty()) {
            val empty = ProgressPracticeInputs(null, emptyList(), emptyMap(), emptyMap(), ProgressCancellationCache(emptyList()))
            return@flatMapLatest flowOf(ProgressOwnerInputs(settings, workspaces, empty))
        }
        var previous: ProgressPracticeInputs? = null
        database.invalidationTracker.createFlow(
            "review_mode_sync_state", "study_state", "study_pending", "study_cancellations", "progress_personal_reviews",
            "practice_answers"
        ).map {
            val practice = database.readPracticeProgress(owner, settings, workspaceIds, previous)
            previous = practice
            ProgressOwnerInputs(settings, workspaces, practice)
        }.distinctUntilChanged()
    }
}

internal fun observeProgressInputs(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    syncRepository: SyncRepository,
    heavyInputs: Flow<ProgressHeavyInputs>
): Flow<ProgressObservedInputs> {
    val localCacheDao = database.progressLocalCacheDao()
    val remoteCacheDao = database.progressRemoteCacheDao()
    val localCacheInputsFlow = combine(
        localCacheDao.observeProgressLocalDayCounts(),
        localCacheDao.observeProgressReviewHistoryStates(),
        localCacheDao.observeProgressLocalCacheStates()
    ) { localDayCounts, reviewHistoryStates, localCacheStates ->
        ProgressLocalCacheObservedInputs(
            localDayCounts = localDayCounts,
            reviewHistoryStates = reviewHistoryStates,
            localCacheStates = localCacheStates
        )
    }
    val syncInputsFlow = combine(
        database.outboxDao().observePendingReviewEventOutboxEntries().distinctUntilChanged(),
        database.outboxDao().observePendingReviewScheduleCardUpsertOutboxEntries().distinctUntilChanged(),
        database.syncStateDao().observeSyncStates(),
        syncRepository.observeSyncStatus().distinctUntilChanged()
    ) { pendingReviewOutboxEntries, pendingCardUpsertOutboxEntries, syncStates, syncStatus ->
        ProgressSyncObservedInputs(
            pendingReviewOutboxEntries = pendingReviewOutboxEntries,
            pendingCardUpsertOutboxEntries = pendingCardUpsertOutboxEntries,
            syncStates = syncStates,
            syncStatus = syncStatus
        )
    }
    val baseInputsFlow = combine(
        observeProgressOwners(database, preferencesStore),
        localCacheInputsFlow,
        syncInputsFlow
    ) { primaryInputs, localCache, syncInputs ->
        ProgressObservedBaseInputs(
            cloudSettings = primaryInputs.cloudSettings,
            workspaces = primaryInputs.workspaces,
            practice = primaryInputs.practice,
            localDayCounts = localCache.localDayCounts,
            reviewHistoryStates = localCache.reviewHistoryStates,
            localCacheStates = localCache.localCacheStates,
            pendingReviewOutboxEntries = syncInputs.pendingReviewOutboxEntries,
            pendingCardUpsertOutboxEntries = syncInputs.pendingCardUpsertOutboxEntries,
            syncStates = syncInputs.syncStates,
            syncStatus = syncInputs.syncStatus
        )
    }
    val summaryInputsFlow = baseInputsFlow.combine(
        remoteCacheDao.observeProgressSummaryCaches()
    ) { baseInputs, summaryCaches ->
        ProgressObservedSummaryInputs(
            baseInputs = baseInputs,
            summaryCaches = summaryCaches
        )
    }

    val seriesInputsFlow = summaryInputsFlow.combine(
        remoteCacheDao.observeProgressSeriesCaches()
    ) { summaryInputs, seriesCaches ->
        ProgressObservedSeriesInputs(
            summaryInputs = summaryInputs,
            seriesCaches = seriesCaches
        )
    }

    return combine(
        seriesInputsFlow,
        remoteCacheDao.observeProgressReviewScheduleCaches(),
        remoteCacheDao.observeProgressLeaderboardCaches(),
        remoteCacheDao.observeProgressStreakLeaderboardCaches(),
        heavyInputs
    ) { seriesInputs, reviewScheduleCaches, leaderboardCaches, streakLeaderboardCaches, latestHeavyInputs ->
        ProgressObservedInputs(
            cloudSettings = seriesInputs.summaryInputs.baseInputs.cloudSettings,
            workspaces = seriesInputs.summaryInputs.baseInputs.workspaces,
            practice = seriesInputs.summaryInputs.baseInputs.practice,
            practiceSnapshot = null,
            localDayCounts = seriesInputs.summaryInputs.baseInputs.localDayCounts,
            reviewHistoryStates = seriesInputs.summaryInputs.baseInputs.reviewHistoryStates,
            localCacheStates = seriesInputs.summaryInputs.baseInputs.localCacheStates,
            pendingReviewOutboxEntries = seriesInputs.summaryInputs.baseInputs.pendingReviewOutboxEntries,
            pendingCardUpsertOutboxEntries = seriesInputs.summaryInputs.baseInputs.pendingCardUpsertOutboxEntries,
            syncStates = seriesInputs.summaryInputs.baseInputs.syncStates,
            syncStatus = seriesInputs.summaryInputs.baseInputs.syncStatus,
            summaryCaches = seriesInputs.summaryInputs.summaryCaches,
            seriesCaches = seriesInputs.seriesCaches,
            reviewScheduleCaches = reviewScheduleCaches,
            leaderboardCaches = leaderboardCaches,
            streakLeaderboardCaches = streakLeaderboardCaches,
            heavyInputs = latestHeavyInputs
        )
    }
}
