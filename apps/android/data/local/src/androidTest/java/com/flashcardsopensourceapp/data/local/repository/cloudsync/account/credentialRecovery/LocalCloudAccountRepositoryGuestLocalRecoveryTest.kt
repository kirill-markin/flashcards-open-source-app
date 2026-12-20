package com.flashcardsopensourceapp.data.local.repository.cloudsync.account.credentialRecovery

import android.graphics.Bitmap
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.BootstrapUpload
import com.flashcardsopensourceapp.data.local.cloud.CardAdditionGuidePreference
import com.flashcardsopensourceapp.data.local.cloud.OfflineCardAdditionGuideIntent
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushAcknowledgement
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePushResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryEvent
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryImportResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteReviewHistoryPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteSyncChange
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewSyncScope
import com.flashcardsopensourceapp.data.local.cloud.sync.reviewScopeMarker
import com.flashcardsopensourceapp.data.local.cloud.sync.studyDispatchKey
import com.flashcardsopensourceapp.data.local.cloud.wire.buildCardBootstrapEntryJson
import com.flashcardsopensourceapp.data.local.cloud.wire.buildWorkspaceSchedulerSettingsBootstrapEntryJson
import com.flashcardsopensourceapp.data.local.cloud.wire.toCardSummary
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetUploadSessionCreateRequest
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetUploadSessionCreateResponse
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetUploadSessionCreateStatus
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferStatus
import com.flashcardsopensourceapp.data.local.model.media.buildMediaBlobCacheRelativePath
import com.flashcardsopensourceapp.data.local.model.media.managedMediaAssetIdsReferencedByCardText
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewHistoryWatermark
import com.flashcardsopensourceapp.data.local.model.review.PracticeTiming
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.review.StudyEntry
import com.flashcardsopensourceapp.data.local.model.review.StudyFilter
import com.flashcardsopensourceapp.data.local.model.review.StudyPage
import com.flashcardsopensourceapp.data.local.model.review.studyJson
import com.flashcardsopensourceapp.data.local.model.sync.PersonalSyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.network.SignedPutUploader
import com.flashcardsopensourceapp.data.local.repository.GuestCardChangesPendingException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.RestartedCloudAccountRuntime
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredCloudCredentials
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredGuestAiSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudWorkspaceForkRecoveryMode
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.drainSourceCardReplay
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runCloudSyncCore
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import com.flashcardsopensourceapp.data.local.repository.media.LocalManagedMediaAuthoringRepository
import com.flashcardsopensourceapp.data.local.repository.media.LocalMediaUploadTransferRepository
import com.flashcardsopensourceapp.data.local.repository.media.ManagedMediaAuthoringResult
import com.flashcardsopensourceapp.data.local.repository.progress.cache.toCacheEntity
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.observeProgressHeavyInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.observeProgressInputs
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createLocalFallbackSeries
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createLocalFallbackSummary
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.effectiveProgress
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.personalDayCounts
import com.flashcardsopensourceapp.data.local.repository.review.resolveReviewActionScope
import com.flashcardsopensourceapp.data.local.repository.shared.SystemTimeProvider
import com.flashcardsopensourceapp.data.local.support.LocalDatabaseTestRuntime
import com.flashcardsopensourceapp.data.local.support.createTestCardsRepository
import com.flashcardsopensourceapp.data.local.support.createTestReviewRepository
import java.io.File
import java.io.IOException
import java.time.LocalDate
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import okhttp3.RequestBody
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LocalCloudAccountRepositoryGuestLocalRecoveryTest {
    private lateinit var environment: CloudIdentityTestEnvironment
    private val mediaRoot get() = File(environment.context.filesDir, "managed-media-test-cache")

    @Before
    fun setUp() = runBlocking {
        environment = CloudIdentityTestEnvironment.create()
    }

    @After
    fun tearDown() {
        environment.close()
    }

    private suspend fun restoreOfflineGuest(source: String): StoredGuestAiSession {
        val configuration = environment.cloudPreferencesStore.currentServerConfiguration()
        val guest = createStoredGuestAiSession(
            "guest-workspace", configuration.mode, configuration.apiBaseUrl, "guest-token", "guest-user"
        )
        environment.guestAiSessionStore.saveSession(null, guest)
        val remote = FakeCloudRemoteGateway.forBootstrapPushScenario(listOf(true), emptyList())
        val review = createTestReviewRepository(LocalDatabaseTestRuntime(
            environment.context, environment.database, environment.cloudPreferencesStore,
            environment.createSyncLocalStore(), environment.createSyncRepository(remote)
        ))
        val result = environment.createCloudGuestSessionCoordinatorWithGuestSessionCreator(
            remote, environment.aiChatRemoteService, review::loadReviewMediaAssetFile
        ).restoreGuestCloudSessionIfNeeded(source, createSessionIfMissing = false)
        assertEquals(guest, result.session)
        assertEquals(false, result.shouldSync)
        assertTrue(remote.bootstrapPushBodies.isEmpty())
        assertTrue(requireNotNull(environment.database.syncStateDao().loadSyncState(guest.workspaceId)).pendingReviewHistoryImport)
        return guest
    }

    private suspend fun restoreGradedGuest(
        remote: FakeCloudRemoteGateway, photo: ManagedMediaAuthoringResult?
    ): Pair<StoredGuestAiSession, String> {
        val source = environment.requireLocalWorkspaceId()
        val database = environment.database
        val preferences = environment.cloudPreferencesStore
        val store = environment.createSyncLocalStore()
        val runtime = LocalDatabaseTestRuntime(
            environment.context, database, preferences, store, environment.createSyncRepository(remote)
        )
        val front = if (photo == null) "Question" else "Question ${photo.markdown}"
        createTestCardsRepository(runtime).createCard(CardDraft(front, "Answer", emptyList()))
        val cardId = database.cardDao().loadCards(source).single().cardId
        val review = createTestReviewRepository(runtime)
        val grade = review.recordStudyReview(
            preferences.resolveReviewActionScope(database, source), StudyFilter.AllCards,
            requireNotNull(review.loadActiveReviewCard(ReviewFilter.AllCards, cardId)),
            ReviewRating.GOOD, System.currentTimeMillis(), restored = null
        )

        return restoreOfflineGuest(source) to grade
    }

    @Test
    fun interruptedEmptyBootstrapKeepsOfflineGradeRecoverableAfterGuestCredentialLoss() = runBlocking {
        val remote = FakeCloudRemoteGateway.standard()
        val (guest, grade) = restoreGradedGuest(remote, photo = null)
        val database = environment.database
        val preferences = environment.cloudPreferencesStore
        val store = environment.createSyncLocalStore()
        val workspace = guest.workspaceId
        val scope = ReviewSyncScope(
            workspace, preferences.currentCloudSettings().installationId, guest.apiBaseUrl, guest.userId,
            CloudAccountState.GUEST, authenticatedIdentity = null
        )
        val settings = requireNotNull(database.workspaceSchedulerSettingsDao().loadWorkspaceSchedulerSettings(workspace))
        val entry = RemoteBootstrapEntry(
            SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS, workspace, "upsert",
            buildWorkspaceSchedulerSettingsBootstrapEntryJson(workspace, settings, "settings").getJSONObject("payload")
        )
        assertEquals(0, store.buildBootstrapPushBatch(scope, emptySet(), listOf(entry)).entries.length())
        store.markReviewHistoryImportPending(scope)
        val history = store.buildReviewHistoryImportBatch(scope, emptySet(), emptySet(), retryCardIds = null)
        assertEquals(0, history.events.length())
        assertEquals(setOf(database.cardDao().loadCards(workspace).single().cardId), history.deferredCardIds)
        assertEquals(BootstrapUpload.Local, store.bootstrapUpload(scope))

        environment.guestAiSessionStore.clearMatchingSession(guest)
        environment.createRestartedCloudGuestSessionRuntime(remote).cloudGuestSessionCoordinator.reconcilePersistedCloudState()
        val restarted = environment.createRestartedCloudAccountRuntime(remote)
        val recovery = requireNotNull(restarted.cloudPreferencesStore.loadCloudCredentialRecoveryState())
        val destination = createCloudWorkspaceSummary("recovered", "Personal", 100L, true)
        val account = createCloudAccountSnapshot("user-1", "user@example.com", listOf(destination))
        restarted.syncLocalStore.verifyMissingGuestReviewSource(recovery, retainedId = null)
        restarted.syncLocalStore.recoverMissingGuestWorkspace(recovery, account, destination)
        val rows = restarted.syncLocalStore.loadOutboxEntries(destination.workspaceId)
        assertEquals(listOf(SyncEntityType.CARD, PersonalSyncEntityType.STUDY_ACTION), rows.map { it.operation.entityType })
        assertEquals(grade, rows.last().operationId)
        val log = database.reviewLogDao().loadReviewLogs(destination.workspaceId).single()
        assertEquals(grade, log.reviewLogId)
        val owner = reviewModeOwnerKey(restarted.cloudPreferencesStore.currentCloudSettings(), guest.apiBaseUrl)
        val personal = database.progressLocalCacheDao().unsequencedReviews(owner, destination.workspaceId).single()
        assertEquals(grade, personal.actionId)
        assertEquals(false, personal.dispatched)
        assertEquals(rows.first().operation.entityId, log.cardId)
        val action = (rows.last().operation.payload as SyncOperationPayload.Study).entry
        assertEquals(log.cardId, action.payload.cardId)

        val card = toCardSummary(database.cardDao().observeCardsWithRelations().first().single())
        verifyHistoryRetry(restarted, remote, guest, log, action, card, recovery)
    }

    @Test
    fun nonemptyMergeConfirmsOnlyTheGradeAttributedByThePersonalStack() = runBlocking {
        val remote = FakeCloudRemoteGateway.forBootstrapPushScenario(listOf(false), emptyList())
        val (guest, grade) = restoreGradedGuest(remote, photo = null)
        val database = environment.database
        val store = environment.createSyncLocalStore()
        val row = store.loadOutboxEntries(guest.workspaceId).single { it.operationId == grade }
        val action = (row.operation.payload as SyncOperationPayload.Study).entry
        val log = requireNotNull(database.reviewLogDao().loadReviewLog(grade))
        val card = toCardSummary(database.cardDao().observeCardsWithRelations().first().single())

        // The server accepted the guest outbox and moved the grade to an existing workspace.
        database.outboxDao().deleteOutboxEntriesForWorkspace(guest.workspaceId)
        val destination = createCloudWorkspaceSummary("merged", "Shared", 100L, true)
        store.migrateLocalShellToLinkedWorkspace(destination, remoteWorkspaceIsEmpty = false)
        environment.prepareLinkedCloudIdentity(destination.workspaceId)
        val restarted = environment.createRestartedCloudAccountRuntime(remote)
        assertTrue(database.studyDao().personalReviewsForFork(destination.workspaceId).isEmpty())
        assertNull(database.reviewLogDao().loadReviewLog(grade))
        verifyHistoryRetry(restarted, remote, guest, log, action, card, recovery = null)
    }

    private suspend fun verifyHistoryRetry(
        restarted: RestartedCloudAccountRuntime,
        remote: FakeCloudRemoteGateway,
        guest: StoredGuestAiSession,
        log: ReviewLogEntity,
        action: StudyEntry,
        summary: CardSummary,
        recovery: CloudCredentialRecoveryState?
    ) {
        val database = environment.database
        val linked = restarted.cloudPreferencesStore.currentCloudSettings()
        val target = requireNotNull(linked.linkedWorkspaceId)
        val owner = reviewModeOwnerKey(linked, guest.apiBaseUrl)
        val grade = action.actionId
        val replica = buildClientWorkspaceReplicaId(target, linked.installationId)
        val canonical = RemoteReviewHistoryEvent(
            grade, target, log.cardId, replica, grade, log.rating.ordinal,
            action.occurredAt, formatIsoTimestamp(log.reviewedAtMillis + 1000L), log.reviewedTimeZone
        )
        val otherId = UUID.randomUUID().toString()
        val other = canonical.copy(
            reviewEventId = otherId, clientEventId = otherId, replicaId = UUID.randomUUID().toString(),
            reviewedAtClient = formatIsoTimestamp(log.reviewedAtMillis - 1000L)
        )
        val scheduler = requireNotNull(database.workspaceSchedulerSettingsDao().loadWorkspaceSchedulerSettings(target))
        val initial = RemoteBootstrapEntry(
            SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS, target, "upsert",
            buildWorkspaceSchedulerSettingsBootstrapEntryJson(target, scheduler, "settings").getJSONObject("payload")
        )
        val card = buildCardBootstrapEntryJson(summary, grade).getJSONObject("payload").put("lastModifiedByReplicaId", replica)
        val stack = StudyPage(1, listOf(action), emptyList(), 0L, false)
        val cache = database.progressLocalCacheDao()
        val ids = listOf(grade, otherId)
        val cursors = mutableListOf<Long>()
        val gateway = object : CloudRemoteGateway by remote {
            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse {
                val page = remote.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
                if (page.remoteIsEmpty) return page.copy(entries = listOf(initial), reviewDeferralsIncluded = true)
                return page.copy(
                    entries = listOf(initial, RemoteBootstrapEntry(SyncEntityType.CARD, log.cardId, "upsert", card)),
                    bootstrapHotChangeId = 101L, reviewDeferralsIncluded = true
                )
            }

            override suspend fun push(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePushResponse {
                val response = remote.push(apiBaseUrl, authorizationHeader, workspaceId, body)
                return RemotePushResponse(response.operations.mapIndexed { index, result ->
                    val op = body.getJSONArray("operations").getJSONObject(index)
                    result.copy(entityType = op.getString("entityType"), entityId = op.getString("entityId"))
                })
            }

            override suspend fun pull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePullResponse {
                val changes = if (body.getLong("afterHotChangeId") < 101L) {
                    listOf(RemoteSyncChange(101L, SyncEntityType.CARD, log.cardId, "upsert", card))
                } else emptyList()
                return RemotePullResponse(changes, 101L, false, null, true, JSONObject(studyJson.encodeToString(stack)), null)
            }

            override suspend fun pullReviewHistory(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteReviewHistoryPullResponse {
                assertEquals(target, workspaceId)
                assertEquals(recovery, restarted.cloudPreferencesStore.loadCloudCredentialRecoveryState())
                assertEquals(listOf(grade), cache.personalIds(owner, target, ids))
                val after = body.getLong("afterReviewSequenceId")
                cursors.add(after)
                return when (cursors.size) {
                    1 -> RemoteReviewHistoryPullResponse(listOf(canonical, other), 41L, true)
                    2 -> throw IOException("Interrupted history pull")
                    3 -> RemoteReviewHistoryPullResponse(listOf(canonical), 13L, true)
                    4 -> RemoteReviewHistoryPullResponse(listOf(other), 41L, false)
                    5 -> RemoteReviewHistoryPullResponse(emptyList(), after, false)
                    else -> error("Unexpected history pull after $after")
                }
            }
        }
        val session = CloudSyncSession(guest.apiBaseUrl, "Bearer recovered", requireNotNull(linked.linkedUserId))
        suspend fun sync() = runCloudSyncCore(
            linked, target, session, "1.0.0", gateway, restarted.cloudPreferencesStore, restarted.syncLocalStore,
            CloudWorkspaceForkRecoveryMode.DISABLED
        )
        assertEquals("Interrupted history pull", runCatching { sync() }.exceptionOrNull()?.message)
        val partial = cache.changedReviews(owner, target, ids).single()
        assertEquals(grade, partial.actionId)
        assertEquals(0L, partial.afterSequence)
        assertEquals(40L, partial.throughSequence)
        assertEquals(0L, restarted.syncLocalStore.ensureSyncState(target).lastReviewSequenceId)
        val previousOwner = reviewModeOwnerKey(linked.copy(linkedUserId = guest.userId), guest.apiBaseUrl)
        database.studyDao().ensureScope(previousOwner, target)
        val previous = partial.copy(ownerKey = previousOwner, throughSequence = null, dispatched = false)
        cache.rememberReview(previous)
        sync()
        assertEquals(previous, cache.changedReviews(previousOwner, target, ids).single())
        assertEquals(listOf(0L, 41L, 0L, 13L), cursors)
        val confirmed = cache.changedReviews(owner, target, ids).single()
        assertEquals(partial.copy(afterSequence = 12L, throughSequence = 13L), confirmed)
        sync()
        assertEquals(listOf(0L, 41L, 0L, 13L, 41L), cursors)
        assertEquals(41L, restarted.syncLocalStore.ensureSyncState(target).lastReviewSequenceId)
        assertEquals(confirmed, cache.changedReviews(owner, target, ids).single())
        assertEquals(2, database.reviewLogDao().countReviewLogs(target))
        restarted.cloudPreferencesStore.clearCloudCredentialRecoveryState()
        verifyOfflineUndo(restarted, remote, target, grade)
    }

    private suspend fun verifyOfflineUndo(
        restarted: RestartedCloudAccountRuntime, remote: FakeCloudRemoteGateway, workspace: String, grade: String
    ) {
        val database = environment.database
        val preferences = restarted.cloudPreferencesStore
        val settings = preferences.currentCloudSettings()
        val sync = environment.createSyncRepository(remote)
        val inputs = observeProgressInputs(database, preferences, sync, observeProgressHeavyInputs(database, SystemTimeProvider))
        val identity = requireNotNull(inputs.first().practice.identity)
        val review = database.progressLocalCacheDao().changedReviews(identity.ownerKey, workspace, listOf(grade)).single()
        val date = requireNotNull(review.localDate)
        val today = LocalDate.parse(date)
        val zone = SystemTimeProvider.currentZoneId()
        val scope = createProgressSummaryScopeKey(settings, today, zone)
        val period = createProgressSeriesScopeKey(settings, today, zone)
        val marks = listOf(ProgressReviewHistoryWatermark(workspace, 41L, 0L))
        val summary = createLocalFallbackSummary(setOf(date), today).copy(reviewHistoryWatermarks = marks)
        val series = createLocalFallbackSeries(period, listOf(review).personalDayCounts(zone.id), listOf(workspace))
            .copy(reviewHistoryWatermarks = marks)
        val cache = database.progressRemoteCacheDao()
        cache.insertProgressSummaryCache(summary.toCacheEntity(scope, 100L, identity))
        cache.insertProgressSeriesCache(series.toCacheEntity(period, 100L, identity))
        suspend fun verifyProgress(expected: Int) {
            val progress = inputs.first().effectiveProgress(scope, period)
            assertEquals(expected, requireNotNull(progress.summary).currentStreakDays)
            assertEquals(expected, requireNotNull(progress.series).dailyReviews.sumOf { it.reviewCount })
        }
        verifyProgress(1)
        val runtime = LocalDatabaseTestRuntime(environment.context, database, preferences, restarted.syncLocalStore, sync)
        createTestReviewRepository(runtime).undoStudy(
            preferences.resolveReviewActionScope(database, workspace), grade, System.currentTimeMillis()
        )
        verifyProgress(0)
        assertEquals(1, database.reviewLogDao().countReviewLogs(workspace))
        assertEquals(2, database.reviewLogDao().loadReviewLogs(workspace).size)
    }

    @Test
    fun settingsOnlyBootstrapKeepsUngradedCardRecoverableAfterGuestCredentialLoss() = runBlocking {
        verifySettingsOnlyRecovery { null }
    }

    @Test
    fun settingsOnlyBootstrapKeepsPracticeRecoverableAfterGuestCredentialLoss() = runBlocking {
        verifySettingsOnlyRecovery { runtime ->
            val review = createTestReviewRepository(runtime)
            val scope = runtime.preferencesStore.resolveReviewActionScope(runtime.database, environment.requireLocalWorkspaceId())
            val session = review.newPracticeSession(scope, ReviewFilter.AllCards)
            review.observePracticeSession(scope, flowOf(ReviewFilter.AllCards), session).first()
            val current = requireNotNull(session.refill()?.current)
            val advance = requireNotNull(session.grade(current.presentationId, ReviewRating.GOOD, PracticeTiming.Default))
            review.recordStudyPractice(scope, StudyFilter.AllCards, advance, ReviewRating.GOOD)
        }
    }

    private suspend fun verifySettingsOnlyRecovery(practice: suspend (LocalDatabaseTestRuntime) -> String?) {
        val database = environment.database
        val preferences = environment.cloudPreferencesStore
        val source = environment.requireLocalWorkspaceId()
        val base = FakeCloudRemoteGateway.forBootstrapPushScenario(listOf(true, true, false), emptyList())
        val store = environment.createSyncLocalStore()
        val runtime = LocalDatabaseTestRuntime(
            environment.context, database, preferences, store, environment.createSyncRepository(base)
        )
        preferences.setFirstCardAdditionExplicitly(preferences.firstCardAdditionOwner(), true, System.currentTimeMillis())
        createTestCardsRepository(runtime).createCard(CardDraft("Question", "Answer", emptyList()))
        val action = practice(runtime)
        val guest = restoreOfflineGuest(source)
        val workspace = guest.workspaceId
        base.registerStudyForkSource(workspace)
        val failures = guideFailures.iterator()
        val remote = object : CloudRemoteGateway by base {
            override suspend fun initializeGuestCardAdditionGuide(
                apiBaseUrl: String, guestToken: String, intent: OfflineCardAdditionGuideIntent
            ): CardAdditionGuidePreference {
                if (!failures.hasNext()) return CardAdditionGuidePreference(true, null)
                val (status, code) = failures.next()
                throw CloudRemoteException(code, status, null, code, null, null, false)
            }

            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse = base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
                .copy(reviewDeferralsIncluded = true)
        }
        val session = CloudSyncSession(guest.apiBaseUrl, "Guest ${guest.guestToken}", guest.userId)
        val scope = ReviewSyncScope(
            workspace, preferences.currentCloudSettings().installationId, guest.apiBaseUrl, guest.userId,
            CloudAccountState.GUEST, null
        )
        suspend fun restartAndSync() {
            val restarted = environment.createRestartedCloudAccountRuntime(remote)
            runCloudSyncCore(
                restarted.cloudPreferencesStore.currentCloudSettings(), workspace, session, "1.0.0", remote,
                restarted.cloudPreferencesStore, restarted.syncLocalStore, CloudWorkspaceForkRecoveryMode.DISABLED
            )
        }
        store.enqueueWorkspaceSchedulerSettingsUpsert(
            requireNotNull(database.workspaceSchedulerSettingsDao().loadWorkspaceSchedulerSettings(workspace))
        )
        for ((_, code) in guideFailures) {
            val held = runCatching { restartAndSync() }.exceptionOrNull()
            assertTrue(held is GuestCardChangesPendingException && (held.cause as CloudRemoteException).errorCode == code)
            assertTrue(requireNotNull(database.syncStateDao().loadSyncState(workspace)).pendingReviewHistoryImport)
            assertEquals(BootstrapUpload.Local, store.bootstrapUpload(scope))
        }
        val unrelated = runCatching { restartAndSync() }.exceptionOrNull()
        assertTrue(unrelated is IllegalStateException && unrelated.message.orEmpty().contains("No matching upload"))
        for (entries in listOf(
            base.bootstrapPushBodies.single().getJSONArray("entries"), base.pushBodies.single().getJSONArray("operations")
        )) {
            assertEquals(1, entries.length())
            assertEquals("workspace_scheduler_settings", entries.getJSONObject(0).getString("entityType"))
        }
        assertTrue(base.importReviewHistoryBodies.isEmpty())
        environment.guestAiSessionStore.clearMatchingSession(guest)
        environment.createRestartedCloudGuestSessionRuntime(remote).cloudGuestSessionCoordinator.reconcilePersistedCloudState()
        val restarted = environment.createRestartedCloudAccountRuntime(remote)
        val recovery = requireNotNull(restarted.cloudPreferencesStore.loadCloudCredentialRecoveryState())
        val destination = createCloudWorkspaceSummary("recovered", "Personal", 100L, true)
        val account = createCloudAccountSnapshot("user-1", "user@example.com", listOf(destination))
        restarted.syncLocalStore.verifyMissingGuestReviewSource(recovery, retainedId = null)
        restarted.syncLocalStore.recoverMissingGuestWorkspace(recovery, account, destination)
        val rows = restarted.syncLocalStore.loadOutboxEntries(destination.workspaceId)
        assertEquals(SyncEntityType.CARD, rows.first().operation.entityType)
        assertEquals(listOfNotNull(action), rows.drop(1).map { it.operationId })
        if (action != null) {
            val owner = reviewModeOwnerKey(restarted.cloudPreferencesStore.currentCloudSettings(), guest.apiBaseUrl)
            val answer = requireNotNull(database.reviewModeDao().loadPracticeAnswer(owner, destination.workspaceId, action))
            assertEquals(rows.first().operation.entityId, answer.cardId)
        }
    }

    @Test
    fun coldRetryRequiresTheDispatchedParentBeforeImportingDeferredHistory() = runBlocking {
        verifyDeferredHistoryRetry(emptyList(), includeHistory = true, photo = null)
    }

    @Test
    fun hydratedRetryVerifiesTheDeferredGuestCreateBeforeSourceDrain() = runBlocking {
        verifyDeferredHistoryRetry(guideFailures, includeHistory = true, photo = null)
    }

    @Test
    fun hydratedRetryRequiresTheDeferredGuestCreateWhenOnlyPendingGradeExists() = runBlocking {
        verifyDeferredHistoryRetry(guideFailures, includeHistory = false, photo = null)
    }

    @Test
    fun guestImageWaitsForVerifiedCreateEvenWhenHistoryImportIsInterrupted() = runBlocking {
        verifyGuestImageRetry(includeHistory = true)
    }

    @Test
    fun guestImageWaitsForVerifiedCreateWhenOnlyPendingGradeExists() = runBlocking {
        verifyGuestImageRetry(includeHistory = false)
    }

    private val guideFailures = listOf(
        409 to "GUEST_CARD_ADDITION_ONBOARDING_BUSY", 400 to "GUEST_CARD_ADDITION_ONBOARDING_CLOCK_SKEW"
    )

    private suspend fun verifyGuestImageRetry(includeHistory: Boolean) {
        val file = File.createTempFile("guest-photo", ".png", environment.context.cacheDir)
        try {
            val bitmap = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888)
            file.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            bitmap.recycle()
            val photo = LocalManagedMediaAuthoringRepository(
                environment.context.contentResolver, environment.database, environment.cloudPreferencesStore,
                mediaRoot, Dispatchers.IO, SystemTimeProvider
            ).authorManagedImageFromUri(Uri.fromFile(file), "Offline photo")
            val asset = requireNotNull(environment.database.mediaAssetDao().loadMediaAsset(photo.mediaAssetId))
            try {
                verifyDeferredHistoryRetry(guideFailures, includeHistory, photo)
            } finally {
                File(mediaRoot, buildMediaBlobCacheRelativePath(asset.sha256)).delete()
            }
        } finally {
            file.delete()
        }
    }

    private suspend fun verifyDeferredHistoryRetry(
        guideFailures: List<Pair<Int, String>>, includeHistory: Boolean, photo: ManagedMediaAuthoringResult?
    ) {
        val failures = guideFailures.iterator()
        val deferred = guideFailures.isNotEmpty()
        val base = FakeCloudRemoteGateway.standard()
        if (deferred) {
            val preferences = environment.cloudPreferencesStore
            preferences.setFirstCardAdditionExplicitly(preferences.firstCardAdditionOwner(), true, System.currentTimeMillis())
        }
        val (guest, grade) = restoreGradedGuest(base, photo)
        val workspace = guest.workspaceId
        base.registerStudyForkSource(workspace)
        val database = environment.database
        val installation = environment.cloudPreferencesStore.currentCloudSettings().installationId
        val replica = buildClientWorkspaceReplicaId(workspace, installation)
        val pending = requireNotNull(database.reviewLogDao().loadReviewLog(grade))
        val historical = pending.copy(
            reviewLogId = UUID.randomUUID().toString(), clientEventId = UUID.randomUUID().toString(),
            reviewedAtMillis = pending.reviewedAtMillis - 1000, reviewedTimeZone = null
        )
        if (includeHistory) database.reviewLogDao().insertReviewLog(historical)
        val create = database.outboxDao().loadAllOutboxEntries(workspace).first().outboxEntryId
        val settings = requireNotNull(database.workspaceSchedulerSettingsDao().loadWorkspaceSchedulerSettings(workspace))
        val scheduler = RemoteBootstrapEntry(
            SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS, workspace, "upsert",
            buildWorkspaceSchedulerSettingsBootstrapEntryJson(workspace, settings, "settings").getJSONObject("payload")
        )
        val graded = buildCardBootstrapEntryJson(
            toCardSummary(database.cardDao().observeCardsWithRelations().first().single()), create
        ).getJSONObject("payload").put("lastModifiedByReplicaId", replica)
        var serverCard: JSONObject? = null
        var interruptImport = deferred && includeHistory
        val uploaded = mutableListOf<String>()
        val remote = object : CloudRemoteGateway by base {
            override suspend fun createMediaAssetUploadSession(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String,
                request: MediaAssetUploadSessionCreateRequest
            ): MediaAssetUploadSessionCreateResponse {
                assertEquals(guest.apiBaseUrl, apiBaseUrl)
                assertEquals("Guest ${guest.guestToken}", authorizationHeader)
                assertEquals(workspace, workspaceId)
                uploaded.add(request.mediaAssetId)
                val asset = MediaAsset(
                    request.mediaAssetId, workspaceId, request.mimeType, request.sizeBytes, request.sha256,
                    request.sourceUrl, request.createdAtMillis, request.clientUpdatedAtMillis,
                    request.lastModifiedByReplicaId, request.lastOperationId, request.clientUpdatedAtMillis, null
                )
                return MediaAssetUploadSessionCreateResponse(
                    workspaceId, asset.mediaAssetId, MediaAssetUploadSessionCreateStatus.ALREADY_AVAILABLE, asset, null
                )
            }

            override suspend fun initializeGuestCardAdditionGuide(
                apiBaseUrl: String, guestToken: String, intent: OfflineCardAdditionGuideIntent
            ): CardAdditionGuidePreference {
                if (failures.hasNext()) {
                    val (status, code) = failures.next()
                    throw CloudRemoteException(code, status, null, code, null, null, false)
                }
                return CardAdditionGuidePreference(true, null)
            }

            override suspend fun importReviewHistory(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteReviewHistoryImportResponse {
                if (interruptImport) {
                    interruptImport = false
                    throw IOException("History request dropped")
                }
                return base.importReviewHistory(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse {
                val card = serverCard?.let { RemoteBootstrapEntry(SyncEntityType.CARD, it.getString("cardId"), "upsert", it) }
                val firstPage = body.isNull("cursor")
                val hasMore = firstPage && card != null
                return base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body).copy(
                    entries = if (firstPage) listOf(scheduler) else listOf(requireNotNull(card)),
                    nextCursor = if (hasMore) "card" else null, hasMore = hasMore,
                    remoteIsEmpty = card == null && uploaded.isEmpty(), reviewDeferralsIncluded = true,
                    bootstrapHotChangeId = if (card == null) 42L else 100L
                )
            }

            override suspend fun push(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePushResponse {
                val response = base.push(apiBaseUrl, authorizationHeader, workspaceId, body)
                val result = response.operations.single()
                val op = body.getJSONArray("operations").getJSONObject(0)
                val type = op.getString("entityType")
                if (type == "study_action") {
                    assertEquals(grade, result.operationId)
                    assertEquals(grade, op.getString("entityId"))
                    assertEquals(if (includeHistory) 1 else 0, base.importReviewHistoryBodies.size)
                    return RemotePushResponse(listOf(result.copy(entityType = type, entityId = grade)))
                }
                assertEquals("card", type)
                assertEquals(create, result.operationId)
                assertEquals(0, op.getJSONObject("payload").getInt("reps"))
                if (base.pushBodies.size == 1) {
                    if (deferred) throw IOException("Create request dropped")
                    return RemotePushResponse(listOf(result.copy(entityType = type, entityId = "wrong-card")))
                }
                if (base.pushBodies.size == 2) {
                    serverCard = op.getJSONObject("payload").put("lastOperationId", create)
                        .put("lastModifiedByReplicaId", replica).put("clientUpdatedAt", op.getString("clientUpdatedAt"))
                    throw IOException("Lost create response")
                }
                return RemotePushResponse(listOf(result.copy(
                    entityType = type, entityId = pending.cardId, status = RemotePushAcknowledgement.DUPLICATE
                )))
            }

            override suspend fun pull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePullResponse {
                val response = base.pull(apiBaseUrl, authorizationHeader, workspaceId, body)
                if (serverCard == null || body.getLong("afterHotChangeId") >= 101L) return response
                return response.copy(
                    changes = listOf(RemoteSyncChange(101L, SyncEntityType.CARD, pending.cardId, "upsert", graded)),
                    nextHotChangeId = 101L
                )
            }
        }
        val session = CloudSyncSession(guest.apiBaseUrl, "Guest ${guest.guestToken}", guest.userId)
        val scope = ReviewSyncScope(workspace, installation, guest.apiBaseUrl, guest.userId, CloudAccountState.GUEST, null)
        val uploads = LocalMediaUploadTransferRepository(
            database, environment.cloudPreferencesStore, remote, environment.operationCoordinator,
            environment.resetCoordinator, environment.guestAiSessionStore, mediaRoot,
            object : SignedPutUploader {
                override suspend fun uploadSignedPut(url: String, headers: Map<String, String>, body: RequestBody) =
                    error("The blob is already available.")
            },
            SystemTimeProvider
        )
        var resumptions = 0
        suspend fun verifyHeldUpload() {
            if (photo == null) return
            val result = uploads.runDueUploads()
            assertEquals(0, result.processedCount)
            assertNull(result.nextAttemptAtMillis)
            val transfer = requireNotNull(database.mediaTransferDao().loadMediaTransfer(photo.transferId))
            assertEquals(MediaTransferStatus.QUEUED.wireKey, transfer.status)
            assertEquals(0, transfer.attemptCount)
            assertEquals(0, resumptions)
            assertTrue(uploaded.isEmpty())
        }
        suspend fun verifyResumedUpload() {
            if (photo == null) return
            assertEquals(1, resumptions)
            if (includeHistory) {
                val previous = guest.copy(apiBaseUrl = "https://api.flashcards-open-source-app.com/v1")
                environment.guestAiSessionStore.saveSession(workspace, previous)
            }
            val front = requireNotNull(serverCard).getString("frontText")
            val id = managedMediaAssetIdsReferencedByCardText(front, "Answer").single()
            assertTrue(id != photo.mediaAssetId)
            assertEquals(1, uploads.runDueUploads().processedCount)
            assertEquals(listOf(id), uploaded)
            assertEquals(MediaTransferStatus.SUCCEEDED.wireKey, database.mediaTransferDao().loadMediaTransfer(photo.transferId)?.status)
        }
        suspend fun restartAndSync() {
            val runtime = environment.createRestartedCloudAccountRuntime(remote)
            runtime.syncLocalStore.bindBootstrapMediaUploads { resumptions++ }
            val preferences = runtime.cloudPreferencesStore
            runCloudSyncCore(
                preferences.currentCloudSettings(), workspace, session,
                "1.0.0", remote, preferences, runtime.syncLocalStore, CloudWorkspaceForkRecoveryMode.DISABLED
            )
        }
        verifyHeldUpload()
        for ((_, code) in guideFailures) {
            val held = runCatching { restartAndSync() }.exceptionOrNull()
            assertTrue(held is GuestCardChangesPendingException && (held.cause as CloudRemoteException).errorCode == code)
            val state = requireNotNull(database.syncStateDao().loadSyncState(workspace))
            assertTrue(state.hasHydratedHotState && state.pendingReviewHistoryImport)
            assertEquals(BootstrapUpload.Local, environment.createSyncLocalStore().bootstrapUpload(scope))
            verifyHeldUpload()
        }
        if (deferred) {
            val state = requireNotNull(database.syncStateDao().loadSyncState(workspace))
            database.syncStateDao().insertSyncState(state.copy(lastSyncCursor = "42"))
            serverCard = JSONObject(graded.toString()).put("cardId", UUID.randomUUID().toString())
            val unrelated = runCatching { restartAndSync() }.exceptionOrNull()
            assertTrue(unrelated is IllegalStateException && unrelated.message.orEmpty().contains("No matching upload"))
            assertTrue(base.pushBodies.isEmpty())
            verifyHeldUpload()
            serverCard = null
        }
        val first = runCatching { restartAndSync() }.exceptionOrNull()
        if (deferred) {
            assertTrue(first is IOException && first.message == "Create request dropped")
        } else {
            assertTrue(first is CloudRemoteException && first.message.orEmpty().contains("No matching acknowledgment"))
        }
        assertTrue(base.importReviewHistoryBodies.isEmpty())
        val lost = runCatching { restartAndSync() }.exceptionOrNull()
        assertTrue(lost is IOException && lost.message == "Lost create response")
        verifyHeldUpload()
        assertTrue(requireNotNull(database.syncStateDao().loadSyncState(workspace)).pendingReviewHistoryImport)

        environment.guestAiSessionStore.clearMatchingSession(guest)
        val recovery = CloudCredentialRecoveryState(
            CloudCredentialRecoveryReason.GUEST_SESSION_MISSING, CloudAccountState.GUEST,
            installation, guest.userId, workspace, workspace, null, guest.configurationMode, guest.apiBaseUrl, 600L
        )
        val blocked = runCatching {
            environment.createRestartedCloudAccountRuntime(remote).syncLocalStore.verifyMissingGuestReviewSource(recovery, null)
        }.exceptionOrNull()
        assertTrue(blocked is IllegalStateException && blocked.message.orEmpty().contains("pending upload"))
        environment.guestAiSessionStore.saveSession(null, guest)

        val committed = requireNotNull(serverCard)
        for ((key, value) in listOf("lastOperationId" to grade, "lastModifiedByReplicaId" to UUID.randomUUID().toString())) {
            serverCard = JSONObject(committed.toString()).put(key, value)
            val failure = runCatching { restartAndSync() }.exceptionOrNull()
            assertTrue(failure is IllegalStateException && failure.message.orEmpty().contains("does not match"))
        }
        assertEquals(2, base.pushBodies.size)
        assertTrue(base.importReviewHistoryBodies.isEmpty())
        assertEquals(listOf(create, grade), environment.createSyncLocalStore().loadOutboxEntries(workspace).map { it.operationId })

        if (deferred) {
            serverCard = null
            val duplicate = runCatching { restartAndSync() }.exceptionOrNull()
            assertTrue(duplicate is IllegalStateException && duplicate.message.orEmpty().contains("Cannot confirm"))
            assertTrue(environment.createSyncLocalStore().bootstrapUpload(scope) is BootstrapUpload.Dispatched)
            assertTrue(base.importReviewHistoryBodies.isEmpty())
        }
        verifyHeldUpload()
        serverCard = committed
        if (deferred && includeHistory) {
            val dropped = runCatching { restartAndSync() }.exceptionOrNull()
            assertTrue(dropped is IOException && dropped.message == "History request dropped")
            val runtime = environment.createRestartedCloudAccountRuntime(remote)
            assertEquals(BootstrapUpload.Acknowledged, runtime.syncLocalStore.bootstrapUpload(scope))
            verifyResumedUpload()
            assertEquals(1, requireNotNull(database.cardDao().loadCard(pending.cardId)).reps)
            assertEquals("42", requireNotNull(database.syncStateDao().loadSyncState(workspace)).lastSyncCursor)
            val probes = base.bootstrapPullBodies.size
            val preferences = runtime.cloudPreferencesStore
            drainSourceCardReplay(
                preferences.currentCloudSettings(), workspace, session, "1.0.0", remote, preferences, runtime.syncLocalStore
            )
            assertEquals(42L, base.pullBodies.last().getLong("afterHotChangeId"))
            restartAndSync()
            assertEquals(probes, base.bootstrapPullBodies.size)
        } else {
            restartAndSync()
            verifyResumedUpload()
        }
        assertEquals(if (photo == null) 0 else 1, resumptions)
        if (photo != null) {
            assertEquals(0, uploads.runDueUploads().processedCount)
            assertEquals(1, uploaded.size)
        }
        assertTrue(base.bootstrapPushBodies.isEmpty())
        if (includeHistory) {
            val history = base.importReviewHistoryBodies.single().getJSONArray("reviewEvents")
            assertEquals(1, history.length())
            assertEquals(historical.reviewLogId, history.getJSONObject(0).getString("reviewEventId"))
        } else {
            assertTrue(base.importReviewHistoryBodies.isEmpty())
        }
        val personal = database.studyDao().personalReviewsForFork(workspace).single()
        assertEquals(grade, personal.actionId)
        assertTrue(personal.dispatched)
        val expectedPushCount = when {
            !deferred -> 4
            includeHistory -> 6
            else -> 5
        }
        assertEquals(expectedPushCount, base.pushBodies.size)
        assertEquals(0, database.outboxDao().countOutboxEntriesForWorkspace(workspace))
        assertEquals(1, requireNotNull(database.cardDao().loadCard(pending.cardId)).reps)
        assertEquals(false, requireNotNull(database.syncStateDao().loadSyncState(workspace)).pendingReviewHistoryImport)
    }

    @Test
    fun onlyProvenOfflinePracticeCanMoveAfterGuestActivation() = runBlocking {
        val source = environment.requireLocalWorkspaceId()
        val card = environment.seedWorkspaceData(source)
        val preferences = environment.cloudPreferencesStore
        val host = preferences.currentServerConfiguration().apiBaseUrl
        val local = reviewModeOwnerKey(preferences.currentCloudSettings(), host)
        val store = environment.createSyncLocalStore()
        val attempt = "38a0b856-aefc-40e9-a0ee-88d95575bb14"
        assertTrue(store.savePracticeAnswer(PracticeAnswerEntity(
            local, source, attempt, card, "13b2e715-0975-44bc-87b4-9d79c94ce4e2", 2, 500L,
            "UTC", "1970-01-01", null, null, null, 60, false
        )))
        val outbox = environment.database.outboxDao()
        suspend fun removeProvenance(workspace: String, owner: String) {
            val row = outbox.loadPersonalOutbox(workspace, reviewScopeMarker(owner)).single()
            assertEquals(0, row.attemptCount)
            val payload = JSONObject(row.payloadJson)
            assertEquals(false, payload.remove(studyDispatchKey))
            outbox.updateOutboxPayload(row.outboxEntryId, payload.toString())
        }

        removeProvenance(source, local)
        val guest = restoreOfflineGuest(source)
        val owner = reviewModeOwnerKey(preferences.currentCloudSettings(), host)
        val workspace = guest.workspaceId
        val saved = requireNotNull(environment.database.reviewModeDao().loadPracticeAnswer(owner, workspace, attempt))
        assertEquals(environment.database.cardDao().loadCards(workspace).single().cardId, saved.cardId)
        val settings = preferences.currentCloudSettings()
        val recovery = CloudCredentialRecoveryState(
            CloudCredentialRecoveryReason.GUEST_SESSION_MISSING, CloudAccountState.GUEST,
            settings.installationId, guest.userId, workspace, workspace, null, guest.configurationMode, host, 600L
        )
        store.verifyMissingGuestReviewSource(recovery, retainedId = null)

        // Same pending row on a legacy cloud client, killed after sending but before recording a receipt.
        removeProvenance(workspace, owner)
        preferences.updateCloudSettings(CloudAccountState.GUEST, null, null, null, workspace)
        val failure = runCatching {
            environment.resetCoordinator.preserveUnverifiedGuestTransfer(guest, null, store)
        }.exceptionOrNull()
        assertTrue(failure is IllegalStateException && failure.message.orEmpty().contains(attempt))
        assertEquals(guest, environment.guestAiSessionStore.loadAnySession(preferences.currentServerConfiguration()))
        assertNull(preferences.loadCloudCredentialRecoveryState())

        preferences.updateCloudSettings(CloudAccountState.GUEST, guest.userId, workspace, null, workspace)
        environment.guestAiSessionStore.clearMatchingSession(guest)
        val remote = FakeCloudRemoteGateway.standard()
        environment.createCloudGuestSessionCoordinator(remote).reconcilePersistedCloudState()
        val repository = environment.createCloudAccountRepository(remote)
        val context = repository.prepareVerifiedSignIn(createStoredCloudCredentials(Long.MAX_VALUE))
        val blocked = runCatching {
            repository.completeCloudLink(context, CloudWorkspaceLinkSelection.CreateNew(name = null))
        }.exceptionOrNull()
        assertTrue(blocked is IllegalStateException && blocked.message.orEmpty().contains(attempt))
        assertEquals(0, remote.createWorkspaceCalls)
        assertEquals(saved, environment.database.reviewModeDao().loadPracticeAnswer(owner, workspace, attempt))
    }

    @Test
    fun completeCloudLinkGuestLocalRecoveryCreatesWorkspaceAndUploadsLocalData() = runBlocking {
        val localWorkspaceId = environment.requireLocalWorkspaceId()
        val cardId = environment.seedWorkspaceData(workspaceId = localWorkspaceId)
        val syncLocalStore = environment.createSyncLocalStore()
        val localCard = requireNotNull(environment.database.cardDao().loadCard(cardId = cardId)) {
            "Seeded card is required for guest local recovery."
        }
        syncLocalStore.enqueueCardUpsert(
            card = localCard,
            tags = emptyList(),
            affectsReviewSchedule = true
        )
        val guest = restoreOfflineGuest(localWorkspaceId)
        environment.guestAiSessionStore.clearMatchingSession(guest)
        environment.createCloudGuestSessionCoordinator(FakeCloudRemoteGateway.standard()).reconcilePersistedCloudState()
        val remoteGateway = FakeCloudRemoteGateway.forBootstrapPushScenario(
            bootstrapRemoteIsEmptyResponses = listOf(true),
            bootstrapPushErrors = emptyList()
        )
        val repository = environment.createCloudAccountRepository(remoteGateway = remoteGateway)
        val linkContext = repository.prepareVerifiedSignIn(
            credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)
        )

        assertEquals(CloudWorkspacePostAuthRoute.GUEST_LOCAL_RECOVERY, linkContext.postAuthRoute)
        assertEquals("user-1", linkContext.userId)
        assertNull(linkContext.guestUpgradeMode)
        assertEquals(0, remoteGateway.prepareGuestUpgradeCalls)
        val selectedWorkspace = repository.completeCloudLink(
            linkContext = linkContext,
            selection = CloudWorkspaceLinkSelection.CreateNew(name = null)
        )

        val createdWorkspaceId = remoteGateway.createdWorkspaceId
        assertEquals(createdWorkspaceId, selectedWorkspace.workspaceId)
        assertEquals(0, remoteGateway.selectWorkspaceCalls)
        assertEquals(1, remoteGateway.createWorkspaceCalls)
        assertEquals(0, remoteGateway.completeGuestUpgradeCalls)
        assertEquals(listOf(createdWorkspaceId, createdWorkspaceId), remoteGateway.bootstrapPullWorkspaceIds)
        assertEquals(true, remoteGateway.bootstrapPushBodies.single().getJSONArray("entries").length() > 0)
        assertEquals(1, remoteGateway.importReviewHistoryBodies.single().getJSONArray("reviewEvents").length())
        assertEquals(1, remoteGateway.pushBodies.single().getJSONArray("operations").length())
        assertNotNull(environment.cloudPreferencesStore.loadCredentials())
        assertNull(environment.cloudPreferencesStore.loadCloudCredentialRecoveryState())
        assertEquals(CloudAccountState.LINKED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(createdWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertEquals(createdWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().linkedWorkspaceId)
        assertEquals(1, environment.database.workspaceDao().countWorkspaces())
        assertEquals(createdWorkspaceId, environment.database.workspaceDao().loadAnyWorkspace()?.workspaceId)
        val recoveredCards = environment.database.cardDao().loadCards(workspaceId = createdWorkspaceId)
        assertEquals(1, recoveredCards.count())
        assertEquals("Question", recoveredCards.single().frontText)
        assertEquals("Answer", recoveredCards.single().backText)
        assertEquals(1, environment.database.reviewLogDao().countReviewLogs(workspaceId = createdWorkspaceId))
        assertEquals(0, environment.database.outboxDao().countOutboxEntries())
    }

    @Test
    fun cloudLinkRejectsExistingWorkspaceBeforeGuestRecoverySideEffects() = runBlocking {
        val localWorkspaceId = environment.requireLocalWorkspaceId()
        val installationId = environment.cloudPreferencesStore.currentCloudSettings().installationId
        val cardId = environment.seedWorkspaceData(workspaceId = localWorkspaceId)
        val remoteWorkspaceId = "workspace-remote"
        val recoveryState = CloudCredentialRecoveryState(
            reason = CloudCredentialRecoveryReason.GUEST_SESSION_MISSING,
            previousCloudState = CloudAccountState.GUEST,
            installationId = installationId,
            linkedUserId = "guest-user",
            linkedWorkspaceId = localWorkspaceId,
            activeWorkspaceId = localWorkspaceId,
            linkedEmail = null,
            configurationMode = CloudServiceConfigurationMode.OFFICIAL,
            apiBaseUrl = "https://api.flashcards-open-source-app.com/v1",
            detectedAtMillis = 500L
        )
        val remoteGateway = FakeCloudRemoteGateway.forBootstrapPushScenario(
            bootstrapRemoteIsEmptyResponses = listOf(true),
            bootstrapPushErrors = emptyList()
        )
        val repository = environment.createCloudAccountRepository(remoteGateway = remoteGateway)
        environment.cloudPreferencesStore.saveCloudCredentialRecoveryState(recoveryState = recoveryState)
        val linkContext = repository.prepareVerifiedSignIn(
            credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)
        )

        try {
            repository.completeCloudLink(
                linkContext = linkContext,
                selection = CloudWorkspaceLinkSelection.Existing(workspaceId = remoteWorkspaceId)
            )
            throw AssertionError("Expected guest local recovery to reject an existing workspace.")
        } catch (error: CloudCredentialRecoveryRequiredException) {
            assertEquals(recoveryState, error.recoveryState)
        }

        assertEquals(0, remoteGateway.selectWorkspaceCalls)
        assertEquals(0, remoteGateway.createWorkspaceCalls)
        assertEquals(emptyList<String>(), remoteGateway.bootstrapPullWorkspaceIds)
        assertNull(environment.cloudPreferencesStore.loadCredentials())
        assertEquals(recoveryState, environment.cloudPreferencesStore.loadCloudCredentialRecoveryState())
        assertEquals(CloudAccountState.DISCONNECTED, environment.cloudPreferencesStore.currentCloudSettings().cloudState)
        assertEquals(localWorkspaceId, environment.cloudPreferencesStore.currentCloudSettings().activeWorkspaceId)
        assertEquals(1, environment.database.workspaceDao().countWorkspaces())
        assertEquals(localWorkspaceId, environment.database.workspaceDao().loadAnyWorkspace()?.workspaceId)
        assertEquals(1, environment.database.cardDao().loadCards(workspaceId = localWorkspaceId).count())
        assertEquals(cardId, environment.database.cardDao().loadCards(workspaceId = localWorkspaceId).single().cardId)
    }
}
