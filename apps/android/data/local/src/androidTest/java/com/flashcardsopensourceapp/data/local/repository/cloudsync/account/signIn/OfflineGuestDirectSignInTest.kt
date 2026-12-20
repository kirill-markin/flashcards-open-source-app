package com.flashcardsopensourceapp.data.local.repository.cloudsync.account.signIn

import android.database.sqlite.SQLiteConstraintException
import com.flashcardsopensourceapp.core.observability.analytics.NoOpAnalytics
import android.graphics.Bitmap
import android.net.Uri
import androidx.room.Room
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.ai.remote.GuestCloudSessionCreator
import com.flashcardsopensourceapp.data.local.cloud.CardAdditionGuidePreference
import com.flashcardsopensourceapp.data.local.cloud.CloudCredentialStore
import com.flashcardsopensourceapp.data.local.cloud.OfflineCardAdditionGuideIntent
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.auth.CloudSocialAuthGateway
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapEntry
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPullResponse
import com.flashcardsopensourceapp.data.local.cloud.remote.sync.RemoteBootstrapPushResponse
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.model.ai.AiChatContentPart
import com.flashcardsopensourceapp.data.local.model.ai.AiChatGuestSignInPendingException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatMessage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatRole
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.ai.makeDefaultAiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.makeDefaultAiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSourceRecovery
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSourceRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAppleBrowserReturn
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAppleBrowserStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAuthMethods
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEmailAuthMethod
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEmailSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradePreparation
import com.flashcardsopensourceapp.data.local.model.cloud.CloudOtpChallenge
import com.flashcardsopensourceapp.data.local.model.cloud.CloudProviderSignInHint
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialAccountEndpoints
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialAuthEndpoints
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialCompletionContract
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialCredentialResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialEmailRelationship
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialLoginAttempt
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialLoginCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialLoginSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialNonce
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialProvider
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSocialProviderAvailability
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.cloudAppleReturnUri
import com.flashcardsopensourceapp.data.local.model.cloud.makeCustomCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetUploadSessionCreateRequest
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetUploadSessionCreateResponse
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetUploadSessionCreateStatus
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferStatus
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.media.buildMediaBlobCacheRelativePath
import com.flashcardsopensourceapp.data.local.model.media.managedMediaAssetIdsReferencedByCardText
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferencesUpdate
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.FirstCardAdditionReset
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.network.SignedPutUploader
import com.flashcardsopensourceapp.data.local.repository.cards.LocalCardsRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.LocalCloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.LocalCloudSocialSignInRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.CloudIdentityTestEnvironment
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.FakeCloudRemoteGateway
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createCloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createOtpChallenge
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredCloudCredentials
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createStoredGuestAiSession
import com.flashcardsopensourceapp.data.local.repository.media.LocalManagedMediaAuthoringRepository
import com.flashcardsopensourceapp.data.local.repository.media.LocalMediaUploadTransferRepository
import com.flashcardsopensourceapp.data.local.repository.media.ManagedMediaAuthoringResult
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.repository.review.CloudReviewMediaAssetDownloadUrlLoader
import com.flashcardsopensourceapp.data.local.repository.review.DownloadedReviewMediaAsset
import com.flashcardsopensourceapp.data.local.repository.review.LocalReviewRepository
import com.flashcardsopensourceapp.data.local.repository.review.ReviewMediaAssetDownloader
import com.flashcardsopensourceapp.data.local.repository.shared.SystemTimeProvider
import java.io.File
import java.io.IOException
import java.time.Instant
import java.util.Base64
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.RequestBody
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
class OfflineGuestDirectSignInTest {
    private lateinit var environment: CloudIdentityTestEnvironment
    private var persistentDatabaseName: String? = null
    private val preferences get() = environment.cloudPreferencesStore
    private val credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)

    @Before
    fun setUp() = runBlocking {
        environment = CloudIdentityTestEnvironment.create()
    }

    @After
    fun tearDown() {
        environment.close()
        persistentDatabaseName?.let { environment.context.deleteDatabase(it) }
    }

    @Test
    fun emailSignInReopensBeforeSelectionAndKeepsTheGrandfatheredDecision() = runBlocking {
        usePersistentDatabase()
        // The fixture opens a pre-existing workspace with no onboarding preferences.
        assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)

        val context = scenario.repository.verifyEmailCodeSession(
            createOtpChallenge("user@example.com"), "12345678", {}, { assertEquals(credentials, it.credentials) }
        )

        assertEquals(CloudGuestUpgradeMode.BOUND, context.guestUpgradeMode)
        assertEquals(scenario.guest.userId, context.userId)
        assertEquals(
            listOf("verify", "mint", "guest probe", "adopt", "bootstrap push", "prepare", "registered account"),
            scenario.requests
        )
        assertEquals(listOf(OfflineCardAdditionGuideIntent(true, null)), scenario.intents)
        assertFalse(requireNotNull(scenario.storedGuest()).isAnalyticsOnly)
        assertNull(preferences.loadCredentials())

        val beforeRestart = scenario.requests.toList()
        val preparation = requireNotNull(preferences.loadGuestUpgradePreparation())
        assertNull(preferences.loadPendingGuestUpgrade())
        assertEquals(credentials, preparation.credentials)
        assertEquals(scenario.guest, preparation.guestSession)
        reopenWithoutGuestProbe(scenario)
        assertEquals(beforeRestart, scenario.requests)

        val chat = environment.createAiChatRepository(scenario.remote)
        val chatFailure = runCatching { chat.loadCurrentBootstrap(workspaceId = scenario.guest.workspaceId, limit = 10) }
        assertTrue(chatFailure.exceptionOrNull() is AiChatGuestSignInPendingException)
        assertEquals(preparation, preferences.loadGuestUpgradePreparation())
        assertEquals(beforeRestart, scenario.requests)

        val resumed = requireNotNull(scenario.createSocialRepository().resumePendingEmailSignIn())
        assertEquals(context, resumed)
        assertEquals(beforeRestart + listOf("prepare", "registered account"), scenario.requests)

        val linked = scenario.repository.completeCloudLink(resumed, CloudWorkspaceLinkSelection.Existing(scenario.guest.workspaceId))
        assertEquals(scenario.guest.workspaceId, linked.workspaceId)
        assertEquals(CloudAccountState.LINKED, preferences.currentCloudSettings().cloudState)
        assertEquals(credentials, preferences.loadCredentials())
        assertNull(scenario.storedGuest())
        assertEquals(0, scenario.base.completeGuestUpgradeCalls)
        assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
    }

    @Test
    fun sessionRevokedDuringFirstWorkspaceSelectionKeepsLocalCardsAndRequiresFreshProof() = runBlocking {
        usePersistentDatabase()
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        val fresh = nativeTestCredentials("linked-method", "fresh-active-proof")
        val selection = CloudWorkspaceLinkSelection.Existing(scenario.guest.workspaceId)
        var rejectedSelections = 0
        val remote = object : CloudRemoteGateway by scenario.remote {
            override suspend fun selectWorkspace(apiBaseUrl: String, bearerToken: String, workspaceId: String): CloudWorkspaceSummary {
                assertEquals(selection.workspaceId, workspaceId)
                if (bearerToken == credentials.idToken) {
                    rejectedSelections++
                    throw CloudRemoteException("Session revoked.", 401, null, "SESSION_REVOKED", null, null, false)
                }
                assertEquals(fresh.idToken, bearerToken)
                return scenario.remote.selectWorkspace(apiBaseUrl, bearerToken, workspaceId)
            }

            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                if (authorizationHeader == "Bearer ${fresh.idToken}") {
                    return scenario.registeredAccount.copy(preferences = scenario.guestSnapshot.preferences)
                }
                return scenario.remote.fetchCloudAccount(apiBaseUrl, authorizationHeader)
            }
        }
        val account = scenario.createRepository(remote)
        val challenge = createOtpChallenge("user@example.com")
        val context = account.verifyEmailCodeSession(challenge, "12345678", {}, {})
        val createdAt = createManualCard("Offline edit while the first picker is open")
        val failure = runCatching { account.completeCloudLink(context, selection) }.exceptionOrNull()
        assertTrue(failure is BoundCloudSignInReauthenticationRequiredException)
        assertTrue(requireNotNull(preferences.loadPendingGuestUpgrade()).requiresReauthentication)
        assertFalse(requireNotNull(preferences.loadPendingGuestUpgrade()?.boundCloudLink).selectionReleased)
        assertNull(preferences.loadGuestUpgradePreparation())
        reopenWithBoundRecovery(remote)
        assertEquals(1, rejectedSelections)

        scenario.verifiedEmailCredentials = fresh
        val reopened = scenario.createRepository(remote)
        val restored = reopened.verifyEmailCodeSession(challenge, "12345678", {}, {})
        assertEquals(selection, restored.retainedGuestUpgradeSelection)
        assertEquals(listOf(selection.workspaceId), restored.workspaces.map { it.workspaceId })
        assertEquals(selection.workspaceId, reopened.completeCloudLink(restored, selection).workspaceId)
        assertEquals(fresh, preferences.loadCredentials())
        assertTrue(environment.database.cardDao().loadCards(scenario.guest.workspaceId).any {
            it.frontText == "Offline edit while the first picker is open" && it.createdAtMillis == createdAt.toEpochMilli()
        })
        assertEquals(1, rejectedSelections)
        assertEquals(1, scenario.base.selectWorkspaceCalls)
    }

    @Test
    fun confirmedMergeReopensAndSendsOriginalCutoffAndBothOriginalCreationTimes() = runBlocking {
        usePersistentDatabase()
        val earlier = createManualCard("Before reset")
        val cutoff = earlier.plusMillis(1)
        preferences.setFirstCardAdditionExplicitly(preferences.firstCardAdditionOwner(), false, cutoff.toEpochMilli())
        withTimeout(2_000) {
            while (System.currentTimeMillis() <= cutoff.toEpochMilli()) delay(1)
        }
        val later = createManualCard("After reset")
        val scenario = SignInScenario(CloudGuestUpgradeMode.MERGE_REQUIRED, supportsGuide = true)
        scenario.storeGuest(isAnalyticsOnly = true)

        val context = scenario.repository.prepareVerifiedSignIn(credentials)

        assertEquals(CloudGuestUpgradeMode.MERGE_REQUIRED, context.guestUpgradeMode)
        assertEquals(scenario.registeredAccount.userId, context.userId)
        assertEquals(listOf("guest probe", "adopt", "bootstrap push", "prepare", "registered account"), scenario.requests)
        assertEquals(listOf(OfflineCardAdditionGuideIntent(false, cutoff)), scenario.intents)
        assertEquals(setOf(earlier, later), scenario.provenCreationTimes)
        assertEquals(0, scenario.base.completeGuestUpgradeCalls)
        assertNull(preferences.loadCredentials())

        val beforeRestart = scenario.requests.toList()
        reopenWithoutGuestProbe(scenario)
        assertEquals(beforeRestart, scenario.requests)
        val resumed = requireNotNull(scenario.createSocialRepository().resumePendingEmailSignIn())
        assertEquals(context, resumed)
        assertEquals(beforeRestart + listOf("prepare", "registered account"), scenario.requests)
        // The account existed before preparation. Only an explicit merge can finish the handoff.
        assertEquals(0, scenario.base.completeGuestUpgradeCalls)
        assertEquals(CloudGuestUpgradeMode.MERGE_REQUIRED, resumed.guestUpgradeMode)
        assertTrue(resumed.userId != scenario.guest.userId)
        val destination = scenario.registeredAccount.workspaces.single().workspaceId
        val linked = scenario.repository.completeGuestUpgrade(
            resumed, CloudWorkspaceLinkSelection.Existing(destination), {}, {}
        )
        assertEquals(destination, linked.workspaceId)
        assertEquals(1, scenario.base.completeGuestUpgradeCalls)
        environment.awaitGuideRefreshes()
        assertEquals(false, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        val account = preferences.firstCardAdditionAccount(scenario.configuration.apiBaseUrl, context.userId)
        assertEquals(
            scenario.registeredAccount.preferences.firstCardAdditionOnboardingReset?.at,
            preferences.beginFirstCardAdditionRead(account)?.previousCutoff
        )
    }

    @Test
    fun socialSignInReopensAfterCommittedPrepareLosesItsResponse() = runBlocking {
        usePersistentDatabase()
        preferences.clearAccountPreferences()
        val createdAt = createManualCard("Offline manual create")
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        val social = LocalCloudSocialSignInRepository(
            preferences, googleSignInGateway(scenario.requests), scenario.remote, scenario.repository,
            environment.operationCoordinator
        )
        val attempt = social.beginGoogleLogin().localId
        social.submitGoogleCredential(attempt, "verified-by-fake")
        val failure = IllegalStateException("Prepare interrupted")
        scenario.loseNextPrepareResponse = failure

        assertEquals(failure, runCatching { social.prepareSignIn(attempt, {}, {}) }.exceptionOrNull())
        assertEquals(1, scenario.base.prepareGuestUpgradeCalls)
        val preparation = requireNotNull(preferences.loadGuestUpgradePreparation())
        assertTrue(preparation.readyToPrepare)
        assertNull(preparation.account)
        assertNull(preferences.loadPendingGuestUpgrade())
        assertEquals(attempt, preparation.socialAttemptId)
        assertEquals(credentials, preparation.credentials)
        assertEquals(scenario.guest, preparation.guestSession)
        assertEquals(scenario.guest.workspaceId, preparation.sourceWorkspaceId)
        assertEquals(preferences.currentCloudSettings().installationId, preparation.installationId)
        assertEquals(scenario.configuration, preparation.configuration)
        val beforeRestart = scenario.requests.toList()

        reopenWithoutGuestProbe(scenario)
        assertEquals(beforeRestart, scenario.requests)
        assertEquals(preparation, preferences.loadGuestUpgradePreparation())
        assertEquals(scenario.guest.workspaceId, environment.requireLocalWorkspaceId())
        assertTrue(environment.database.cardDao().loadCards(scenario.guest.workspaceId).any {
            it.frontText == "Offline manual create" && it.createdAtMillis == createdAt.toEpochMilli()
        })
        val restarted = scenario.createSocialRepository()
        assertEquals(attempt, restarted.resumePendingSignIn()?.localId)
        environment.guestAiSessionStore.saveSession(
            scenario.guest.workspaceId, scenario.guest.copy(guestToken = "different-guest-token")
        )
        assertTrue(runCatching { restarted.prepareSignIn(attempt, {}, {}) }.exceptionOrNull() is IllegalStateException)
        assertEquals(beforeRestart, scenario.requests)
        assertEquals(preparation, preferences.loadGuestUpgradePreparation())
        environment.guestAiSessionStore.saveSession(scenario.guest.workspaceId, scenario.guest)
        val later = createManualCard("Card created while linking was unresolved")
        assertEquals(CloudGuestUpgradeMode.BOUND, restarted.prepareSignIn(attempt, {}, {
            error("Committed prepare replay must use the original accepted session.")
        }).guestUpgradeMode)
        assertEquals(
            listOf("redeem", "mint", "guest probe", "bootstrap push", "prepare", "prepare", "registered account"),
            scenario.requests
        )
        assertEquals(setOf(createdAt), scenario.provenCreationTimes)
        assertTrue(scenario.intents.isEmpty())

        assertEquals(1, environment.database.outboxDao().countOutboxEntries())
        val linked = restarted.completeSignIn(attempt, CloudWorkspaceLinkSelection.Existing(scenario.guest.workspaceId), {}, {})
        assertEquals(scenario.guest.workspaceId, linked.workspaceId)
        assertEquals(CloudAccountState.LINKED, preferences.currentCloudSettings().cloudState)
        assertTrue(environment.database.cardDao().loadCards(linked.workspaceId).any {
            it.frontText == "Card created while linking was unresolved" && it.createdAtMillis == later.toEpochMilli()
        })
        assertNull(preferences.loadGuestUpgradePreparation())
    }

    @Test
    fun freshGoogleProofRecoversPreparationForTheSameCognitoAccount() = runBlocking {
        assertFreshProviderProofAfterPrepare(CloudSocialProvider.GOOGLE)
    }

    @Test
    fun freshAppleProofRecoversPreparationForTheSameCognitoAccount() = runBlocking {
        assertFreshProviderProofAfterPrepare(CloudSocialProvider.APPLE)
    }

    private suspend fun assertFreshProviderProofAfterPrepare(provider: CloudSocialProvider) {
        usePersistentDatabase()
        val cutoff = Instant.parse("2026-01-01T10:00:00.123Z")
        preferences.setFirstCardAdditionExplicitly(preferences.firstCardAdditionOwner(), false, cutoff.toEpochMilli())
        val createdAt = createManualCard("Card created before accepted sign-in")
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        val accepted = nativeTestCredentials("original-subject", "original-proof")
        scenario.verifiedEmailCredentials = accepted
        scenario.loseNextPrepareResponse = IllegalStateException("Response lost")
        val challenge = createOtpChallenge("user@example.com")
        assertEquals("Response lost", runCatching {
            scenario.repository.verifyEmailCodeSession(challenge, "12345678", {}, {})
        }.exceptionOrNull()?.message)

        val preparation = requireNotNull(preferences.loadGuestUpgradePreparation())
        preferences.saveGuestUpgradePreparation(preparation.copy(credentials = accepted.copy(idTokenExpiresAtMillis = 0)))
        val refreshed = nativeTestCredentials("original-subject", "fresh-proof")
        scenario.refreshRejection = CloudRemoteException("Refresh revoked.", 401, null, "REFRESH_TOKEN_FAILED", null, null, false)
        reopenWithoutGuestProbe(scenario)
        assertTrue(runCatching {
            scenario.createSocialRepository().resumePendingEmailSignIn()
        }.exceptionOrNull() is BoundCloudSignInReauthenticationRequiredException)
        val retained = requireNotNull(preferences.loadGuestUpgradePreparation())
        assertTrue(retained.requiresReauthentication)

        assertTrue(runCatching {
            scenario.repository.prepareVerifiedSignIn(refreshed)
        }.exceptionOrNull() is IllegalStateException)
        scenario.verifiedEmailCredentials = nativeTestCredentials("different-subject", "wrong-proof")
        assertTrue(runCatching {
            scenario.repository.verifyEmailCodeSession(challenge, "12345678", {}, {})
        }.exceptionOrNull() is IllegalStateException)
        assertEquals(retained, preferences.loadGuestUpgradePreparation())
        assertEquals(1, scenario.base.prepareGuestUpgradeCalls)
        assertEquals(0, scenario.requests.count { it == "registered account" })

        val social = LocalCloudSocialSignInRepository(
            preferences, nativeSignInGateway(scenario.requests, provider, refreshed), scenario.remote, scenario.repository,
            environment.operationCoordinator
        )
        val attempt = when (provider) {
            CloudSocialProvider.GOOGLE -> social.beginGoogleLogin().localId.also {
                social.submitGoogleCredential(it, "verified-by-fake")
            }
            CloudSocialProvider.APPLE -> social.beginAppleLogin().localId.also {
                assertEquals(it, social.acceptAppleBrowserReturn(
                    CloudAppleBrowserReturn(CloudAppleBrowserStatus.COMPLETED, "a".repeat(43))
                )?.localId)
            }
        }
        val context = social.prepareSignIn(attempt, {}, {})
        assertEquals(refreshed, context.credentials)
        assertEquals(scenario.guest.userId, context.userId)
        assertEquals(CloudGuestUpgradeMode.BOUND, context.guestUpgradeMode)
        assertTrue(preferences.shouldPauseGuestNetwork())
        assertEquals(2, scenario.base.prepareGuestUpgradeCalls)
        assertEquals(1, scenario.requests.count { it == "registered account" })
        assertEquals(listOf(OfflineCardAdditionGuideIntent(false, cutoff)), scenario.intents)
        assertEquals(setOf(createdAt), scenario.provenCreationTimes)
        assertEquals(scenario.guest.workspaceId, social.completeSignIn(
            attempt, CloudWorkspaceLinkSelection.Existing(scenario.guest.workspaceId), {}, {}
        ).workspaceId)
        val guide = preferences.firstCardAdditionAccount(scenario.configuration.apiBaseUrl, scenario.guest.userId)
        assertEquals(cutoff, preferences.beginFirstCardAdditionRead(guide)?.previousCutoff)
    }

    @Test
    fun mergeSignInReopensAfterRevokedCompletionAndReplaysTheCommittedSelection() = runBlocking {
        assertMergeReopensForSameAccountProof(expireBeforeReplay = false)
    }

    @Test
    fun mergeSignInReopensAfterTerminalRefreshWithoutReplayingTheRejectedBearer() = runBlocking {
        assertMergeReopensForSameAccountProof(expireBeforeReplay = true)
    }

    private suspend fun assertMergeReopensForSameAccountProof(expireBeforeReplay: Boolean) {
        usePersistentDatabase()
        val cardTitle = "Card from the guest before merge"
        val createdAt = createManualCard(cardTitle)
        val scenario = SignInScenario(CloudGuestUpgradeMode.MERGE_REQUIRED, supportsGuide = true)
        val originalCredentials = nativeTestCredentials("merge-subject", "original-merge-proof")
        val freshCredentials = nativeTestCredentials("linked-google-subject", "fresh-merge-proof")
        val foreignCredentials = nativeTestCredentials("other-subject", "foreign-merge-proof")
        scenario.verifiedEmailCredentials = originalCredentials
        val selection = CloudWorkspaceLinkSelection.CreateNew("Chosen workspace")
        var committed: CloudGuestUpgradeCompletion? = null
        var committedSelection: CloudGuestUpgradeSelection? = null
        var revokedReplays = 0
        var refreshes = 0
        var validReplays = 0
        var freshAccountReads = 0
        val remote = object : CloudRemoteGateway by scenario.remote {
            override suspend fun completeGuestUpgrade(
                apiBaseUrl: String, bearerToken: String, guestToken: String, selection: CloudGuestUpgradeSelection,
                guestWorkspaceSyncedAndOutboxDrained: Boolean, supportsDroppedEntities: Boolean
            ): CloudGuestUpgradeCompletion {
                assertTrue(guestWorkspaceSyncedAndOutboxDrained)
                assertTrue(supportsDroppedEntities)
                assertEquals(scenario.guest.guestToken, guestToken)
                if (committed == null) {
                    assertEquals(originalCredentials.idToken, bearerToken)
                    committedSelection = selection
                    committed = scenario.base.completeGuestUpgrade(
                        apiBaseUrl, bearerToken, guestToken, selection, guestWorkspaceSyncedAndOutboxDrained,
                        supportsDroppedEntities
                    )
                    throw CloudRemoteException("Response lost after completion.", 503, null, null, null, null, false)
                }
                assertEquals(committedSelection, selection)
                if (bearerToken == originalCredentials.idToken) {
                    revokedReplays++
                    throw CloudRemoteException("Registered session revoked.", 401, null, "SESSION_REVOKED", null, null, false)
                }
                assertEquals(freshCredentials.idToken, bearerToken)
                validReplays++
                return requireNotNull(committed)
            }

            override suspend fun refreshIdToken(refreshToken: String, authBaseUrl: String): Nothing {
                assertEquals(originalCredentials.refreshToken, refreshToken)
                refreshes++
                throw CloudRemoteException("Refresh revoked.", 401, null, "REFRESH_TOKEN_MISSING", null, null, false)
            }

            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                if (authorizationHeader == "Bearer ${foreignCredentials.idToken}") {
                    return scenario.registeredAccount.copy(userId = "wrong-account")
                }
                if (authorizationHeader == "Bearer ${freshCredentials.idToken}") {
                    freshAccountReads++
                    return scenario.registeredAccount.copy(workspaces = emptyList())
                }
                return scenario.remote.fetchCloudAccount(apiBaseUrl, authorizationHeader)
            }
        }

        fun socialRepository(credentials: StoredCloudCredentials) = LocalCloudSocialSignInRepository(
            preferences, nativeSignInGateway(scenario.requests, CloudSocialProvider.GOOGLE, credentials),
            remote, scenario.createRepository(remote), environment.operationCoordinator
        )

        val challenge = createOtpChallenge("user@example.com")
        val context = socialRepository(freshCredentials).verifyEmailCode(challenge, "12345678", {}, {})
        val source = environment.requireLocalWorkspaceId()
        assertEquals(503, (runCatching {
            scenario.createRepository(remote).completeGuestUpgrade(context, selection, {}, {})
        }.exceptionOrNull() as CloudRemoteException).statusCode)
        val selected = requireNotNull(preferences.loadPendingGuestUpgrade())
        assertEquals(selection, selected.selection)
        assertNull(selected.completion)

        val message = AiChatMessage(
            messageId = "guest-message",
            role = AiChatRole.USER,
            content = listOf(AiChatContentPart.Text("Previously saved guest message")),
            timestampMillis = createdAt.toEpochMilli(),
            isError = false,
            errorCode = null,
            isStopped = false,
            cursor = null,
            itemId = null,
            completedAtMillis = null
        )
        val history = makeDefaultAiChatPersistedState().copy(
            chatSessionId = "saved-guest-chat",
            messages = listOf(message)
        )
        val draft = makeDefaultAiChatDraftState().copy(draftMessage = "Previously saved guest draft")
        val guestChat = environment.createAiChatRepository(remote)
        guestChat.savePersistedState(workspaceId = source, state = history, importRequest = null)
        assertTrue(guestChat.saveDraftState(workspaceId = source, sessionId = history.chatSessionId, state = draft))
        val savedHistory = guestChat.loadPersistedState(workspaceId = source)
        assertEquals(history.chatSessionId, savedHistory.chatSessionId)
        val savedMessage = savedHistory.messages.single()
        assertEquals(message.messageId, savedMessage.messageId)
        assertEquals(message.content.single(), savedMessage.content.single())
        environment.closeRuntime()
        reopenActivationDatabase()

        val beforeChat = scenario.requests.toList()
        val beforeChatSettings = preferences.currentCloudSettings()
        val chat = environment.createAiChatRepository(remote)
        val chatFailure = runCatching { chat.loadCurrentBootstrap(workspaceId = source, limit = 10) }
        assertTrue(chatFailure.exceptionOrNull() is AiChatGuestSignInPendingException)
        assertEquals(0, revokedReplays)
        assertEquals(0, refreshes)
        assertEquals(selected, preferences.loadPendingGuestUpgrade())
        assertEquals(scenario.guest, scenario.storedGuest())
        assertEquals(beforeChatSettings, preferences.currentCloudSettings())
        assertNull(preferences.loadCredentials())
        assertEquals(beforeChat, scenario.requests)
        assertEquals(savedHistory, chat.loadPersistedState(workspaceId = source))
        assertEquals(draft, chat.loadDraftState(workspaceId = source, sessionId = history.chatSessionId))

        if (expireBeforeReplay) {
            preferences.savePendingGuestUpgrade(selected.copy(credentials = originalCredentials.copy(idTokenExpiresAtMillis = 0)))
        }

        repeat(2) {
            environment.closeRuntime()
            reopenActivationDatabase()
            environment.createCloudGuestSessionCoordinator(remote).reconcilePersistedCloudStateForStartup()
        }
        assertEquals(if (expireBeforeReplay) 0 else 1, revokedReplays)
        assertEquals(if (expireBeforeReplay) 1 else 0, refreshes)
        val suspended = requireNotNull(preferences.loadPendingGuestUpgrade())
        assertTrue(suspended.requiresReauthentication)
        val resumedChat = environment.createAiChatRepository(remote)
        val resumeFailure = runCatching { resumedChat.loadCurrentBootstrap(workspaceId = source, limit = 10) }
        assertTrue(resumeFailure.exceptionOrNull() is BoundCloudSignInReauthenticationRequiredException)
        assertEquals(suspended, preferences.loadPendingGuestUpgrade())
        assertEquals(beforeChat, scenario.requests)
        assertEquals(if (expireBeforeReplay) 0 else 1, revokedReplays)
        assertEquals(if (expireBeforeReplay) 1 else 0, refreshes)
        assertEquals(savedHistory, resumedChat.loadPersistedState(workspaceId = source))
        assertEquals(draft, resumedChat.loadDraftState(workspaceId = source, sessionId = history.chatSessionId))
        assertEquals(selection, suspended.selection)
        assertNull(suspended.completion)
        assertEquals(CloudAccountState.GUEST, preferences.currentCloudSettings().cloudState)
        assertEquals(source, environment.requireLocalWorkspaceId())
        assertEquals(createdAt.toEpochMilli(), environment.database.cardDao().loadCards(source).single {
            it.frontText == cardTitle
        }.createdAtMillis)
        assertTrue(runCatching { createManualCard("Blocked while merge outcome is ambiguous") }
            .exceptionOrNull() is IllegalStateException)
        assertEquals(0, environment.database.outboxDao().countOutboxEntries())
        val account = scenario.createRepository(remote)
        assertTrue(runCatching { account.completeGuestUpgrade(context, selection, {}, {}) }
            .exceptionOrNull() is BoundCloudSignInReauthenticationRequiredException)
        assertTrue(runCatching { socialRepository(freshCredentials).resumePendingEmailSignIn() }
            .exceptionOrNull() is BoundCloudSignInReauthenticationRequiredException)

        val foreignSignIn = socialRepository(foreignCredentials)
        val foreignAttempt = foreignSignIn.beginGoogleLogin().localId
        foreignSignIn.submitGoogleCredential(foreignAttempt, "verified-by-fake")
        assertTrue(runCatching { foreignSignIn.prepareSignIn(foreignAttempt, {}, {}) }
            .exceptionOrNull() is IllegalArgumentException)
        assertEquals(suspended, preferences.loadPendingGuestUpgrade())
        assertEquals(0, freshAccountReads)

        val freshSignIn = socialRepository(freshCredentials)
        val freshAttempt = freshSignIn.beginGoogleLogin().localId
        freshSignIn.submitGoogleCredential(freshAttempt, "verified-by-fake")
        val reconnected = freshSignIn.prepareSignIn(freshAttempt, {}, {})
        assertEquals(1, freshAccountReads)
        assertEquals(selection, reconnected.retainedGuestUpgradeSelection)
        assertEquals(freshCredentials, preferences.loadPendingGuestUpgrade()?.credentials)
        assertEquals(0, validReplays)

        environment.closeRuntime()
        reopenActivationDatabase()
        val restored = socialRepository(freshCredentials)
        assertEquals(selection, restored.restoreAcceptedSignIn(freshAttempt)?.workspaceSelection)
        assertTrue(runCatching {
            restored.completeSignIn(freshAttempt, CloudWorkspaceLinkSelection.CreateNew("Different workspace"), {}, {})
        }.exceptionOrNull() is IllegalArgumentException)
        val result = restored.completeSignIn(freshAttempt, selection, {}, {})
        assertEquals(requireNotNull(committed).workspace, result)
        assertEquals(result.workspaceId, environment.requireLocalWorkspaceId())
        assertEquals(freshCredentials, preferences.loadCredentials())
        assertEquals(1, validReplays)
        assertEquals(1, scenario.base.prepareGuestUpgradeCalls)
        assertEquals(1, scenario.base.completeGuestUpgradeCalls)
        assertEquals(0, scenario.base.createWorkspaceCalls)
        assertNull(preferences.loadPendingGuestUpgrade())
    }

    @Test
    fun revokedMergeHydrationResumesSavedCompletionWithFreshProofWithoutAnotherMerge() = runBlocking {
        usePersistentDatabase()
        createManualCard("Offline card merged before hydration")
        val scenario = SignInScenario(CloudGuestUpgradeMode.MERGE_REQUIRED, supportsGuide = true)
        val fresh = nativeTestCredentials("linked-merge-method", "fresh-hydration-proof")
        val selection = CloudWorkspaceLinkSelection.CreateNew("Confirmed merge destination")
        var rejectedHydrations = 0
        var freshHydrations = 0
        val remote = object : CloudRemoteGateway by scenario.remote {
            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse {
                if (authorizationHeader == "Bearer ${credentials.idToken}") {
                    val saved = requireNotNull(preferences.loadPendingGuestUpgrade()?.completion)
                    assertEquals(saved.workspace.workspaceId, workspaceId)
                    rejectedHydrations++
                    throw CloudRemoteException("Session revoked after merge.", 401, null, "SESSION_REVOKED", null, null, false)
                }
                if (authorizationHeader == "Bearer ${fresh.idToken}") freshHydrations++
                return scenario.remote.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                if (authorizationHeader == "Bearer ${fresh.idToken}") return scenario.registeredAccount
                return scenario.remote.fetchCloudAccount(apiBaseUrl, authorizationHeader)
            }
        }
        val account = scenario.createRepository(remote)
        val challenge = createOtpChallenge("user@example.com")
        val original = account.verifyEmailCodeSession(challenge, "12345678", {}, {})
        assertTrue(runCatching { account.completeGuestUpgrade(original, selection, {}, {}) }.exceptionOrNull()
            is BoundCloudSignInReauthenticationRequiredException)
        val pending = requireNotNull(preferences.loadPendingGuestUpgrade())
        val completion = requireNotNull(pending.completion)
        assertTrue(pending.requiresReauthentication)
        assertEquals(1, rejectedHydrations)
        assertEquals(1, scenario.base.completeGuestUpgradeCalls)

        reopenWithBoundRecovery(remote)
        assertEquals(pending, preferences.loadPendingGuestUpgrade())
        val linkedSettings = preferences.currentCloudSettings()
        val workspaceId = completion.workspace.workspaceId
        assertEquals(CloudAccountState.LINKED, linkedSettings.cloudState)
        assertEquals(workspaceId, environment.requireLocalWorkspaceId())
        val chat = environment.createAiChatRepository(remote)
        val chatFailure = runCatching { chat.prepareSessionForAi(workspaceId = workspaceId) }
        assertTrue(chatFailure.exceptionOrNull() is BoundCloudSignInReauthenticationRequiredException)
        val resumedChat = async(start = CoroutineStart.UNDISPATCHED) {
            withTimeout(10_000) {
                chat.awaitPendingGuestUpgradeClear()
                chat.prepareSessionForAi(workspaceId = workspaceId)
            }
        }
        assertFalse(resumedChat.isCompleted)

        val restarted = scenario.createRepository(remote)
        val social = LocalCloudSocialSignInRepository(
            preferences, nativeSignInGateway(scenario.requests, CloudSocialProvider.GOOGLE, fresh),
            remote, restarted, environment.operationCoordinator
        )
        val attempt = social.beginGoogleLogin().localId
        social.submitGoogleCredential(attempt, "verified-by-fake")
        val resumed = social.prepareSignIn(attempt, {}, {})
        assertEquals(selection, resumed.retainedGuestUpgradeSelection)
        assertEquals(completion, preferences.loadPendingGuestUpgrade()?.completion)
        assertEquals(completion.workspace, social.completeSignIn(attempt, selection, {}, {}))
        assertEquals(1, scenario.base.completeGuestUpgradeCalls)
        assertEquals(1, freshHydrations)
        assertEquals(fresh, preferences.loadCredentials())
        assertNull(preferences.loadPendingGuestUpgrade())
        val resumedSettings = preferences.currentCloudSettings()
        assertEquals(linkedSettings.cloudState, resumedSettings.cloudState)
        assertEquals(linkedSettings.linkedUserId, resumedSettings.linkedUserId)
        assertEquals(linkedSettings.activeWorkspaceId, resumedSettings.activeWorkspaceId)
        assertEquals(workspaceId, environment.requireLocalWorkspaceId())
        withTimeout(5_000) { chat.awaitPendingGuestUpgradeClear() }
        val preparedChat = resumedChat.await()
        assertEquals(workspaceId, preparedChat.workspaceId)
        assertEquals("Bearer ${fresh.idToken}", preparedChat.authorizationHeader)
    }

    private fun nativeTestCredentials(subject: String, proof: String): StoredCloudCredentials {
        val claims = JSONObject().put("iss", "https://issuer.example.com").put("sub", subject).put("proof", proof)
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString(claims.toString().toByteArray())
        return credentials.copy(refreshToken = proof, idToken = "header.$payload.signature")
    }

    @Test
    fun boundSocialSignInReopensAfterSourceConfirmation() = runBlocking {
        assertBoundCompletionReopens(BoundCompletionWrite.SELECTION)
    }

    @Test
    fun boundSocialSignInReopensWithLinkedRoomStateBeforeSavingTheBearer() = runBlocking {
        assertBoundCompletionReopens(BoundCompletionWrite.LINKED_SETTINGS)
    }

    @Test
    fun boundSignInReopensOfflineAndRetainsExactSourceQueuesAndPhotos() = runBlocking {
        usePersistentDatabase()
        val createdAt = createManualCard("Card created before sign-in")
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        val source = scenario.guest.workspaceId
        val selection = CloudWorkspaceLinkSelection.Existing(source)
        val startedSelection = CompletableDeferred<Unit>()
        var attempts = 0
        val remote = object : CloudRemoteGateway by scenario.remote {
            override suspend fun selectWorkspace(apiBaseUrl: String, bearerToken: String, workspaceId: String): CloudWorkspaceSummary {
                assertEquals(source, workspaceId)
                assertEquals(credentials.idToken, bearerToken)
                when (++attempts) {
                    1 -> {
                        val secrets = CloudCredentialStore(environment.context).load()
                        val checkpoint = JSONObject(requireNotNull(secrets.pendingGuestUpgrade))
                        val accepted = JSONObject(requireNotNull(secrets.pendingSocialSignIn))
                        assertEquals(source, checkpoint.getJSONObject("selection").getString("workspaceId"))
                        assertEquals(source, accepted.getJSONObject("workspaceSelection").getString("workspaceId"))
                        assertEquals(source, accepted.getJSONObject("linkingWorkspace").getString("workspaceId"))
                        assertFalse(checkpoint.getJSONObject("boundCloudLink").getBoolean("sourceConfirmed"))
                        startedSelection.complete(Unit)
                        awaitCancellation()
                    }
                    2 -> throw IOException("No network on cold startup.")
                    3 -> throw CloudRemoteException("Cloud unavailable.", 503, null, null, null, null, false)
                    else -> return scenario.remote.selectWorkspace(apiBaseUrl, bearerToken, workspaceId)
                }
            }

            override suspend fun loadMediaAssetDownloadUrl(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, mediaAssetId: String
            ): MediaAssetDownloadUrl = error("In-place linking must not fetch source photos.")
        }
        val social = scenario.createSocialRepository(scenario.createRepository(remote))
        val attempt = acceptGoogleSignIn(social)
        val original = social.prepareSignIn(attempt, {}, {})
        assertEquals(listOf(source), original.workspaces.map { it.workspaceId })
        val completing = launch { social.completeSignIn(attempt, selection, {}, {}) }
        withTimeout(5_000) { startedSelection.await() }
        completing.cancelAndJoin()

        repeat(2) {
            reopenWithBoundRecovery(remote)
            assertFalse(requireNotNull(preferences.loadPendingGuestUpgrade()?.boundCloudLink).selectionReleased)
            assertEquals(CloudAccountState.GUEST, preferences.currentCloudSettings().cloudState)
            assertEquals(source, environment.requireLocalWorkspaceId())
        }
        val mediaRoot = File(environment.context.cacheDir, "bound-source-${UUID.randomUUID()}")
        check(mediaRoot.mkdirs())
        try {
            val photo = authorTestPhoto(mediaRoot)
            val card = environment.database.cardDao().loadCards(source).single { it.frontText == "Card created before sign-in" }
            assertNull("The source card must remain live after offline recovery.", card.deletedAtMillis)
            cards().updateCard(card.cardId, CardDraft(card.frontText, "Answer ${photo.markdown}", emptyList()), emptyList())
            boundReviewRepository(remote, mediaRoot).recordReview(card.cardId, ReviewRating.GOOD, System.currentTimeMillis())
            createManualCard("Card added while offline")
            val localCards = environment.database.cardDao().loadCards(source)
            val localReviews = environment.database.reviewLogDao().loadReviewLogs(source)
            val outbox = environment.database.outboxDao().loadAllOutboxEntries(source)
            val transfer = requireNotNull(environment.database.mediaTransferDao().loadMediaTransfer(photo.transferId))
            val asset = requireNotNull(environment.database.mediaAssetDao().loadMediaAsset(photo.mediaAssetId))
            assertTrue(outbox.any { it.entityType == "review_event" })
            assertEquals(source, asset.workspaceId)
            assertEquals(source, transfer.workspaceId)
            assertEquals(photo.mediaAssetId, transfer.mediaAssetId)
            assertEquals(createdAt.toEpochMilli(), localCards.single { it.cardId == card.cardId }.createdAtMillis)

            val reopened = scenario.createSocialRepository(scenario.createRepository(remote))
            assertEquals(selection, reopened.restoreAcceptedSignIn(attempt)?.workspaceSelection)
            val alternate = CloudWorkspaceLinkSelection.Existing(scenario.otherBoundWorkspace.workspaceId)
            assertTrue(runCatching { reopened.completeSignIn(attempt, alternate, {}, {}) }
                .exceptionOrNull() is IllegalArgumentException)
            assertEquals(source, reopened.completeSignIn(attempt, selection, {}, {}).workspaceId)
            assertEquals(CloudAccountState.LINKED, preferences.currentCloudSettings().cloudState)
            assertEquals(localCards, environment.database.cardDao().loadCards(source))
            assertEquals(localReviews, environment.database.reviewLogDao().loadReviewLogs(source))
            assertEquals(outbox, environment.database.outboxDao().loadAllOutboxEntries(source))
            assertEquals(transfer, environment.database.mediaTransferDao().loadMediaTransfer(photo.transferId))
            assertEquals(asset, environment.database.mediaAssetDao().loadMediaAsset(photo.mediaAssetId))
            assertEquals(1, scenario.base.selectWorkspaceCalls)
            assertEquals(0, scenario.base.createWorkspaceCalls)
            assertEquals(0, scenario.base.completeGuestUpgradeCalls)
            assertNull(preferences.loadPendingGuestUpgrade())
        } finally {
            mediaRoot.deleteRecursively()
        }
    }

    @Test
    fun releasedBoundSourceSurvivesRevokedAccountReadAndFreshProofRequiresSelection() = runBlocking {
        assertReleasedBoundSourceRequiresExplicitSelection(expireBeforeRead = false)
    }

    @Test
    fun releasedBoundSourceSurvivesTerminalRefreshAndFreshProofRequiresSelection() = runBlocking {
        assertReleasedBoundSourceRequiresExplicitSelection(expireBeforeRead = true)
    }

    private suspend fun assertReleasedBoundSourceRequiresExplicitSelection(expireBeforeRead: Boolean) {
        usePersistentDatabase()
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        val selection = CloudWorkspaceLinkSelection.Existing(scenario.guest.workspaceId)
        val fresh = nativeTestCredentials("linked-method", "fresh-bound-proof")
        val foreign = nativeTestCredentials("unrelated-user", "other-bound-proof")
        var missing = true
        var authRejected = false
        var revokedReads = 0
        var terminalRefreshes = 0
        val remote = object : CloudRemoteGateway by scenario.remote {
            override suspend fun selectWorkspace(apiBaseUrl: String, bearerToken: String, workspaceId: String): CloudWorkspaceSummary {
                assertEquals(selection.workspaceId, workspaceId)
                if (missing) throw missingWorkspace()
                assertEquals(fresh.idToken, bearerToken)
                return scenario.remote.selectWorkspace(apiBaseUrl, bearerToken, workspaceId)
            }

            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                if (authorizationHeader == "Bearer ${foreign.idToken}") throw deletedAccount()
                if (authorizationHeader == "Bearer ${fresh.idToken}") return scenario.registeredAccount.copy(
                    preferences = scenario.guestSnapshot.preferences
                )
                if (authRejected) {
                    revokedReads++
                    throw CloudRemoteException("Session revoked.", 401, null, "SESSION_REVOKED", null, null, false)
                }
                return scenario.remote.fetchCloudAccount(apiBaseUrl, authorizationHeader)
            }

            override suspend fun refreshIdToken(refreshToken: String, authBaseUrl: String): Nothing {
                assertEquals(credentials.refreshToken, refreshToken)
                terminalRefreshes++
                throw CloudRemoteException("Refresh revoked.", 401, null, "REFRESH_TOKEN_MISSING", null, null, false)
            }

            override suspend fun verifyCodeSession(challenge: CloudOtpChallenge, code: String, authBaseUrl: String): CloudEmailSession {
                return scenario.remote.verifyCodeSession(challenge, code, authBaseUrl)
                    .copy(credentials = if (code == "00000000") foreign else fresh)
            }
        }
        val account = scenario.createRepository(remote)
        val social = scenario.createSocialRepository(account)
        val attempt = acceptGoogleSignIn(social)
        val context = social.prepareSignIn(attempt, {}, {})
        val missingError = runCatching { social.completeSignIn(attempt, selection, {}, {}) }
            .exceptionOrNull() as BoundCloudSourceRecoveryRequiredException
        assertEquals(BoundCloudSourceRecovery.KEEP_LOCAL_WORKSPACE, missingError.linkContext.boundSourceRecovery)
        assertTrue(missingError.linkContext.workspaces.isEmpty())
        val released = requireNotNull(preferences.loadPendingGuestUpgrade())
        assertTrue(requireNotNull(released.boundCloudLink).selectionReleased)
        assertNull(preferences.socialAuthStore.loadPending()?.workspaceSelection)
        assertNull(preferences.socialAuthStore.loadPending()?.linkingWorkspace)
        if (expireBeforeRead) preferences.savePendingGuestUpgrade(
            released.copy(credentials = credentials.copy(idTokenExpiresAtMillis = 0))
        )
        authRejected = true
        assertTrue(runCatching { account.refreshGuestUpgradeWorkspaces(context, attempt) }
            .exceptionOrNull() is BoundCloudSignInReauthenticationRequiredException)
        assertEquals(if (expireBeforeRead) 0 else 1, revokedReads)
        assertEquals(if (expireBeforeRead) 1 else 0, terminalRefreshes)
        reopenWithBoundRecovery(remote)
        val held = requireNotNull(preferences.loadPendingGuestUpgrade())
        assertTrue(held.requiresReauthentication)
        assertTrue(requireNotNull(held.boundCloudLink).selectionReleased)
        val editedAt = createManualCard("Card added during released recovery")
        val reopened = scenario.createRepository(remote)
        val challenge = createOtpChallenge("user@example.com")
        val wrongProof = runCatching { reopened.verifyEmailCodeSession(challenge, "00000000", {}, {}) }.exceptionOrNull()
        assertEquals(410, (wrongProof as CloudRemoteException).statusCode)
        assertEquals(held, preferences.loadPendingGuestUpgrade())
        assertEquals(CloudAccountState.GUEST, preferences.currentCloudSettings().cloudState)

        missing = false
        val picker = reopened.verifyEmailCodeSession(challenge, "12345678", {}, {})
        assertNull(picker.retainedGuestUpgradeSelection)
        assertNull(picker.preferredWorkspaceId)
        assertEquals(listOf(selection.workspaceId), picker.workspaces.map { it.workspaceId })
        assertFalse(requireNotNull(preferences.loadPendingGuestUpgrade()).requiresReauthentication)
        assertTrue(requireNotNull(preferences.loadPendingGuestUpgrade()?.boundCloudLink).selectionReleased)
        reopenWithBoundRecovery(remote)
        assertEquals(0, scenario.base.selectWorkspaceCalls)
        assertEquals(CloudAccountState.GUEST, preferences.currentCloudSettings().cloudState)

        val recoveredAccount = scenario.createRepository(remote)
        for (invalid in listOf(
            CloudWorkspaceLinkSelection.Existing(scenario.otherBoundWorkspace.workspaceId),
            CloudWorkspaceLinkSelection.CreateNew("New workspace")
        )) {
            assertTrue(runCatching { recoveredAccount.completeCloudLink(picker, invalid) }
                .exceptionOrNull() is IllegalArgumentException)
        }
        assertEquals(selection.workspaceId, recoveredAccount.completeCloudLink(picker, selection).workspaceId)
        assertEquals(fresh, preferences.loadCredentials())
        assertEquals(0, scenario.base.createWorkspaceCalls)
        assertEquals(1, scenario.base.selectWorkspaceCalls)
        assertTrue(environment.database.cardDao().loadCards(selection.workspaceId).any {
            it.frontText == "Card added during released recovery" && it.createdAtMillis == editedAt.toEpochMilli()
        })
    }

    @Test
    fun deletedBoundAccountRetiresProofAndKeepsOfflineCardAndReview() = runBlocking {
        usePersistentDatabase()
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        val source = scenario.guest.workspaceId
        val selection = CloudWorkspaceLinkSelection.Existing(source)
        var deleted = false
        val remote = object : CloudRemoteGateway by scenario.remote {
            override suspend fun selectWorkspace(apiBaseUrl: String, bearerToken: String, workspaceId: String): CloudWorkspaceSummary =
                throw missingWorkspace()

            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                if (deleted) {
                    assertEquals("Bearer ${credentials.idToken}", authorizationHeader)
                    throw deletedAccount()
                }
                return scenario.remote.fetchCloudAccount(apiBaseUrl, authorizationHeader)
            }
        }
        val account = scenario.createRepository(remote)
        val context = account.verifyEmailCodeSession(createOtpChallenge("user@example.com"), "12345678", {}, {})
        assertTrue(runCatching { account.completeCloudLink(context, selection) }.exceptionOrNull()
            is BoundCloudSourceRecoveryRequiredException)

        val mediaRoot = File(environment.context.cacheDir, "bound-deleted-${UUID.randomUUID()}")
        check(mediaRoot.mkdirs())
        try {
            val createdAt = createManualCard("Offline card after source was released")
            val card = environment.database.cardDao().loadCards(source).single {
                it.createdAtMillis == createdAt.toEpochMilli() && it.frontText == "Offline card after source was released"
            }
            boundReviewRepository(remote, mediaRoot).recordReview(card.cardId, ReviewRating.GOOD, System.currentTimeMillis())
            val localCards = environment.database.cardDao().loadCards(source)
            val localReviews = environment.database.reviewLogDao().loadReviewLogs(source)
            val outbox = environment.database.outboxDao().loadAllOutboxEntries(source)
            deleted = true
            assertTrue(runCatching { account.refreshGuestUpgradeWorkspaces(context, null) }.exceptionOrNull()
                is BoundCloudAccountDeletedException)
            assertTrue(runCatching { account.refreshGuestUpgradeWorkspaces(context, null) }.exceptionOrNull()
                is IllegalStateException)

            reopenWithBoundRecovery(remote)
            assertEquals(CloudAccountState.DISCONNECTED, preferences.currentCloudSettings().cloudState)
            assertEquals(source, environment.requireLocalWorkspaceId())
            assertEquals(localCards, environment.database.cardDao().loadCards(source))
            assertEquals(localReviews, environment.database.reviewLogDao().loadReviewLogs(source))
            assertEquals(outbox, environment.database.outboxDao().loadAllOutboxEntries(source))
            assertNull(preferences.loadCredentials())
            assertNull(preferences.loadPendingGuestUpgrade())
            assertNull(preferences.loadGuestUpgradePreparation())
            assertNull(scenario.storedGuest())
        } finally {
            mediaRoot.deleteRecursively()
        }
    }

    private suspend fun reopenWithBoundRecovery(remote: CloudRemoteGateway) {
        environment.closeRuntime()
        reopenActivationDatabase()
        environment.createCloudGuestSessionCoordinator(remote).reconcilePersistedCloudStateForStartup()
    }

    private fun missingWorkspace() =
        CloudRemoteException("Original cloud workspace unavailable.", 404, null, "WORKSPACE_NOT_FOUND", null, null, false)

    private fun deletedAccount() =
        CloudRemoteException("Cloud account deleted.", 410, null, "ACCOUNT_DELETED", null, null, false)

    private suspend fun acceptGoogleSignIn(social: LocalCloudSocialSignInRepository): String {
        val attempt = social.beginGoogleLogin().localId
        social.submitGoogleCredential(attempt, "verified-by-fake")
        assertEquals(CloudGuestUpgradeMode.BOUND, social.prepareSignIn(attempt, {}, {}).guestUpgradeMode)
        return attempt
    }

    private suspend fun authorTestPhoto(mediaRoot: File): ManagedMediaAuthoringResult {
        val sourceImage = File(mediaRoot, "photo.png")
        val bitmap = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888)
        sourceImage.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
        bitmap.recycle()
        return LocalManagedMediaAuthoringRepository(
            environment.context.contentResolver, environment.database, preferences, mediaRoot, Dispatchers.IO, SystemTimeProvider
        ).authorManagedImageFromUri(Uri.fromFile(sourceImage), "Offline photo")
    }

    private fun boundReviewRepository(remote: CloudRemoteGateway, mediaRoot: File): LocalReviewRepository =
        LocalReviewRepository(
            environment.database, preferences, environment.reviewPreferencesStore, environment.createSyncLocalStore(),
            LocalProgressCacheStore(environment.database, SystemTimeProvider), SystemTimeProvider, mediaRoot,
            CloudReviewMediaAssetDownloadUrlLoader(
                preferences, remote, environment.operationCoordinator, environment.guestAiSessionStore, environment.resetCoordinator
            ),
            object : ReviewMediaAssetDownloader {
                override suspend fun downloadMediaAsset(
                    url: String, targetFile: File, expectedSizeBytes: Long, expectedSha256: String
                ): DownloadedReviewMediaAsset = error("Unexpected photo download.")
            },
            NoOpAnalytics, { throw it }, {}
        )

    private suspend fun assertBoundCompletionReopens(write: BoundCompletionWrite) {
        environment.close()
        persistentDatabaseName = "offline-guest-bound-link-${UUID.randomUUID()}"
        reopenActivationDatabase()
        val cutoff = Instant.parse("2099-01-01T10:00:00.123Z")
        preferences.setFirstCardAdditionExplicitly(preferences.firstCardAdditionOwner(), false, cutoff.toEpochMilli())
        val createdAt = createManualCard("Offline card to keep")
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        val social = scenario.createSocialRepository()
        val attempt = social.beginGoogleLogin().localId
        social.submitGoogleCredential(attempt, "verified-by-fake")
        val context = social.prepareSignIn(attempt, {}, {})
        assertEquals(CloudGuestUpgradeMode.BOUND, context.guestUpgradeMode)
        assertEquals(scenario.guest.userId, context.userId)
        assertEquals(setOf(createdAt), scenario.provenCreationTimes)
        assertEquals(listOf(OfflineCardAdditionGuideIntent(false, cutoff)), scenario.intents)
        val destination = scenario.guest.workspaceId
        val selection = CloudWorkspaceLinkSelection.Existing(destination)
        val sqlite = environment.database.openHelper.writableDatabase
        val stoppedWrite = when (write) {
            BoundCompletionWrite.SELECTION -> "UPDATE ON workspaces WHEN NEW.workspaceId = '$destination'"
            BoundCompletionWrite.LINKED_SETTINGS -> "INSERT ON app_local_settings WHEN NEW.cloudState = 'LINKED'"
        }
        sqlite.execSQL("CREATE TRIGGER interrupt_bound_link BEFORE $stoppedWrite " +
            "BEGIN SELECT RAISE(ABORT, 'Interrupted bound sign-in'); END")
        val failure = runCatching { social.completeSignIn(attempt, selection, {}, {}) }.exceptionOrNull()
        assertTrue(failure.toString(), failure is SQLiteConstraintException)
        sqlite.execSQL("DROP TRIGGER interrupt_bound_link")
        val checkpoint = requireNotNull(preferences.loadPendingGuestUpgrade())
        assertEquals(destination, checkpoint.completion?.workspace?.workspaceId)
        assertEquals(attempt, checkpoint.boundCloudLink?.socialAttemptId)
        assertEquals(scenario.guest.workspaceId, checkpoint.boundCloudLink?.sourceWorkspaceId)
        assertEquals(true, checkpoint.boundCloudLink?.sourceConfirmed)
        val differentSelection = CloudWorkspaceLinkSelection.Existing(scenario.otherBoundWorkspace.workspaceId)
        assertTrue(runCatching {
            social.completeSignIn(attempt, differentSelection, {}, {})
        }.exceptionOrNull() is IllegalArgumentException)
        assertEquals(checkpoint, preferences.loadPendingGuestUpgrade())
        assertEquals(credentials, checkpoint.credentials)
        assertEquals(scenario.guest, scenario.storedGuest())
        assertNull(preferences.loadCredentials())
        assertEquals(CloudAccountState.GUEST, preferences.currentCloudSettings().cloudState)
        if (write == BoundCompletionWrite.LINKED_SETTINGS) {
            // Commit just the Room write, as if the process exited before saving the bearer.
            val dao = environment.database.appLocalSettingsDao()
            dao.insertSettings(requireNotNull(dao.loadSettings()).copy(
                cloudState = CloudAccountState.LINKED.name,
                linkedUserId = scenario.guest.userId,
                linkedEmail = context.email,
                linkedWorkspaceId = destination,
                activeWorkspaceId = destination
            ))
        }

        val analyticsGuest = scenario.guest.copy(
            guestToken = "unrelated-analytics-token", userId = "analytics-user",
            workspaceId = UUID.randomUUID().toString(), isAnalyticsOnly = true
        )
        environment.guestAiSessionStore.saveSession(null, analyticsGuest)
        val requestsBeforeRestart = scenario.requests.toList()
        val pullsBeforeRestart = scenario.base.bootstrapPullWorkspaceIds.toList()
        environment.closeRuntime()
        reopenActivationDatabase()
        environment.createCloudGuestSessionCoordinator(scenario.remote).reconcilePersistedCloudStateForStartup()

        val settings = preferences.currentCloudSettings()
        assertEquals(CloudAccountState.LINKED, settings.cloudState)
        assertEquals(scenario.guest.userId, settings.linkedUserId)
        assertEquals(destination, settings.linkedWorkspaceId)
        assertEquals(destination, environment.requireLocalWorkspaceId())
        assertEquals(credentials, preferences.loadCredentials())
        assertNull(preferences.loadCloudCredentialRecoveryState())
        assertNull(preferences.loadPendingGuestUpgrade())
        assertNull(environment.guestAiSessionStore.loadSession(scenario.guest.workspaceId, scenario.configuration))
        assertEquals(analyticsGuest, scenario.storedGuest())
        assertEquals(false, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
        val guide = preferences.firstCardAdditionAccount(scenario.configuration.apiBaseUrl, scenario.guest.userId)
        assertEquals(cutoff, preferences.beginFirstCardAdditionRead(guide)?.previousCutoff)
        assertTrue(environment.database.cardDao().loadCards(destination).any {
            it.frontText == "Offline card to keep" && it.createdAtMillis == createdAt.toEpochMilli()
        })

        val restartedSocial = scenario.createSocialRepository()
        val resumed = requireNotNull(restartedSocial.resumePendingSignIn())
        assertEquals(attempt, resumed.localId)
        assertEquals(selection, resumed.workspaceSelection)
        assertEquals(scenario.guest.userId, restartedSocial.prepareSignIn(attempt, {}, {
            error("The accepted credential was redeemed again.")
        }).userId)
        assertEquals(destination, restartedSocial.completeSignIn(attempt, selection, {}, {}).workspaceId)
        assertEquals(requestsBeforeRestart, scenario.requests)
        assertEquals(pullsBeforeRestart, scenario.base.bootstrapPullWorkspaceIds)
        assertEquals(1, scenario.base.selectWorkspaceCalls)
        assertEquals(0, scenario.base.completeGuestUpgradeCalls)
    }

    private enum class BoundCompletionWrite {
        SELECTION, LINKED_SETTINGS
    }

    @Test
    fun reauthenticatingConfirmedMergeWakesQueuedPhotoOnceWithoutSettingsChange() = runBlocking {
        val scenario = SignInScenario(CloudGuestUpgradeMode.MERGE_REQUIRED, supportsGuide = true)
        val challenge = createOtpChallenge("user@example.com")
        scenario.verifiedEmailCredentials = nativeTestCredentials("merge-subject", "original-proof")
        scenario.repository.verifyEmailCodeSession(challenge, "12345678", {}, {})
        val confirmed = requireNotNull(preferences.loadGuestUpgradePreparation())
        assertEquals(CloudGuestUpgradeMode.MERGE_REQUIRED, confirmed.account?.mode)
        val settings = preferences.currentCloudSettings()
        val mediaRoot = File(environment.context.cacheDir, "merge-reauth-${UUID.randomUUID()}")
        check(mediaRoot.mkdirs())
        try {
            authorTestPhoto(mediaRoot)
            preferences.saveGuestUpgradePreparation(confirmed.copy(
                credentials = confirmed.credentials.copy(idTokenExpiresAtMillis = 0)
            ))
            scenario.refreshRejection = CloudRemoteException("Refresh revoked.", 401, null, "REFRESH_TOKEN_FAILED", null, null, false)
            val restarted = environment.createRestartedCloudAccountRuntime(scenario.remote)
            var resumptions = 0
            restarted.syncLocalStore.bindBootstrapMediaUploads { resumptions++ }
            val account = restarted.repository
            val revoked = runCatching { account.resumeEmailGuestUpgrade() }.exceptionOrNull()
            assertTrue(revoked is BoundCloudSignInReauthenticationRequiredException)
            assertTrue(restarted.cloudPreferencesStore.shouldPauseGuestNetwork())
            assertEquals(0, resumptions)

            scenario.verifiedEmailCredentials = nativeTestCredentials("merge-subject", "fresh-proof")
            val lost = IllegalStateException("Prepare response lost after credential replacement")
            scenario.loseNextPrepareResponse = lost
            assertEquals(lost, runCatching { account.verifyEmailCodeSession(challenge, "12345678", {}, {}) }.exceptionOrNull())
            assertEquals(settings, restarted.cloudPreferencesStore.currentCloudSettings())
            assertFalse(restarted.cloudPreferencesStore.shouldPauseGuestNetwork())
            assertEquals(1, resumptions)
            assertEquals(CloudGuestUpgradeMode.MERGE_REQUIRED, account.resumeEmailGuestUpgrade()?.guestUpgradeMode)
            assertEquals(1, resumptions)
        } finally {
            mediaRoot.deleteRecursively()
        }
    }

    @Test
    fun confirmedSocialMergeWaitsForReferencedPhotoAndRetryCompletesAfterWorker() = runBlocking {
        val scenario = SignInScenario(CloudGuestUpgradeMode.MERGE_REQUIRED, supportsGuide = true)
        val mediaRoot = File(environment.context.cacheDir, "guest-merge-${UUID.randomUUID()}")
        check(mediaRoot.mkdirs())
        try {
            val sourceImage = File(mediaRoot, "photo.png")
            val bitmap = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888)
            sourceImage.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            bitmap.recycle()
            val authoring = LocalManagedMediaAuthoringRepository(
                environment.context.contentResolver, environment.database, preferences, mediaRoot,
                Dispatchers.IO, SystemTimeProvider
            )
            val photo = authoring.authorManagedImageFromUri(Uri.fromFile(sourceImage), "Offline photo")
            createManualCard("Photo question ${photo.markdown}")
            val unused = authoring.authorManagedImageFromUri(Uri.fromFile(sourceImage), "Unused photo")
            val transferDao = environment.database.mediaTransferDao()
            val unusedUpload = requireNotNull(transferDao.loadMediaTransfer(unused.transferId))
            transferDao.upsertMediaTransfer(unusedUpload.copy(nextAttemptAtMillis = Long.MAX_VALUE))
            val account = scenario.createRepositoryWithMediaPreservation(scenario.remote) { assetId ->
                val asset = requireNotNull(environment.database.mediaAssetDao().loadMediaAsset(assetId))
                val file = File(mediaRoot, buildMediaBlobCacheRelativePath(asset.sha256))
                check(file.isFile)
                ReviewMediaAssetFile(asset.toMediaAsset(), Uri.fromFile(file).toString())
            }
            val social = scenario.createSocialRepository(account)
            val attempt = social.beginGoogleLogin().localId
            social.submitGoogleCredential(attempt, "verified-by-fake")
            val lost = IllegalStateException("Prepare response lost")
            scenario.loseNextPrepareResponse = lost
            assertEquals(lost, runCatching { social.prepareSignIn(attempt, {}, {}) }.exceptionOrNull())
            val paused = preferences.currentCloudSettings()
            assertTrue(preferences.shouldPauseGuestNetwork())
            val uploads = LocalMediaUploadTransferRepository(
                environment.database, preferences, scenario.remote, environment.operationCoordinator,
                environment.resetCoordinator, environment.guestAiSessionStore, mediaRoot,
                object : SignedPutUploader {
                    override suspend fun uploadSignedPut(url: String, headers: Map<String, String>, body: RequestBody) =
                        error("The fake server already holds this blob and only needs the guest asset registration.")
                },
                SystemTimeProvider
            )
            val held = uploads.runDueUploads()
            assertEquals(0, held.processedCount)
            assertNull(held.nextAttemptAtMillis)
            assertEquals(0, transferDao.loadMediaTransfer(photo.transferId)?.attemptCount)

            val restarted = environment.createRestartedCloudAccountRuntime(scenario.remote)
            var resumptions = 0
            restarted.syncLocalStore.bindBootstrapMediaUploads { resumptions++ }
            val context = scenario.createSocialRepository(restarted.repository).prepareSignIn(attempt, {}, {})
            assertEquals(paused, restarted.cloudPreferencesStore.currentCloudSettings())
            assertFalse(restarted.cloudPreferencesStore.shouldPauseGuestNetwork())
            assertEquals(1, resumptions)
            assertEquals(CloudGuestUpgradeMode.MERGE_REQUIRED, context.guestUpgradeMode)
            val guestWorkspaceId = scenario.guest.workspaceId
            val card = environment.database.cardDao().loadCards(guestWorkspaceId).single()
            assertNull("The synced card must still reference its photo during merge.", card.deletedAtMillis)
            val guestPhotoId = managedMediaAssetIdsReferencedByCardText(card.frontText, card.backText).single()
            assertTrue(guestPhotoId != photo.mediaAssetId)
            val selection = CloudWorkspaceLinkSelection.Existing(scenario.registeredAccount.workspaces.single().workspaceId)

            val blocked = runCatching { social.completeSignIn(attempt, selection, {}, {}) }.exceptionOrNull()
            assertTrue(
                "Expected the queued photo to block merge, received ${blocked?.message}.",
                blocked?.message.orEmpty().contains("Wait for card images to upload")
            )
            assertEquals(listOf(guestPhotoId), scenario.mediaLookups)
            assertEquals(0, scenario.base.completeGuestUpgradeCalls)
            assertNull(preferences.loadPendingGuestUpgrade())
            assertNull(preferences.socialAuthStore.loadPending()?.workspaceSelection)
            assertEquals(guestWorkspaceId, preferences.currentCloudSettings().activeWorkspaceId)
            assertEquals(MediaTransferStatus.QUEUED.wireKey, transferDao.loadMediaTransfer(photo.transferId)?.status)

            assertEquals(1, uploads.runDueUploads().processedCount)
            assertEquals(MediaTransferStatus.SUCCEEDED.wireKey, transferDao.loadMediaTransfer(photo.transferId)?.status)
            assertEquals(MediaTransferStatus.QUEUED.wireKey, transferDao.loadMediaTransfer(unused.transferId)?.status)

            val linked = social.completeSignIn(attempt, selection, {}, {})
            assertEquals(selection.workspaceId, linked.workspaceId)
            assertEquals(1, scenario.base.completeGuestUpgradeCalls)
            assertEquals(1, scenario.requests.count { it == "redeem" })
            assertEquals(listOf(guestPhotoId), scenario.mediaLookups)
            assertEquals(CloudAccountState.LINKED, preferences.currentCloudSettings().cloudState)
        } finally {
            mediaRoot.deleteRecursively()
        }
    }

    private fun MediaAssetEntity.toMediaAsset(): MediaAsset = MediaAsset(
        mediaAssetId, workspaceId, mimeType, sizeBytes, sha256, sourceUrl, createdAtMillis, clientUpdatedAtMillis,
        lastModifiedByReplicaId, lastOperationId, updatedAtMillis, deletedAtMillis
    )

    @Test
    fun socialResumeRekeysAfterActivationRecordCommits() = runBlocking {
        assertColdRestartAfter(ActivationWrite.RECORD)
    }

    @Test
    fun startupFinishesGuestBindingAfterRekeyCommits() = runBlocking {
        assertColdRestartAfter(ActivationWrite.WORKSPACE)
    }

    @Test
    fun verifiedEmailRetryAdoptsOriginalCutoffAfterGuestSessionLabelCommits() = runBlocking {
        assertColdRestartAfter(ActivationWrite.GUEST_SESSION)
    }

    @Test
    fun socialResumeAdoptsOriginalCutoffAfterGuestSettingsCommit() = runBlocking {
        assertColdRestartAfter(ActivationWrite.GUEST_SETTINGS)
    }

    @Test
    fun socialResumeClearsRecordAfterGuideOwnerCommits() = runBlocking {
        assertColdRestartAfter(ActivationWrite.GUIDE_OWNER)
    }

    private suspend fun assertColdRestartAfter(write: ActivationWrite) {
        environment.close()
        persistentDatabaseName = "offline-guest-activation-${UUID.randomUUID()}"
        reopenActivationDatabase()
        val cutoff = Instant.parse("2026-01-01T10:00:00.123Z")
        preferences.setFirstCardAdditionExplicitly(preferences.firstCardAdditionOwner(), false, cutoff.toEpochMilli())
        val createdAt = createManualCard("Offline card before interruption")
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        val source = requireNotNull(environment.database.workspaceDao().loadAnyWorkspace())
        val social = scenario.createSocialRepository()
        val attempt = social.beginGoogleLogin().localId
        social.submitGoogleCredential(attempt, "verified-by-fake")

        val sqlite = environment.database.openHelper.writableDatabase
        val stopBeforeRekey = write == ActivationWrite.RECORD || write == ActivationWrite.WORKSPACE
        val interruptedWrite = if (stopBeforeRekey) {
            "INSERT ON workspaces WHEN NEW.workspaceId = '${scenario.guest.workspaceId}'"
        } else {
            "INSERT ON app_local_settings WHEN NEW.cloudState = 'GUEST'"
        }
        sqlite.execSQL("CREATE TRIGGER interrupt_guest_activation BEFORE $interruptedWrite " +
            "BEGIN SELECT RAISE(ABORT, 'Interrupted guest activation'); END")
        val error = runCatching { social.prepareSignIn(attempt, {}, {}) }.exceptionOrNull()
        assertTrue(error.toString(), error is SQLiteConstraintException)
        sqlite.execSQL("DROP TRIGGER interrupt_guest_activation")
        val pending = requireNotNull(environment.guestAiSessionStore.loadPendingOfflineActivation())
        assertEquals(source.workspaceId, pending.sourceWorkspaceId)
        if (write == ActivationWrite.WORKSPACE) {
            environment.createSyncLocalStore().migrateLocalShellToLinkedWorkspace(
                createCloudWorkspaceSummary(scenario.guest.workspaceId, source.name, source.createdAtMillis, true),
                remoteWorkspaceIsEmpty = true
            )
        }
        assertEquals(
            if (write == ActivationWrite.RECORD) source.workspaceId else scenario.guest.workspaceId,
            environment.requireLocalWorkspaceId()
        )
        assertEquals(stopBeforeRekey, requireNotNull(scenario.storedGuest()).isAnalyticsOnly)
        if (write == ActivationWrite.GUEST_SETTINGS) {
            val dao = environment.database.appLocalSettingsDao()
            dao.insertSettings(requireNotNull(dao.loadSettings()).copy(
                cloudState = CloudAccountState.GUEST.name,
                linkedUserId = scenario.guest.userId,
                linkedWorkspaceId = scenario.guest.workspaceId,
                activeWorkspaceId = scenario.guest.workspaceId
            ))
        }
        if (write == ActivationWrite.GUIDE_OWNER) {
            preferences.updateCloudSettings(
                CloudAccountState.GUEST, scenario.guest.userId, scenario.guest.workspaceId, null, scenario.guest.workspaceId
            )
        }

        environment.closeRuntime()
        reopenActivationDatabase()
        if (write == ActivationWrite.WORKSPACE) {
            environment.createCloudGuestSessionCoordinator(scenario.remote).reconcilePersistedCloudStateForStartup()
        }
        val context = if (write == ActivationWrite.GUEST_SESSION) {
            scenario.repository.verifyEmailCodeSession(createOtpChallenge("user@example.com"), "12345678", {}, {})
        } else {
            val restartedSocial = scenario.createSocialRepository()
            assertEquals(attempt, restartedSocial.resumePendingSignIn()?.localId)
            restartedSocial.prepareSignIn(attempt, {}, { error("The accepted credential was redeemed again.") })
        }
        val expected = listOf("redeem", "mint", "guest probe") +
            if (write == ActivationWrite.GUEST_SESSION) listOf("verify") else emptyList()
        assertEquals(expected + listOf("adopt", "bootstrap push", "prepare", "registered account"), scenario.requests)
        assertEquals(listOf(OfflineCardAdditionGuideIntent(false, cutoff)), scenario.intents)
        assertEquals(setOf(createdAt), scenario.provenCreationTimes)
        assertEquals(CloudGuestUpgradeMode.BOUND, context.guestUpgradeMode)
        assertEquals(scenario.guest.userId, context.userId)
        assertEquals(scenario.guest.workspaceId, environment.requireLocalWorkspaceId())
        assertFalse(requireNotNull(scenario.storedGuest()).isAnalyticsOnly)
        assertNull(environment.guestAiSessionStore.loadPendingOfflineActivation())
        assertNull(preferences.loadCredentials())
    }

    private enum class ActivationWrite {
        RECORD, WORKSPACE, GUEST_SESSION, GUEST_SETTINGS, GUIDE_OWNER
    }

    private suspend fun usePersistentDatabase() {
        environment.close()
        persistentDatabaseName = "offline-guest-preparation-${UUID.randomUUID()}"
        reopenActivationDatabase()
    }

    private suspend fun reopenWithoutGuestProbe(scenario: SignInScenario) {
        environment.closeRuntime()
        reopenActivationDatabase()
        val noNetwork = object : CloudRemoteGateway by scenario.remote {
            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse = error("Startup tried to probe the guest workspace.")

            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot =
                error("Startup tried to fetch an account before workspace selection.")
        }
        environment.createCloudGuestSessionCoordinator(noNetwork).reconcilePersistedCloudStateForStartup()
    }

    private suspend fun reopenActivationDatabase() {
        val context = environment.context
        val database = Room.databaseBuilder(context, AppDatabase::class.java, requireNotNull(persistentDatabaseName)).build()
        environment = CloudIdentityTestEnvironment.open(context, database)
    }

    @Test
    fun cleanAndDemoOnlySignInSkipActivationEvenWithAnAnalyticsGuest() = runBlocking {
        preferences.clearAccountPreferences()
        val originalSettings = preferences.currentCloudSettings()
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        assertNull(scenario.repository.prepareVerifiedSignIn(credentials).guestUpgradeMode)
        cards().createCard(CardDraft.onboardingDemo("Demo question", "Demo answer", emptyList()))
        scenario.storeGuest(isAnalyticsOnly = true)
        assertNull(scenario.repository.prepareVerifiedSignIn(credentials).guestUpgradeMode)
        assertEquals(listOf("registered account", "registered account"), scenario.requests)
        assertTrue(requireNotNull(scenario.storedGuest()).isAnalyticsOnly)
        assertEquals(originalSettings, preferences.currentCloudSettings())
    }

    @Test
    fun legacyAccountSnapshotLeavesOfflineDecisionAndWorkspaceInPlace() = runBlocking {
        val originalSettings = preferences.currentCloudSettings()
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = false)

        assertNull(scenario.repository.prepareVerifiedSignIn(credentials).guestUpgradeMode)
        assertEquals(listOf("mint", "guest probe", "registered account"), scenario.requests)
        assertEquals(originalSettings, preferences.currentCloudSettings())
        assertTrue(requireNotNull(scenario.storedGuest()).isAnalyticsOnly)
        assertEquals(true, preferences.observeAccountPreferences().first().firstCardAdditionOnboardingCompleted)
    }

    @Test
    fun mismatchedGuestSnapshotStopsBeforeActivationOrRegisteredProvisioning() = runBlocking {
        val originalSettings = preferences.currentCloudSettings()
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)

        scenario.guestSnapshot = scenario.guestSnapshot.copy(userId = "different-user")
        assertTrue(runCatching { scenario.repository.prepareVerifiedSignIn(credentials) }.exceptionOrNull() is IllegalStateException)
        scenario.guestSnapshot = scenario.guestSnapshot.copy(userId = scenario.guest.userId, workspaces = emptyList())
        assertTrue(runCatching { scenario.repository.prepareVerifiedSignIn(credentials) }.exceptionOrNull() is IllegalStateException)

        assertEquals(listOf("mint", "guest probe", "guest probe"), scenario.requests)
        assertEquals(originalSettings, preferences.currentCloudSettings())
        assertTrue(requireNotNull(scenario.storedGuest()).isAnalyticsOnly)
    }

    @Test
    fun disconnectedRecoveryAndRetainedRegisteredCredentialsDoNotTransferOfflineState() = runBlocking {
        val scenario = SignInScenario(CloudGuestUpgradeMode.MERGE_REQUIRED, supportsGuide = true)
        val original = preferences.currentCloudSettings()
        preferences.saveCredentials(credentials.copy(idToken = "previous-account-token"))
        assertNull(scenario.repository.prepareVerifiedSignIn(credentials).guestUpgradeMode)
        preferences.clearCredentials()
        preferences.saveCloudCredentialRecoveryState(CloudCredentialRecoveryState(
            CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING, CloudAccountState.LINKED,
            original.installationId, "previous-account", original.activeWorkspaceId,
            original.activeWorkspaceId, "previous@example.com", scenario.configuration.mode,
            scenario.configuration.apiBaseUrl, 100L
        ))

        val recovery = scenario.repository.prepareVerifiedSignIn(credentials)
        assertEquals(CloudWorkspacePostAuthRoute.LINKED_CREDENTIAL_RESTORE, recovery.postAuthRoute)
        assertNull(recovery.preferredWorkspaceId)
        assertEquals(listOf("registered account", "registered account"), scenario.requests)
        assertNull(scenario.storedGuest())
    }

    @Test
    fun trustedCloudGuestKeepsExistingUpgradePathWithoutSupportProbe() = runBlocking {
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)
        scenario.storeGuest(isAnalyticsOnly = true)
        environment.createCloudGuestSessionCoordinator(scenario.remote)
            .ensureGuestCloudSession(environment.requireLocalWorkspaceId())

        val context = scenario.repository.prepareVerifiedSignIn(credentials)

        assertEquals(CloudGuestUpgradeMode.BOUND, context.guestUpgradeMode)
        assertEquals(listOf("adopt", "bootstrap push", "prepare", "registered account"), scenario.requests)
    }

    @Test
    fun pendingCreationFromPreviousServerDoesNotTransfer() = runBlocking {
        preferences.clearAccountPreferences()
        createManualCard("Card on previous server")
        preferences.applyCustomServer(makeCustomCloudServiceConfiguration("https://another.example.com"))
        preferences.clearAccountPreferences()
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)

        assertNull(scenario.repository.prepareVerifiedSignIn(credentials).guestUpgradeMode)
        assertEquals(listOf("registered account"), scenario.requests)
        assertNull(scenario.storedGuest())
    }

    @Test
    fun pendingCreationFromInactiveLocalWorkspaceDoesNotTransfer() = runBlocking {
        preferences.clearAccountPreferences()
        createManualCard("Card in inactive workspace")
        val source = requireNotNull(environment.database.workspaceDao().loadAnyWorkspace())
        val active = source.copy(workspaceId = UUID.randomUUID().toString())
        environment.database.workspaceDao().insertWorkspace(active)
        preferences.updateActiveWorkspaceId(active.workspaceId)
        val scenario = SignInScenario(CloudGuestUpgradeMode.BOUND, supportsGuide = true)

        assertNull(scenario.repository.prepareVerifiedSignIn(credentials).guestUpgradeMode)
        assertEquals(listOf("registered account"), scenario.requests)
        assertNull(scenario.storedGuest())
    }

    private fun cards(): LocalCardsRepository =
        LocalCardsRepository(environment.database, preferences, environment.createSyncLocalStore())

    private suspend fun createManualCard(front: String): Instant {
        cards().createCard(CardDraft(front, "Answer", emptyList()))
        val card = environment.database.cardDao().loadCards(environment.requireLocalWorkspaceId())
            .single { it.frontText == front }
        return Instant.ofEpochMilli(card.createdAtMillis)
    }

    private inner class SignInScenario(mode: CloudGuestUpgradeMode, supportsGuide: Boolean) {
        val configuration = preferences.currentServerConfiguration()
        val guest = createStoredGuestAiSession(
            UUID.randomUUID().toString(), configuration.mode, configuration.apiBaseUrl, "guest-token", "guest-user"
        )
        val otherBoundWorkspace = createCloudWorkspaceSummary(UUID.randomUUID().toString(), "Other", 101L, false)
        val registeredAccount = createCloudAccountSnapshot(
            if (mode == CloudGuestUpgradeMode.BOUND) guest.userId else "registered-user",
            "user@example.com",
            buildList {
                add(createCloudWorkspaceSummary(
                    if (mode == CloudGuestUpgradeMode.BOUND) guest.workspaceId else UUID.randomUUID().toString(),
                    "Personal", 100L, true
                ))
                if (mode == CloudGuestUpgradeMode.BOUND) add(otherBoundWorkspace)
            }
        ).let { snapshot ->
            snapshot.copy(preferences = snapshot.preferences.copy(
                firstCardAdditionOnboardingCompleted = false,
                firstCardAdditionOnboardingReset = FirstCardAdditionReset(Instant.parse("2099-01-01T00:00:00Z"))
            ))
        }
        var guestSnapshot = createCloudAccountSnapshot(guest.userId, "", listOf(
            createCloudWorkspaceSummary(guest.workspaceId, "Personal", 100L, true)
        )).let { snapshot ->
            snapshot.copy(preferences = snapshot.preferences.copy(
                firstCardAdditionOnboardingCompleted = false,
                firstCardAdditionOnboardingReset = if (supportsGuide) FirstCardAdditionReset(null) else null
            ))
        }
        val base = FakeCloudRemoteGateway.forGuestUpgrade(
            mode, registeredAccount, bootstrapRemoteIsEmpty = true, guestUpgradeReconciliation = null
        )
        val requests = mutableListOf<String>()
        val intents = mutableListOf<OfflineCardAdditionGuideIntent>()
        val provenCreationTimes = mutableSetOf<Instant>()
        var loseNextPrepareResponse: IllegalStateException? = null
        var verifiedEmailCredentials: StoredCloudCredentials? = null
        var refreshRejection: CloudRemoteException? = null
        private var preparedIdToken: String? = null
        private var boundGuestRejectsOrdinaryAuth = false
        val mediaLookups = mutableListOf<String>()
        private val serverMedia = mutableMapOf<String, MediaAsset>()
        private val serverCards = mutableMapOf<String, RemoteBootstrapEntry>()

        val remote = object : CloudRemoteGateway by base {
            override suspend fun verifyCodeSession(
                challenge: CloudOtpChallenge, code: String, authBaseUrl: String
            ): CloudEmailSession {
                requests += "verify"
                val session = base.verifyCodeSession(challenge, code, authBaseUrl)
                return session.copy(credentials = verifiedEmailCredentials ?: session.credentials)
            }

            override suspend fun refreshIdToken(refreshToken: String, authBaseUrl: String): StoredCloudCredentials {
                refreshRejection?.let { throw it }
                return base.refreshIdToken(refreshToken, authBaseUrl)
            }

            override suspend fun fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String): CloudAccountSnapshot {
                assertEquals(configuration.apiBaseUrl, apiBaseUrl)
                if (authorizationHeader == "Guest ${guest.guestToken}") {
                    requireAcceptedGuestAuth()
                    if (preferences.currentCloudSettings().cloudState == CloudAccountState.DISCONNECTED) requests += "guest probe"
                    return guestSnapshot
                }
                assertEquals("Bearer ${preparedIdToken ?: credentials.idToken}", authorizationHeader)
                requests += "registered account"
                assertTrue(preferences.currentCloudSettings().cloudState != CloudAccountState.GUEST || base.prepareGuestUpgradeCalls > 0)
                return if (mode == CloudGuestUpgradeMode.BOUND && base.prepareGuestUpgradeCalls > 0) {
                    registeredAccount.copy(preferences = guestSnapshot.preferences)
                } else registeredAccount
            }

            override suspend fun initializeGuestCardAdditionGuide(
                apiBaseUrl: String, guestToken: String, intent: OfflineCardAdditionGuideIntent
            ): CardAdditionGuidePreference {
                assertEquals(configuration.apiBaseUrl, apiBaseUrl)
                assertEquals(guest.guestToken, guestToken)
                requests += "adopt"
                intents += intent
                val reset = FirstCardAdditionReset(intent.resetAt)
                guestSnapshot = guestSnapshot.copy(preferences = guestSnapshot.preferences.copy(
                    firstCardAdditionOnboardingCompleted = intent.completed, firstCardAdditionOnboardingReset = reset
                ))
                return CardAdditionGuidePreference(intent.completed, reset)
            }

            override suspend fun bootstrapPull(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPullResponse {
                val isGuest = authorizationHeader == "Guest ${guest.guestToken}"
                if (isGuest) requireAcceptedGuestAuth()
                val response = base.bootstrapPull(apiBaseUrl, authorizationHeader, workspaceId, body)
                return if (isGuest && serverCards.isNotEmpty()) {
                    response.copy(entries = serverCards.values.toList(), remoteIsEmpty = false)
                } else {
                    response
                }
            }

            override suspend fun bootstrapPush(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, body: JSONObject
            ): RemoteBootstrapPushResponse {
                if (authorizationHeader == "Guest ${guest.guestToken}") {
                    requireAcceptedGuestAuth()
                    requests += "bootstrap push"
                    val entries = body.getJSONArray("entries")
                    for (index in 0 until entries.length()) {
                        val entry = entries.getJSONObject(index)
                        if (entry.getString("entityType") == "card") {
                            val cardId = entry.getString("entityId")
                            serverCards[cardId] = RemoteBootstrapEntry(
                                entityType = SyncEntityType.CARD,
                                entityId = cardId,
                                action = entry.getString("action"),
                                payload = entry.getJSONObject("payload")
                            )
                        }
                        if (entry.optBoolean("pendingUserAddition")) {
                            provenCreationTimes += Instant.parse(entry.getJSONObject("payload").getString("createdAt"))
                        }
                    }
                    val cutoff = guestSnapshot.preferences.firstCardAdditionOnboardingReset?.at ?: Instant.MIN
                    if (provenCreationTimes.any { it.isAfter(cutoff) }) {
                        guestSnapshot = guestSnapshot.copy(preferences = guestSnapshot.preferences.copy(
                            firstCardAdditionOnboardingCompleted = true
                        ))
                    }
                }
                return base.bootstrapPush(apiBaseUrl, authorizationHeader, workspaceId, body)
            }

            override suspend fun prepareGuestUpgrade(
                apiBaseUrl: String, bearerToken: String, guestToken: String
            ): CloudGuestUpgradePreparation {
                assertEquals(configuration.apiBaseUrl, apiBaseUrl)
                assertEquals(guest.guestToken, guestToken)
                if ("prepare" !in requests) assertEquals(0, environment.database.outboxDao().countOutboxEntries())
                val preparation = requireNotNull(preferences.loadGuestUpgradePreparation())
                assertEquals(guest, preparation.guestSession)
                assertEquals(bearerToken, preparation.credentials.idToken)
                assertTrue(preparation.readyToPrepare)
                requests += "prepare"
                val result = base.prepareGuestUpgrade(apiBaseUrl, bearerToken, guestToken)
                preparedIdToken = bearerToken
                if (mode == CloudGuestUpgradeMode.BOUND) boundGuestRejectsOrdinaryAuth = true
                loseNextPrepareResponse?.let {
                    loseNextPrepareResponse = null
                    throw it
                }
                return result
            }

            override suspend fun loadMediaAssetDownloadUrl(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String, mediaAssetId: String
            ): MediaAssetDownloadUrl {
                assertEquals("Guest ${guest.guestToken}", authorizationHeader)
                assertEquals(guest.workspaceId, workspaceId)
                mediaLookups += mediaAssetId
                val asset = serverMedia[mediaAssetId] ?: throw CloudRemoteException(
                    "Media asset not found.", 404, null, "MEDIA_ASSET_NOT_FOUND", null, null, false
                )
                return MediaAssetDownloadUrl(asset, "https://media.example.com/photo", Long.MAX_VALUE)
            }

            override suspend fun createMediaAssetUploadSession(
                apiBaseUrl: String, authorizationHeader: String, workspaceId: String,
                request: MediaAssetUploadSessionCreateRequest
            ): MediaAssetUploadSessionCreateResponse {
                assertEquals("Guest ${guest.guestToken}", authorizationHeader)
                assertEquals(guest.workspaceId, workspaceId)
                val asset = MediaAsset(
                    request.mediaAssetId, workspaceId, request.mimeType, request.sizeBytes, request.sha256,
                    request.sourceUrl, request.createdAtMillis, request.clientUpdatedAtMillis,
                    request.lastModifiedByReplicaId, request.lastOperationId, request.clientUpdatedAtMillis, null
                )
                serverMedia[asset.mediaAssetId] = asset
                return MediaAssetUploadSessionCreateResponse(
                    workspaceId, asset.mediaAssetId, MediaAssetUploadSessionCreateStatus.ALREADY_AVAILABLE, asset, null
                )
            }

            override suspend fun updateAccountPreferences(
                apiBaseUrl: String, authorizationHeader: String, update: AccountPreferencesUpdate
            ): AccountPreferences {
                assertNull(update.firstCardAdditionOnboardingCompleted)
                return base.updateAccountPreferences(apiBaseUrl, authorizationHeader, update)
            }
        }

        private fun requireAcceptedGuestAuth() {
            if (boundGuestRejectsOrdinaryAuth) {
                throw CloudRemoteException("Guest token expired.", 401, null, "GUEST_AUTH_INVALID", null, null, false)
            }
        }

        private val guestCreator = object : GuestCloudSessionCreator {
            override suspend fun createGuestSession(
                apiBaseUrl: String, configurationMode: CloudServiceConfigurationMode, idempotencyKey: String
            ): StoredGuestAiSession {
                assertEquals(guest.apiBaseUrl, apiBaseUrl)
                assertEquals(guest.configurationMode, configurationMode)
                requests += "mint"
                return guest
            }
        }

        val repository get() = createRepository(remote)

        fun createRepository(remoteGateway: CloudRemoteGateway) =
            environment.createCloudAccountRepository(remoteGateway, {}, environment
                .createCloudGuestSessionCoordinatorWithGuestSessionCreator(remoteGateway, guestCreator))

        fun createRepositoryWithMediaPreservation(
            remoteGateway: CloudRemoteGateway,
            loadMedia: suspend (String) -> ReviewMediaAssetFile
        ) = environment.createCloudAccountRepository(
            remoteGateway, {},
            environment.createCloudGuestSessionCoordinatorWithGuestSessionCreator(remoteGateway, guestCreator, loadMedia),
            loadMedia
        )

        fun createSocialRepository() = createSocialRepository(repository)

        fun createSocialRepository(account: LocalCloudAccountRepository) = LocalCloudSocialSignInRepository(
            preferences, googleSignInGateway(requests), remote, account, environment.operationCoordinator
        )

        fun storedGuest(): StoredGuestAiSession? = environment.guestAiSessionStore.loadAnySession(configuration)

        fun storeGuest(isAnalyticsOnly: Boolean) {
            environment.guestAiSessionStore.saveSession(null, guest.copy(isAnalyticsOnly = isAnalyticsOnly))
        }
    }

    private fun googleSignInGateway(requests: MutableList<String>): CloudSocialAuthGateway =
        nativeSignInGateway(requests, CloudSocialProvider.GOOGLE, credentials)

    private fun nativeSignInGateway(
        requests: MutableList<String>,
        provider: CloudSocialProvider,
        acceptedCredentials: StoredCloudCredentials
    ): CloudSocialAuthGateway = object : CloudSocialAuthGateway {
        override suspend fun loadAuthMethods(authBaseUrl: String): CloudAuthMethods = CloudAuthMethods(
            "android", listOf(authBaseUrl), CloudEmailAuthMethod(true, "json"),
            CloudSocialProviderAvailability.Browser(
                "apple-audience", "/api/social/apple/start", "/api/social/apple/callback", "POST",
                cloudAppleReturnUri, CloudSocialNonce.RAW
            ),
            CloudSocialProviderAvailability.Native("google-audience", emptyList(), CloudSocialNonce.RAW),
            CloudSocialAuthEndpoints("", "", "", "", ""),
            CloudSocialAccountEndpoints("", "", "", "", "", "", 0, ""),
            CloudSocialCompletionContract("S256", "json", false)
        )

        override suspend fun beginGoogleLogin(authBaseUrl: String, codeChallenge: String): CloudSocialLoginAttempt =
            CloudSocialLoginAttempt("google-attempt", "nonce", Long.MAX_VALUE, null, codeChallenge)

        override suspend fun submitGoogleCredential(
            authBaseUrl: String, attempt: String, codeVerifier: String, identityToken: String
        ): CloudSocialCredentialResult =
            CloudSocialCredentialResult.Completed(CloudSocialLoginCompletion("google-completion", Long.MAX_VALUE))

        override suspend fun redeemSocialLogin(authBaseUrl: String, completion: String, codeVerifier: String): CloudSocialLoginSession {
            requests += "redeem"
            return CloudSocialLoginSession(acceptedCredentials, "access-token", CloudProviderSignInHint(
                provider, "user@example.com", "user@example.com",
                CloudSocialEmailRelationship.MATCHES_RECOVERY
            ), null)
        }

        override suspend fun requestSocialMailboxCode(
            authBaseUrl: String, attempt: String, codeVerifier: String, email: String
        ): Unit = error("Unexpected mailbox verification")

        override suspend fun verifySocialMailboxCode(
            authBaseUrl: String, attempt: String, codeVerifier: String, code: String
        ): CloudSocialLoginCompletion = error("Unexpected mailbox verification")
    }
}
