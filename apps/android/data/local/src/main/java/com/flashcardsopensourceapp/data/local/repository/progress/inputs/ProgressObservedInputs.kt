package com.flashcardsopensourceapp.data.local.repository.progress.inputs

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLeaderboardCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalCacheStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalDayCountEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressQualifiedReviewTimeEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressQualifiedReviewWorkspaceCountEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewHistoryStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCardDueEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSeriesCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressStreakLeaderboardCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSummaryCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardWindowKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.verifiedUpgradeGuestIdOrNull
import com.flashcardsopensourceapp.data.local.repository.review.matchesReviewIdentity
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map

// Hour-resolution data for the leaderboard viewer projection. Recent qualified review
// times cover every bounded rolling window; total counts back the all-time window.
internal data class ProgressQualifiedReviewActivity(
    val workspaceCounts: List<ProgressQualifiedReviewWorkspaceCountEntity>,
    val recentReviewTimes: List<ProgressQualifiedReviewTimeEntity>
)

// One day above the longest bounded leaderboard window so the recent-times flow,
// whose lower bound is fixed when observation starts, always covers a full rolling
// 30-day window measured from any later device time.
internal val progressLeaderboardRecentQualifiedReviewLookbackMillis: Long =
    (requireNotNull(ProgressLeaderboardWindowKey.LAST_30_DAYS.rollingWindowHours) + 24L) * 60L * 60L * 1000L

// The two whole-history reads: every card's due date and the qualified review-log aggregation.
// They stay off the rating path: LocalProgressRepository collects them only while Progress is
// visible, at start, and once after scheduleDeferredProgressRefresh. Each delivery is a new
// instance, which is how the repository tells new heavy inputs from a light-only change.
// See docs/fsrs-scheduling-logic.md#non-blocking-review.
internal data class ProgressHeavyInputs(
    val reviewScheduleCards: List<ProgressReviewScheduleCardDueEntity>,
    val qualifiedReviewActivity: ProgressQualifiedReviewActivity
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
    val qualifiedReviewActivityFlow = combine(
        localCacheDao.observeProgressQualifiedReviewWorkspaceCounts(),
        localCacheDao.observeProgressQualifiedReviewTimes(
            minReviewedAtMillis = timeProvider.currentTimeMillis() -
                progressLeaderboardRecentQualifiedReviewLookbackMillis
        )
    ) { workspaceCounts, recentReviewTimes ->
        ProgressQualifiedReviewActivity(
            workspaceCounts = workspaceCounts,
            recentReviewTimes = recentReviewTimes
        )
    }
    return combine(
        database.progressCardDao().observeProgressReviewScheduleCardDueDates(),
        qualifiedReviewActivityFlow
    ) { reviewScheduleCards, qualifiedReviewActivity ->
        ProgressHeavyInputs(
            reviewScheduleCards = reviewScheduleCards,
            qualifiedReviewActivity = qualifiedReviewActivity
        )
    }
}

private suspend fun CloudPreferencesStore.progressPracticeOwner(settings: CloudSettings, apiBaseUrl: String): String? {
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
    workspaceIds: List<String>,
    previous: ProgressPracticeInputs?
): ProgressPracticeInputs = withTransaction {
    val identity = loadProgressPracticeIdentity(owner, workspaceIds)
    val prior = previous?.takeIf { it.identity == identity }
    val dao = reviewModeDao()
    val versions = workspaceIds.map { workspace ->
        val state = syncStateDao().loadReviewModeSyncState(owner, workspace)
        PracticeProgressVersion(
            workspace, state?.practiceRevision ?: 0L, state?.lastPracticeSequenceId ?: 0L,
            state?.hasHydratedPracticeHistory == true, dao.latestLocalPracticeRowId(owner, workspace) ?: 0L
        )
    }
    if (prior != null && prior.versions == versions) return@withTransaction prior

    val dates = versions.associate { version ->
        val workspace = version.workspaceId
        val old = prior?.versions?.firstOrNull { it.workspaceId == workspace }
        val previousDates = prior?.firstSequencesByDate?.get(workspace)
        val next = if (old == null || previousDates == null || version.practiceRevision < old.practiceRevision ||
            version.lastPracticeSequenceId < old.lastPracticeSequenceId
        ) {
            dao.loadPracticeDates(owner, workspace).associate { it.localDate to it.sequenceId }
        } else {
            val days = previousDates.toMutableMap()
            if (version.lastPracticeSequenceId > old.lastPracticeSequenceId) {
                for (day in dao.loadConfirmedPracticeDatesAfter(owner, workspace, old.lastPracticeSequenceId)) {
                    if (days[day.localDate] == null) days[day.localDate] = day.sequenceId
                }
                // A server confirmation can move an unconfirmed date across midnight.
                for ((date, sequence) in previousDates) {
                    if (sequence == null && days[date] == null && !dao.hasPracticeDate(owner, workspace, date)) {
                        days.remove(date)
                    }
                }
            }
            if (version.lastLocalRowId > old.lastLocalRowId) {
                for (date in dao.loadLocalPracticeDatesAfter(owner, workspace, old.lastLocalRowId)) {
                    days.putIfAbsent(date, null)
                }
            }
            days
        }
        workspace to next
    }
    ProgressPracticeInputs(identity, versions, dates)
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
            return@flatMapLatest flowOf(ProgressOwnerInputs(settings, workspaces, ProgressPracticeInputs(null, emptyList(), emptyMap())))
        }
        var previous: ProgressPracticeInputs? = null
        database.invalidationTracker.createFlow("review_mode_sync_state").map {
            val practice = database.readPracticeProgress(owner, workspaceIds, previous)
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
