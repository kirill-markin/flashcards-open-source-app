package com.flashcardsopensourceapp.data.local.repository.progress

import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressLeaderboardProfile
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummarySnapshot
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.ProgressRepository
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressLocalCacheReadinessCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressHeavyInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.observeProgressHeavyInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.observeProgressInputs
import com.flashcardsopensourceapp.data.local.repository.progress.orchestration.ProgressLeaderboardOrchestration
import com.flashcardsopensourceapp.data.local.repository.progress.orchestration.ProgressReviewScheduleOrchestration
import com.flashcardsopensourceapp.data.local.repository.progress.orchestration.ProgressSeriesOrchestration
import com.flashcardsopensourceapp.data.local.repository.progress.orchestration.ProgressStreakLeaderboardOrchestration
import com.flashcardsopensourceapp.data.local.repository.progress.orchestration.ProgressSummaryOrchestration
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressBackgroundLauncher
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.createProgressObservationVersions
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.ProgressPracticeRequest
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.loadPracticeSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.practiceRequest
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.atomic.AtomicLong
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update

private val progressDeferredRefreshDelay: Duration = 3.seconds

/**
 * Keeps whole-history Progress work off the rating path; see
 * docs/fsrs-scheduling-logic.md#non-blocking-review. Room publishes badge changes immediately.
 * The heavy inputs plus the charts built from them recompute only while Progress is visible, at
 * start, and [progressDeferredRefreshDelay] after the last rating.
 */
@OptIn(ExperimentalCoroutinesApi::class, FlowPreview::class)
class LocalProgressRepository(
    appScope: CoroutineScope,
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val cloudAccountRepository: CloudAccountRepository,
    syncRepository: SyncRepository,
    localProgressCacheStore: LocalProgressCacheStore,
    observability: AppObservability,
    appVersion: String,
    versionCode: Int,
    private val timeProvider: TimeProvider,
    isProgressScreenShown: Flow<Boolean>
) : ProgressRepository {
    private val observationVersions = createProgressObservationVersions(
        appVersion = appVersion,
        versionCode = versionCode
    )
    private val backgroundLauncher = ProgressBackgroundLauncher(
        appScope = appScope,
        observability = observability,
        observationVersions = observationVersions
    )
    private val cacheReadinessCoordinator = ProgressLocalCacheReadinessCoordinator(
        localProgressCacheStore = localProgressCacheStore,
        timeProvider = timeProvider
    )
    private val summaryOrchestration = ProgressSummaryOrchestration(
        database = database,
        cloudAccountRepository = cloudAccountRepository,
        syncRepository = syncRepository,
        timeProvider = timeProvider,
        cacheReadinessCoordinator = cacheReadinessCoordinator,
        backgroundLauncher = backgroundLauncher,
        observability = observability,
        observationVersions = observationVersions
    )
    private val seriesOrchestration = ProgressSeriesOrchestration(
        database = database,
        cloudAccountRepository = cloudAccountRepository,
        syncRepository = syncRepository,
        timeProvider = timeProvider,
        cacheReadinessCoordinator = cacheReadinessCoordinator,
        backgroundLauncher = backgroundLauncher,
        observability = observability,
        observationVersions = observationVersions
    )
    private val reviewScheduleOrchestration = ProgressReviewScheduleOrchestration(
        database = database,
        cloudAccountRepository = cloudAccountRepository,
        syncRepository = syncRepository,
        timeProvider = timeProvider,
        backgroundLauncher = backgroundLauncher,
        observability = observability,
        observationVersions = observationVersions
    )
    private val leaderboardOrchestration = ProgressLeaderboardOrchestration(
        database = database,
        cloudAccountRepository = cloudAccountRepository,
        timeProvider = timeProvider,
        observability = observability,
        observationVersions = observationVersions
    )
    private val streakLeaderboardOrchestration = ProgressStreakLeaderboardOrchestration(
        currentSummary = summaryOrchestration.observeSnapshot(),
        database = database,
        cloudAccountRepository = cloudAccountRepository,
        timeProvider = timeProvider,
        observability = observability,
        observationVersions = observationVersions
    )

    private val isProgressScreenVisible: StateFlow<Boolean> = isProgressScreenShown.stateIn(
        scope = appScope,
        started = SharingStarted.Eagerly,
        initialValue = false
    )
    // Bumped after every committed rating. The hidden branch reloads heavy inputs when it differs
    // from heavyInputsRatingVersion, so a rating committed before that branch subscribes still
    // triggers the deferred refresh.
    private val committedRatingVersion = MutableStateFlow(value = 0L)
    private val heavyInputsRatingVersion = AtomicLong(0L)
    // A visible offline screen can change period without any Room invalidation.
    private val practicePeriod = MutableStateFlow(currentPracticePeriod())
    // Read and written only by the input collector below.
    private var lastInputs: ProgressObservedInputs? = null
    private var lastPracticeRequest: ProgressPracticeRequest? = null
    private var practiceSnapshot: ProgressPracticeSnapshot? = null

    private val observeInputsJob: Job = backgroundLauncher.launchAndLogFailure(
        event = "progress_inputs_collect_failed",
        fields = emptyList()
    ) {
        val visibleOrDeferredHeavyInputs = isProgressScreenVisible.flatMapLatest { isVisible ->
            if (isVisible) {
                observeProgressHeavyInputs(
                    database = database,
                    timeProvider = timeProvider
                ).onStart {
                    heavyInputsRatingVersion.set(committedRatingVersion.value)
                }
            } else {
                committedRatingVersion.filter { version ->
                    version != heavyInputsRatingVersion.get()
                }.debounce(timeout = progressDeferredRefreshDelay).map { version ->
                    loadHeavyInputs(ratingVersion = version)
                }
            }
        }.onStart {
            emit(loadHeavyInputs(ratingVersion = committedRatingVersion.value))
        }
        observeProgressInputs(
            database = database,
            preferencesStore = preferencesStore,
            syncRepository = syncRepository,
            heavyInputs = visibleOrDeferredHeavyInputs
        ).combine(practicePeriod) { inputs, _ -> inputs }.collect { inputs ->
            handleProgressInputs(observed = inputs)
        }
    }

    private val committedReviewsJob: Job = backgroundLauncher.launchAndLogFailure(
        event = "progress_committed_reviews_collect_failed",
        fields = emptyList()
    ) {
        localProgressCacheStore.observeCommittedReviews().collect { reviewLog ->
            scheduleDeferredProgressRefresh()
            // Its own launch, so one failed patch neither ends this collector nor skips later ratings.
            backgroundLauncher.launchAndLogFailure(
                event = "progress_rating_badge_apply_failed",
                fields = listOf("workspaceId" to reviewLog.workspaceId)
            ) {
                applyRatingToVisibleProgressBadges(reviewLog = reviewLog)
            }
        }
    }

    override fun observeSummarySnapshot(): Flow<ProgressSummarySnapshot?> {
        return summaryOrchestration.observeSnapshot()
    }

    override fun observeSeriesSnapshot(): Flow<ProgressSeriesSnapshot?> {
        return seriesOrchestration.observeSnapshot()
    }

    override fun observeReviewScheduleSnapshot(): Flow<ProgressReviewScheduleSnapshot?> {
        return reviewScheduleOrchestration.observeSnapshot()
    }

    override fun observeLeaderboardSnapshot(): Flow<ProgressLeaderboardSnapshot?> {
        return leaderboardOrchestration.observeSnapshot()
    }

    override fun observeStreakLeaderboardSnapshot(): Flow<ProgressStreakLeaderboardSnapshot?> {
        return streakLeaderboardOrchestration.observeSnapshot()
    }

    override suspend fun refreshSummaryIfInvalidated() {
        // The time-change receiver requests only the summary while Review is visible.
        leaderboardOrchestration.refreshClock()
        summaryOrchestration.refreshIfInvalidated()
    }

    override suspend fun refreshSeriesIfInvalidated() {
        practicePeriod.value = currentPracticePeriod()
        seriesOrchestration.refreshIfInvalidated()
    }

    override suspend fun refreshReviewScheduleIfInvalidated() {
        reviewScheduleOrchestration.refreshIfInvalidated()
    }

    override suspend fun refreshLeaderboardIfInvalidated() {
        leaderboardOrchestration.refreshIfInvalidated()
    }

    override suspend fun refreshStreakLeaderboardIfInvalidated() {
        streakLeaderboardOrchestration.refreshIfInvalidated()
    }

    override suspend fun refreshLeaderboardForReviewShortcut() {
        leaderboardOrchestration.refreshForReviewShortcut()
    }

    override suspend fun refreshSummaryManually() {
        summaryOrchestration.refreshManually()
    }

    override suspend fun refreshSeriesManually() {
        practicePeriod.value = currentPracticePeriod()
        seriesOrchestration.refreshManually()
    }

    override suspend fun refreshReviewScheduleManually() {
        reviewScheduleOrchestration.refreshManually()
    }

    override suspend fun refreshLeaderboardManually() {
        leaderboardOrchestration.refreshManually()
    }

    override suspend fun refreshStreakLeaderboardManually() {
        streakLeaderboardOrchestration.refreshManually()
    }

    override suspend fun loadLeaderboardProfile(publicProfileId: String): CloudProgressLeaderboardProfile {
        return cloudAccountRepository.loadProgressLeaderboardProfile(publicProfileId = publicProfileId)
    }

    private fun applyRatingToVisibleProgressBadges(reviewLog: ReviewLogEntity) {
        summaryOrchestration.applyRating(
            reviewLog = reviewLog,
            clockSnapshot = createProgressClockSnapshot(timeProvider = timeProvider)
        )
    }

    private fun scheduleDeferredProgressRefresh() {
        committedRatingVersion.update { version -> version + 1L }
    }

    // ratingVersion is read before the query, so the loaded inputs include at least that rating.
    private suspend fun loadHeavyInputs(ratingVersion: Long): ProgressHeavyInputs {
        val heavyInputs = observeProgressHeavyInputs(
            database = database,
            timeProvider = timeProvider
        ).first()
        heavyInputsRatingVersion.set(ratingVersion)
        return heavyInputs
    }

    private fun currentPracticePeriod(): Pair<LocalDate, ZoneId> {
        val clock = createProgressClockSnapshot(timeProvider)
        return clock.today to clock.zoneId
    }

    private suspend fun handleProgressInputs(
        observed: ProgressObservedInputs
    ) {
        val clockSnapshot = createProgressClockSnapshot(timeProvider = timeProvider)
        // The badge needs only active dates. Count distinct cards only when Progress is visible.
        val visible = isProgressScreenVisible.value
        val request = if (visible) observed.practiceRequest(clockSnapshot) else null
        if (request != lastPracticeRequest) {
            practiceSnapshot = request?.loadPracticeSnapshot(database, preferencesStore)
            lastPracticeRequest = request
        }
        val inputs = observed.copy(practiceSnapshot = practiceSnapshot)
        val previous = lastInputs
        lastInputs = inputs
        if (!visible && previous != null && (
            previous.practice.study != inputs.practice.study ||
                previous.summaryCaches != inputs.summaryCaches || previous.seriesCaches != inputs.seriesCaches
        )) {
            scheduleDeferredProgressRefresh()
        }
        val summaryHandledInputs = summaryOrchestration.handleInputs(
            inputs = inputs,
            clockSnapshot = clockSnapshot
        )
        seriesOrchestration.observeHistory(summary = summaryHandledInputs)
        val shouldRecomputeCharts = visible || inputs.heavyInputs !== previous?.heavyInputs
        // A repeat on an active day advances both checkpoints, but must not republish
        // the timestamped local leaderboard and remap the entire hidden screen.
        if (!shouldRecomputeCharts && previous.practice.versions != inputs.practice.versions &&
            previous.copy(practice = previous.practice.copy(versions = inputs.practice.versions)) == inputs
        ) {
            summaryOrchestration.launchSyncCompletedRefreshIfNeeded(summaryHandledInputs)
            return
        }
        // The leaderboard republishes its snapshot here for the viewer projection;
        // remote refreshes stay gated on nextRefreshAfter, not on sync completion.
        if (shouldRecomputeCharts || previous.cloudSettings != inputs.cloudSettings ||
            previous.leaderboardCaches != inputs.leaderboardCaches || previous.practice.identity != inputs.practice.identity
        ) {
            leaderboardOrchestration.handleInputs(inputs, clockSnapshot)
        }
        streakLeaderboardOrchestration.handleInputs(
            inputs = inputs,
            clockSnapshot = clockSnapshot
        )

        // Charts walk every card and the series range, so a change that brought no new heavy
        // inputs, such as the outbox write of a rating, does not rebuild them while Progress is hidden.
        if (shouldRecomputeCharts.not()) {
            reviewScheduleOrchestration.rememberLatestInputs(inputs = inputs)
            ensureLocalCacheReadyIfNeeded(
                isLocalCacheReady = summaryHandledInputs.currentStoreState.isLocalCacheReady,
                timeZone = summaryHandledInputs.currentStoreState.scopeKey.timeZone
            )
            summaryOrchestration.launchSyncCompletedRefreshIfNeeded(
                handledInputs = summaryHandledInputs
            )
            return
        }

        val seriesStoreState = seriesOrchestration.handleInputs(
            summary = summaryHandledInputs,
            clockSnapshot = clockSnapshot
        )
        val reviewScheduleHandledInputs = reviewScheduleOrchestration.handleInputs(
            inputs = inputs,
            clockSnapshot = clockSnapshot
        )
        ensureLocalCacheReadyIfNeeded(
            isLocalCacheReady = summaryHandledInputs.currentStoreState.isLocalCacheReady &&
                seriesStoreState.isLocalCacheReady,
            timeZone = summaryHandledInputs.currentStoreState.scopeKey.timeZone
        )
        summaryOrchestration.launchSyncCompletedRefreshIfNeeded(
            handledInputs = summaryHandledInputs
        )
        reviewScheduleOrchestration.launchSyncCompletedRefreshIfNeeded(
            handledInputs = reviewScheduleHandledInputs
        )
    }

    private fun ensureLocalCacheReadyIfNeeded(
        isLocalCacheReady: Boolean,
        timeZone: String
    ) {
        if (isLocalCacheReady) {
            return
        }

        backgroundLauncher.launchAndLogFailure(
            event = "progress_local_cache_ready_background_failed",
            fields = listOf("timeZone" to timeZone)
        ) {
            cacheReadinessCoordinator.ensureLocalCacheReady(timeZone = timeZone)
        }
    }
}
