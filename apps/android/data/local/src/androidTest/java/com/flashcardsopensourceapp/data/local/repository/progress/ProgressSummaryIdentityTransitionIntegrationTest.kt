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
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePullResponse
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.GuestSignInPendingException
import com.flashcardsopensourceapp.data.local.model.cloud.makeOfficialCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSummary
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeIdentity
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
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCloudProgressSummaryOrNull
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
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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
                readyToPrepare = true,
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
        val guestIdentity = ProgressPracticeIdentity(
            ownerKey = reviewModeOwnerKey(cloudSettings, configuration.apiBaseUrl),
            workspaceBindings = mapOf(workspaceId to null)
        )
        val cachedSummary = createEmptyProgressSummary().copy(longestStreakDays = 1)
        val remoteSummary = cachedSummary.copy(longestStreakDays = 2)
        val cachedEntry = cachedSummary.toCacheEntity(scopeKey = scopeKey, updatedAtMillis = 1L, identity = guestIdentity)
        val cacheDao = environment.database.progressRemoteCacheDao()
        cacheDao.insertProgressSummaryCache(entry = cachedEntry)

        val fakeGateway = FakeCloudRemoteGateway.standard()
        val guestAuthorization = "Guest ${guestSession.guestToken}"
        val summaryAuthorizations = mutableListOf<String>()
        val remoteGateway = object : CloudRemoteGateway by fakeGateway {
            override suspend fun pull(
                apiBaseUrl: String,
                authorizationHeader: String,
                workspaceId: String,
                body: JSONObject
            ): RemotePullResponse {
                assertEquals(guestAuthorization, authorizationHeader)
                assertEquals(guestSession.workspaceId, workspaceId)
                return fakeGateway.pull(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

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
        assertEquals(guestIdentity, guestInputs.practice.identity)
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
            assertEquals(preparation, restartedPreferences.loadGuestUpgradePreparation())
            assertEquals(cachedSummary, orchestration.observeSnapshot().first()?.serverBase)
            assertEquals(listOf(cachedEntry), cacheDao.observeProgressSummaryCaches().first())
            assertTrue(summaryAuthorizations.isEmpty())
            assertTrue(fakeGateway.syncRequestEvents.isEmpty())
            assertEquals(0, fakeGateway.fetchCloudAccountCalls)
            assertEquals(0, fakeGateway.prepareGuestUpgradeCalls)
            assertEquals(0, fakeGateway.completeGuestUpgradeCalls)
            assertTrue(observability.warnings.isEmpty())
            assertTrue(observability.exceptions.isEmpty())

            val awaitingSelection = preparation.copy(
                account = PreparedGuestUpgradeAccount(
                    userId = "signed-in-user",
                    mode = CloudGuestUpgradeMode.MERGE_REQUIRED
                )
            )
            restartedPreferences.saveGuestUpgradePreparation(awaitingSelection)
            orchestration.refreshIfInvalidated()

            assertEquals(listOf(guestAuthorization), summaryAuthorizations)
            assertTrue(fakeGateway.syncRequestEvents.isEmpty())
            syncRepository.syncNow()
            assertTrue(fakeGateway.pullBodies.isNotEmpty())
            assertEquals(awaitingSelection, restartedPreferences.loadGuestUpgradePreparation())
            val refreshedEntry = cacheDao.observeProgressSummaryCaches().first().single()
            assertEquals(
                remoteSummary.toCacheEntity(
                    scopeKey = scopeKey,
                    updatedAtMillis = refreshedEntry.updatedAtMillis,
                    identity = guestIdentity
                ),
                refreshedEntry
            )
            orchestration.refreshIfInvalidated()
            assertEquals(listOf(guestAuthorization), summaryAuthorizations)

            val pullsBeforeManualRefresh = fakeGateway.pullBodies.size
            orchestration.refreshManually()
            assertTrue(fakeGateway.pullBodies.size > pullsBeforeManualRefresh)
            assertEquals(awaitingSelection, restartedPreferences.loadGuestUpgradePreparation())
            assertEquals(listOf(guestAuthorization, guestAuthorization), summaryAuthorizations)
            restartedPreferences.clearPendingGuestUpgrade()
            orchestration.refreshIfInvalidated()
            assertEquals(listOf(guestAuthorization, guestAuthorization), summaryAuthorizations)

            val pullsBeforeUnsentPreparation = fakeGateway.pullBodies.size
            restartedPreferences.saveGuestUpgradePreparation(preparation.copy(readyToPrepare = false))
            syncRepository.syncNow()
            assertTrue(fakeGateway.pullBodies.size > pullsBeforeUnsentPreparation)
            assertNull(restartedPreferences.loadGuestUpgradeCheckpoint())
            val restored = preferences.requirePersistedCloudSettings()
            assertEquals(cloudSettings.copy(updatedAtMillis = restored.updatedAtMillis), restored)
            assertEquals(guestSession, restartedRuntime.guestAiSessionStore.loadSession(workspaceId, configuration))
            val restoredEntry = cacheDao.observeProgressSummaryCaches().first().single()
            assertEquals(remoteSummary, restoredEntry.toCloudProgressSummaryOrNull(guestIdentity))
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
