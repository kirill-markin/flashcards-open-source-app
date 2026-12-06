package com.flashcardsopensourceapp.data.local.repository.cloudsync.guest

import androidx.room.withTransaction
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.cloud.CardAdditionGuidePreference
import com.flashcardsopensourceapp.data.local.cloud.OfflineCardAdditionGuideIntent
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemotePullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteSyncChange
import com.flashcardsopensourceapp.data.local.cloud.wire.buildCardBootstrapEntryJson
import com.flashcardsopensourceapp.data.local.cloud.wire.toCardSummary
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cards.CardImportText
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.sync.FirstCardAdditionReset
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferencesUpdate
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.repository.GuestCardChangesPendingException
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudSyncSession
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.CloudWorkspaceForkRecoveryMode
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.runCloudSyncCore
import com.flashcardsopensourceapp.data.local.repository.cards.LocalCardsRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredGuestAiSession
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEvent
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncOutcome
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncSource
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class GuestCardAdditionGuideActivationTest {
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
    fun resetBeforeGuestBindingRetriesIdenticalIntentBeforeReplayAndTransfer() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val preferences = environment.cloudPreferencesStore
        val cards = LocalCardsRepository(environment.database, preferences, environment.createSyncLocalStore())
        cards.importSpreadsheetCards(workspaceId, listOf(CardImportText("Old card", "Answer")), emptyList())
        val originalCutoff = Instant.ofEpochMilli(System.currentTimeMillis())
        preferences.setFirstCardAdditionExplicitly(preferences.firstCardAdditionOwner(), false, originalCutoff.toEpochMilli())
        // Completion from a queued create may be shown locally but must never become the adoption payload.
        cards.importSpreadsheetCards(workspaceId, listOf(CardImportText("New card", "Answer")), emptyList())
        val guest = bindGuest(workspaceId)
        val base = FakeCloudRemoteGateway.forBootstrapPushScenario(listOf(true), emptyList())
        val requests = mutableListOf<OfflineCardAdditionGuideIntent>()
        val failures = listOf(409 to "GUEST_CARD_ADDITION_ONBOARDING_BUSY", 400 to "GUEST_CARD_ADDITION_ONBOARDING_CLOCK_SKEW")
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun initializeGuestCardAdditionGuide(
                apiBaseUrl: String, guestToken: String, intent: OfflineCardAdditionGuideIntent
            ): CardAdditionGuidePreference {
                assertEquals(guest.apiBaseUrl, apiBaseUrl)
                assertEquals(guest.guestToken, guestToken)
                assertTrue(base.syncRequestEvents.isEmpty())
                requests += intent
                val failure = failures.getOrNull(requests.lastIndex)
                if (failure != null) {
                    throw CloudRemoteException(failure.second, failure.first, null, failure.second, null, null, false)
                }
                return CardAdditionGuidePreference(false, FirstCardAdditionReset(originalCutoff))
            }
        }

        for ((index, failure) in failures.withIndex()) {
            val runtime = environment.createRestartedCloudAccountRuntime(gateway)
            try {
                drainGuestWorkspaceBeforeUpgrade(
                    runtime.cloudPreferencesStore, gateway, runtime.syncLocalStore, "1.0.0",
                    preferences.currentServerConfiguration(), guest
                )
                throw AssertionError("Expected guest guide initialization to fail")
            } catch (error: IllegalStateException) {
                val cause = error.cause as CloudRemoteException
                assertEquals(failure.second, cause.errorCode)
            }
            assertEquals(index + 1, requests.size)
            assertTrue(base.syncRequestEvents.isEmpty())
            assertEquals(2, environment.database.outboxDao().countOutboxEntriesForWorkspace(workspaceId))
        }

        val restarted = environment.createRestartedCloudAccountRuntime(gateway)
        drainGuestWorkspaceBeforeUpgrade(
            restarted.cloudPreferencesStore, gateway, restarted.syncLocalStore, "1.0.0",
            preferences.currentServerConfiguration(), guest
        )
        assertEquals(List(3) { OfflineCardAdditionGuideIntent(false, originalCutoff) }, requests)
        assertEquals(0, environment.database.outboxDao().countOutboxEntriesForWorkspace(workspaceId))
        assertTrue(base.syncRequestEvents.contains("bootstrap_push"))
        val account = requireNotNull(restarted.cloudPreferencesStore.firstCardAdditionAccount(guest.apiBaseUrl, guest.userId))
        assertEquals(null, restarted.cloudPreferencesStore.offlineCardAdditionGuideIntent(account))
    }

    @Test
    fun clockSkewDuringHydratedSyncDoesNotBlockAnIndependentEditOrReview() = runBlocking {
        verifyDeferredActivation(bootstrap = false, hasDependentCreate = false)
    }

    @Test
    fun clockSkewDuringHydratedSyncDefersOnlyTheOwnedCardChain() = runBlocking {
        verifyDeferredActivation(bootstrap = false, hasDependentCreate = true)
    }

    @Test
    fun clockSkewDuringBootstrapDoesNotBlockAnIndependentSnapshotOrReview() = runBlocking {
        verifyDeferredActivation(bootstrap = true, hasDependentCreate = false)
    }

    @Test
    fun clockSkewDuringBootstrapOmitsTheDependentSnapshotAndReviewHistory() = runBlocking {
        verifyDeferredActivation(bootstrap = true, hasDependentCreate = true)
    }

    private suspend fun verifyDeferredActivation(bootstrap: Boolean, hasDependentCreate: Boolean) = coroutineScope {
        val workspaceId = environment.requireLocalWorkspaceId()
        val preferences = environment.cloudPreferencesStore
        val syncLocalStore = environment.createSyncLocalStore()
        val cards = LocalCardsRepository(environment.database, preferences, syncLocalStore)
        val oldCardId = environment.seedWorkspaceData(workspaceId)
        val cutoff = Instant.parse("2026-12-02T18:00:00Z")
        preferences.setFirstCardAdditionExplicitly(preferences.firstCardAdditionOwner(), false, cutoff.toEpochMilli())
        // Creation precedes the guest bind, so it is owned by the adopted installation identity.
        val dependentCardId = if (hasDependentCreate) {
            cards.createCard(CardDraft("Deferred card", "Answer", emptyList()))
            environment.database.cardDao().loadCards(workspaceId).single { it.frontText == "Deferred card" }.cardId
        } else null
        val guest = bindGuest(workspaceId)
        preferences.saveFirstReviewOnboardingCompletedForOwner(true, preferences.firstReviewOnboardingOwner())
        val previousSuccess = 101L
        environment.database.syncStateDao().insertSyncState(syncLocalStore.ensureSyncState(workspaceId).copy(
            hasHydratedHotState = !bootstrap,
            hasHydratedReviewHistory = !bootstrap,
            lastSuccessfulSyncAtMillis = previousSuccess
        ))

        cards.updateCard(oldCardId, CardDraft("Independent edit", "Answer", emptyList()), emptyList())
        val seedReview = environment.database.reviewLogDao().loadReviewLogs().single()
        environment.database.withTransaction {
            for ((id, cardId) in listOf("independent-review" to oldCardId, "dependent-review" to dependentCardId)) {
                if (cardId == null) continue
                val review = seedReview.copy(reviewLogId = id, clientEventId = id, cardId = cardId)
                environment.database.reviewLogDao().insertReviewLog(review)
                syncLocalStore.enqueueReviewEventAppend(review)
            }
        }
        val requests = mutableListOf<OfflineCardAdditionGuideIntent>()
        val firstReviewEdits = mutableListOf<Boolean?>()
        val base = FakeCloudRemoteGateway.forBootstrapPushScenario(listOf(bootstrap), emptyList())
        val oldCard = requireNotNull(environment.database.cardDao().observeCardWithRelations(oldCardId).first())
        val remoteCard = toCardSummary(oldCard).copy(cardId = "remote-card", frontText = "Pulled card")
        val remoteChange = RemoteSyncChange(
            42L, SyncEntityType.CARD, remoteCard.cardId, "upsert",
            buildCardBootstrapEntryJson(remoteCard, "remote-op").getJSONObject("payload")
        )
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun initializeGuestCardAdditionGuide(
                apiBaseUrl: String, guestToken: String, intent: OfflineCardAdditionGuideIntent
            ): CardAdditionGuidePreference {
                requests += intent
                val (status, code) = when (requests.size) {
                    1 -> 400 to "GUEST_CARD_ADDITION_ONBOARDING_CLOCK_SKEW"
                    2 -> 409 to "GUEST_CARD_ADDITION_ONBOARDING_BUSY"
                    3 -> if (hasDependentCreate) throw CancellationException("Guest setup retry cancelled")
                        else return CardAdditionGuidePreference(false, FirstCardAdditionReset(cutoff))
                    else -> return CardAdditionGuidePreference(false, FirstCardAdditionReset(cutoff))
                }
                throw CloudRemoteException(code, status, null, code, null, null, false)
            }

            override suspend fun pull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemotePullResponse {
                base.pull(apiBaseUrl, authorizationHeader, workspaceId, body)
                val changes = if (body.getLong("afterHotChangeId") < 42) listOf(remoteChange) else emptyList()
                return RemotePullResponse(changes, 42L, false, null)
            }

            override suspend fun updateAccountPreferences(
                apiBaseUrl: String, authorizationHeader: String, update: AccountPreferencesUpdate
            ): AccountPreferences {
                firstReviewEdits += update.firstReviewOnboardingCompleted
                assertEquals(null, update.firstCardAdditionOnboardingCompleted)
                return base.updateAccountPreferences(apiBaseUrl, authorizationHeader, update)
            }
        }
        val sync = environment.createSyncRepository(gateway)
        val completion = async(start = CoroutineStart.UNDISPATCHED) {
            withTimeout(5_000) { sync.observeAutoSyncEvents().filterIsInstance<AutoSyncEvent.Completed>().first() }
        }
        try {
            sync.runAutoSync(AutoSyncRequest("deferred", AutoSyncSource.APP_FOREGROUND, 100L, false, false))
            assertFalse("Sync returned success while it held guest writes", hasDependentCreate)
        } catch (error: GuestCardChangesPendingException) {
            assertTrue(hasDependentCreate)
            assertTrue(error.message.orEmpty().contains("device clock"))
        }
        val outcome = completion.await().completion.outcome
        val status = sync.observeSyncStatus().first()
        if (hasDependentCreate) {
            assertTrue(outcome is AutoSyncOutcome.Failed)
            assertTrue(status.status is SyncStatus.Failed)
            assertEquals(previousSuccess, status.lastSuccessfulSyncAtMillis)
            assertTrue(status.lastErrorMessage.contains("changes are still pending"))
        } else {
            assertEquals(AutoSyncOutcome.Succeeded, outcome)
            assertTrue(requireNotNull(status.lastSuccessfulSyncAtMillis) > previousSuccess)
        }
        assertEquals("Pulled card", environment.database.cardDao().loadCard(remoteCard.cardId)?.frontText)
        assertEquals(listOf(true), firstReviewEdits)
        val pushed = base.pushBodies.single().getJSONArray("operations").toString()
        assertTrue(pushed.contains("Independent edit"))
        assertTrue(pushed.contains("\"independent-review\""))
        assertFalse(pushed.contains("Deferred card"))
        assertFalse(pushed.contains("\"dependent-review\""))
        assertTrue("pull" in base.syncRequestEvents && "pull_review_history" in base.syncRequestEvents)
        assertEquals(bootstrap, base.bootstrapPushBodies.isNotEmpty())
        if (bootstrap) {
            val snapshot = base.bootstrapPushBodies.single().toString()
            assertTrue(snapshot.contains("Independent edit"))
            assertFalse(snapshot.contains("Deferred card"))
            assertFalse(base.importReviewHistoryBodies.single().toString().contains("\"dependent-review\""))
        }
        val restarted = environment.createRestartedCloudAccountRuntime(gateway)
        val restartedPrefs = restarted.cloudPreferencesStore
        val account = requireNotNull(restartedPrefs.firstCardAdditionAccount(guest.apiBaseUrl, guest.userId))
        val expected = OfflineCardAdditionGuideIntent(false, cutoff)
        assertEquals(expected, restartedPrefs.offlineCardAdditionGuideIntent(account))
        try {
            runCloudSyncCore(
                restartedPrefs.currentCloudSettings(), workspaceId,
                CloudSyncSession(guest.apiBaseUrl, "Guest ${guest.guestToken}", guest.userId), "1.0.0",
                gateway, restartedPrefs, restarted.syncLocalStore, CloudWorkspaceForkRecoveryMode.ENABLED
            )
            assertFalse("Core returned success while it held guest writes", hasDependentCreate)
        } catch (error: GuestCardChangesPendingException) {
            assertTrue(hasDependentCreate)
            assertTrue(error.message.orEmpty().contains("guest setup"))
            val persisted = restarted.syncLocalStore.ensureSyncState(workspaceId)
            assertEquals(previousSuccess, persisted.lastSuccessfulSyncAtMillis)
            assertEquals(error.message, persisted.lastSyncError)
        }
        val outbox = environment.database.outboxDao()
        assertEquals(if (hasDependentCreate) 2 else 0, outbox.countOutboxEntriesForWorkspace(workspaceId))

        if (hasDependentCreate) {
            try {
                sync.syncNow()
                throw AssertionError("Expected guest setup retry to be cancelled")
            } catch (error: CancellationException) {
                val statusAfterCancellation = sync.observeSyncStatus().first()
                assertEquals(previousSuccess, statusAfterCancellation.lastSuccessfulSyncAtMillis)
                assertTrue(statusAfterCancellation.lastErrorMessage.contains("guest setup"))
            }
        }
        sync.syncNow()
        assertEquals(List(if (hasDependentCreate) 4 else 3) { expected }, requests)
        assertEquals(0, outbox.countOutboxEntriesForWorkspace(workspaceId))
        val recovered = sync.observeSyncStatus().first()
        assertEquals(SyncStatus.Idle, recovered.status)
        assertEquals("", recovered.lastErrorMessage)
        assertTrue(requireNotNull(recovered.lastSuccessfulSyncAtMillis) > previousSuccess)
        if (hasDependentCreate) {
            val replay = base.pushBodies.last().getJSONArray("operations").toString()
            assertTrue(replay.contains("Deferred card") && replay.contains("dependent-review"))
        }
    }

    @Test
    fun grandfatheredIntentSurvivesBindingAndAnOmittedLegacyEndpoint() = runBlocking {
        val workspaceId = environment.requireLocalWorkspaceId()
        val preferences = environment.cloudPreferencesStore
        assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        val guest = bindGuest(workspaceId)
        val base = FakeCloudRemoteGateway.standard()
        val requests = mutableListOf<OfflineCardAdditionGuideIntent>()
        val gateway = object : CloudRemoteGateway by base {
            override suspend fun initializeGuestCardAdditionGuide(
                apiBaseUrl: String, guestToken: String, intent: OfflineCardAdditionGuideIntent
            ): CardAdditionGuidePreference? {
                requests += intent
                return null
            }
        }
        repeat(2) {
            val restarted = environment.createRestartedCloudAccountRuntime(gateway)
            drainGuestWorkspaceBeforeUpgrade(
                restarted.cloudPreferencesStore, gateway, restarted.syncLocalStore, "1.0.0",
                preferences.currentServerConfiguration(), guest
            )
            assertEquals(true, restarted.cloudPreferencesStore.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        }
        assertEquals(listOf(OfflineCardAdditionGuideIntent(true, null)), requests)
    }

    private suspend fun bindGuest(workspaceId: String): StoredGuestAiSession {
        val preferences = environment.cloudPreferencesStore
        val configuration = preferences.currentServerConfiguration()
        val guest = createStoredGuestAiSession(workspaceId, configuration.mode, configuration.apiBaseUrl, "guest-token", "guest-user")
        environment.guestAiSessionStore.saveSession(workspaceId, guest)
        preferences.updateCloudSettings(CloudAccountState.GUEST, guest.userId, workspaceId, null, workspaceId)
        return guest
    }
}
