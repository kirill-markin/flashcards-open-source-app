package com.flashcardsopensourceapp.data.local.repository.progress

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.core.observability.AndroidBreadcrumbEvent
import com.flashcardsopensourceapp.core.observability.AndroidExceptionIssueEvent
import com.flashcardsopensourceapp.core.observability.AndroidWarningIssueEvent
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.CloudObservationIdentity
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.cloud.PreparedGuestUpgradeAccount
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.GuestSignInPendingException
import com.flashcardsopensourceapp.data.local.model.cloud.makeOfficialCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSummary
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredCloudCredentials
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredGuestAiSession
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.repository.progress.cache.ProgressLocalCacheReadinessCoordinator
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCacheEntity
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.createProgressClockSnapshot
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.observeProgressHeavyInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.observeProgressInputs
import com.flashcardsopensourceapp.data.local.repository.progress.orchestration.ProgressSummaryOrchestration
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressBackgroundLauncher
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.ProgressObservationVersions
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createEmptyProgressSummary
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.repository.shared.SystemTimeProvider
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ProgressSummaryIdentityTransitionIntegrationTest {
    private lateinit var environment: CloudIdentityTestEnvironment

    @Before
    fun setUp() = runBlocking {
        environment = CloudIdentityTestEnvironment.create()
    }

    @After
    fun tearDown() {
        environment.close()
    }

    @Test
    fun linkedRefreshQueuedAcrossIdentityResetDoesNotEmitRemoteLoadWarning() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val remoteGateway = FakeCloudRemoteGateway.standard()
        val syncRepository = TestSyncRepository()
        val observability = RecordingAppObservability()
        val appJob = SupervisorJob(coroutineContext[Job])
        val appScope = CoroutineScope(context = coroutineContext + appJob)

        try {
            environment.prepareLinkedCloudIdentity(localWorkspaceId = workspaceId)
            val linkedInputs = observeProgressInputs(
                database = environment.database,
                preferencesStore = environment.cloudPreferencesStore,
                syncRepository = syncRepository,
                heavyInputs = observeProgressHeavyInputs(
                    database = environment.database,
                    timeProvider = SystemTimeProvider
                )
            ).first()
            assertEquals(CloudAccountState.LINKED, linkedInputs.cloudSettings.cloudState)
            assertTrue(linkedInputs.syncStates.isNotEmpty())
            val clockSnapshot = createProgressClockSnapshot(timeProvider = SystemTimeProvider)

            val orchestration = createSummaryOrchestration(
                cloudAccountRepository = environment.createCloudAccountRepository(remoteGateway = remoteGateway),
                syncRepository = syncRepository,
                appScope = appScope,
                observability = observability
            )
            orchestration.handleInputs(
                inputs = linkedInputs,
                clockSnapshot = clockSnapshot
            )
            val handledInputs = orchestration.handleInputs(
                inputs = linkedInputs.copy(
                    syncStates = linkedInputs.syncStates.map { syncState ->
                        syncState.copy(lastReviewSequenceId = syncState.lastReviewSequenceId + 1L)
                    },
                    syncStatus = linkedInputs.syncStatus.copy(lastSuccessfulSyncAtMillis = 200L)
                ),
                clockSnapshot = clockSnapshot
            )
            val lockAcquired = CompletableDeferred<Unit>()
            val resetAllowed = CompletableDeferred<Unit>()
            val lockJob = launch {
                environment.operationCoordinator.runExclusive {
                    lockAcquired.complete(Unit)
                    resetAllowed.await()
                    environment.resetCoordinator.resetLocalStateForCloudIdentityChange()
                }
            }
            try {
                lockAcquired.await()

                orchestration.launchSyncCompletedRefreshIfNeeded(handledInputs = handledInputs)
                val refreshJob = requireNotNull(appJob.children.singleOrNull()) {
                    "Expected one queued Progress summary refresh."
                }
                yield()
                assertFalse(refreshJob.isCompleted)

                resetAllowed.complete(Unit)
                lockJob.join()
                refreshJob.join()

                assertEquals(
                    CloudAccountState.DISCONNECTED,
                    environment.cloudPreferencesStore.currentCloudSettings().cloudState
                )
                assertTrue(observability.warnings.isEmpty())
                assertTrue(observability.exceptions.isEmpty())
            } finally {
                resetAllowed.complete(Unit)
                lockJob.join()
            }
        } finally {
            appScope.cancel()
        }
    }

    @Test
    fun guestRefreshesDeferForPersistedSignInAndRetryWithCachedSummary() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val preferences = environment.cloudPreferencesStore
        val configuration = makeOfficialCloudServiceConfiguration()
        val guestSession = createStoredGuestAiSession(
            workspaceId = workspaceId,
            configurationMode = configuration.mode,
            apiBaseUrl = configuration.apiBaseUrl,
            guestToken = "guest-token",
            userId = "guest-user",
            isAnalyticsOnly = false
        )
        preferences.updateCloudSettings(
            cloudState = CloudAccountState.GUEST,
            linkedUserId = guestSession.userId,
            linkedWorkspaceId = workspaceId,
            linkedEmail = null,
            activeWorkspaceId = workspaceId
        )
        environment.guestAiSessionStore.saveSession(localWorkspaceId = workspaceId, session = guestSession)
        val cloudSettings = preferences.currentCloudSettings()
        preferences.saveGuestUpgradePreparation(
            preparation = PendingGuestUpgradePreparation(
                configuration = configuration,
                installationId = cloudSettings.installationId,
                sourceWorkspaceId = workspaceId,
                guestSession = guestSession,
                credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE),
                socialAttemptId = null,
                emailHint = null,
                readyToPrepare = false,
                account = null,
                requiresReauthentication = false
            )
        )

        val clockSnapshot = createProgressClockSnapshot(timeProvider = SystemTimeProvider)
        val scopeKey = createProgressSummaryScopeKey(
            cloudSettings = cloudSettings,
            today = clockSnapshot.today,
            zoneId = clockSnapshot.zoneId
        )
        val cachedSummary = createEmptyProgressSummary()
        val remoteSummary = cachedSummary.copy(longestStreakDays = 1)
        val cachedEntry = cachedSummary.toCacheEntity(scopeKey = scopeKey, updatedAtMillis = 1L)
        val cacheDao = environment.database.progressRemoteCacheDao()
        cacheDao.insertProgressSummaryCache(entry = cachedEntry)

        val fakeGateway = FakeCloudRemoteGateway.standard()
        val summaryAuthorizations = mutableListOf<String>()
        val remoteGateway = object : CloudRemoteGateway by fakeGateway {
            override suspend fun loadProgressSummary(
                apiBaseUrl: String,
                authorizationHeader: String,
                timeZone: String
            ): CloudProgressSummary {
                summaryAuthorizations.add(authorizationHeader)
                return remoteSummary
            }
        }
        val syncRepository = environment.createSyncRepository(remoteGateway = remoteGateway)
        val restartedRuntime = environment.createRestartedCloudAccountRuntime(remoteGateway = remoteGateway)
        val restartedPreferences = restartedRuntime.cloudPreferencesStore
        val guestInputs = observeProgressInputs(
            database = environment.database,
            preferencesStore = restartedPreferences,
            syncRepository = syncRepository,
            heavyInputs = observeProgressHeavyInputs(
                database = environment.database,
                timeProvider = SystemTimeProvider
            )
        ).first()
        val preparation = requireNotNull(restartedPreferences.loadGuestUpgradePreparation())
        assertTrue(guestInputs.syncStates.isNotEmpty())

        val observability = RecordingAppObservability()
        val appJob = SupervisorJob(coroutineContext[Job])
        val appScope = CoroutineScope(context = coroutineContext + appJob)
        try {
            val orchestration = createSummaryOrchestration(
                cloudAccountRepository = restartedRuntime.repository,
                syncRepository = syncRepository,
                appScope = appScope,
                observability = observability
            )
            orchestration.handleInputs(inputs = guestInputs, clockSnapshot = clockSnapshot)
            assertEquals(cachedSummary, orchestration.observeSnapshot().first()?.serverBase)
            val handledInputs = orchestration.handleInputs(
                inputs = guestInputs.copy(
                    syncStates = guestInputs.syncStates.map { state ->
                        state.copy(lastReviewSequenceId = state.lastReviewSequenceId + 1L)
                    },
                    syncStatus = guestInputs.syncStatus.copy(lastSuccessfulSyncAtMillis = 200L)
                ),
                clockSnapshot = clockSnapshot
            )
            orchestration.launchSyncCompletedRefreshIfNeeded(handledInputs = handledInputs)
            requireNotNull(appJob.children.singleOrNull()).join()

            orchestration.refreshManually()
            val manualSyncFailure = runCatching { syncRepository.syncNow() }.exceptionOrNull()
            assertTrue(manualSyncFailure is GuestSignInPendingException)
            assertEquals("Finish the pending account sign-in before syncing this workspace.", manualSyncFailure?.message)
            assertEquals(cachedSummary, orchestration.observeSnapshot().first()?.serverBase)
            assertEquals(listOf(cachedEntry), cacheDao.observeProgressSummaryCaches().first())
            assertTrue(summaryAuthorizations.isEmpty())
            assertTrue(fakeGateway.syncRequestEvents.isEmpty())
            assertTrue(observability.warnings.isEmpty())
            assertTrue(observability.exceptions.isEmpty())

            restartedPreferences.saveGuestUpgradePreparation(
                preparation = preparation.copy(
                    readyToPrepare = true,
                    account = PreparedGuestUpgradeAccount(
                        userId = "signed-in-user",
                        mode = CloudGuestUpgradeMode.MERGE_REQUIRED
                    )
                )
            )
            orchestration.refreshIfInvalidated()

            val guestAuthorization = "Guest ${guestSession.guestToken}"
            assertEquals(listOf(guestAuthorization), summaryAuthorizations)
            assertEquals(
                CloudGuestUpgradeMode.MERGE_REQUIRED,
                restartedPreferences.loadGuestUpgradePreparation()?.account?.mode
            )
            assertTrue(runCatching { syncRepository.syncNow() }.exceptionOrNull() is GuestSignInPendingException)
            assertTrue(fakeGateway.syncRequestEvents.isEmpty())
            val refreshedEntry = cacheDao.observeProgressSummaryCaches().first().single()
            assertEquals(
                remoteSummary.toCacheEntity(scopeKey = scopeKey, updatedAtMillis = refreshedEntry.updatedAtMillis),
                refreshedEntry
            )
            orchestration.refreshIfInvalidated()
            assertEquals(listOf(guestAuthorization), summaryAuthorizations)

            orchestration.refreshManually()
            restartedPreferences.clearPendingGuestUpgrade()
            orchestration.refreshIfInvalidated()

            assertTrue(fakeGateway.syncRequestEvents.isNotEmpty())
            assertEquals(listOf(guestAuthorization, guestAuthorization), summaryAuthorizations)
            assertTrue(observability.warnings.isEmpty())
            assertTrue(observability.exceptions.isEmpty())
        } finally {
            appScope.cancel()
        }
    }

    private fun createSummaryOrchestration(
        cloudAccountRepository: CloudAccountRepository,
        syncRepository: SyncRepository,
        appScope: CoroutineScope,
        observability: AppObservability
    ): ProgressSummaryOrchestration {
        return ProgressSummaryOrchestration(
            database = environment.database,
            cloudAccountRepository = cloudAccountRepository,
            syncRepository = syncRepository,
            timeProvider = SystemTimeProvider,
            cacheReadinessCoordinator = ProgressLocalCacheReadinessCoordinator(
                localProgressCacheStore = LocalProgressCacheStore(
                    database = environment.database,
                    timeProvider = SystemTimeProvider
                ),
                timeProvider = SystemTimeProvider
            ),
            backgroundLauncher = ProgressBackgroundLauncher(
                appScope = appScope,
                observability = observability,
                observationVersions = testObservationVersions
            ),
            observability = observability,
            observationVersions = testObservationVersions
        )
    }
}

private class TestSyncRepository : SyncRepository {
    private val status = MutableStateFlow(
        SyncStatusSnapshot(
            status = SyncStatus.Idle,
            lastSuccessfulSyncAtMillis = 100L,
            lastErrorMessage = ""
        )
    )

    override fun observeSyncStatus(): Flow<SyncStatusSnapshot> {
        return status
    }

    override suspend fun scheduleSync() {
        error("Sync is not expected for a sync-completed Progress refresh.")
    }

    override suspend fun syncNow() {
        error("Sync is not expected for a sync-completed Progress refresh.")
    }
}

private class RecordingAppObservability : AppObservability {
    val warnings = mutableListOf<AndroidWarningIssueEvent>()
    val exceptions = mutableListOf<AndroidExceptionIssueEvent>()

    override fun setCloudIdentity(identity: CloudObservationIdentity) = Unit

    override fun clearCloudIdentity() = Unit

    override fun addBreadcrumb(event: AndroidBreadcrumbEvent) = Unit

    override fun captureWarning(event: AndroidWarningIssueEvent) {
        warnings.add(event)
    }

    override fun captureException(event: AndroidExceptionIssueEvent) {
        exceptions.add(event)
    }
}

private val testObservationVersions = ProgressObservationVersions(
    appVersion = "1.0.0",
    clientVersion = "1.0.0",
    versionCode = 1
)
