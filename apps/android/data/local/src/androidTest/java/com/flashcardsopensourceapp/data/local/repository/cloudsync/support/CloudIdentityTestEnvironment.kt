package com.flashcardsopensourceapp.data.local.repository.cloudsync.support

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.flashcardsopensourceapp.data.local.ai.store.AiChatHistoryStore
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatLiveRemoteService
import com.flashcardsopensourceapp.data.local.ai.store.AiChatPreferencesStore
import com.flashcardsopensourceapp.data.local.ai.store.AiChatStagedAttachmentStore
import com.flashcardsopensourceapp.data.local.ai.remote.AiChatRemoteService
import com.flashcardsopensourceapp.data.local.ai.remote.AiCoroutineDispatchers
import com.flashcardsopensourceapp.data.local.ai.store.GuestAiSessionStore
import com.flashcardsopensourceapp.data.local.ai.store.OwnOpenAiKeyStore
import com.flashcardsopensourceapp.data.local.ai.remote.GuestCloudSessionCreator
import com.flashcardsopensourceapp.data.local.bootstrap.ensureLocalWorkspaceShell
import com.flashcardsopensourceapp.data.local.bootstrap.localWorkspaceName
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.defaultCardType
import com.flashcardsopensourceapp.data.local.model.cards.encodeDefaultCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.scheduling.FsrsCardState
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.scheduling.encodeSchedulerStepListJson
import com.flashcardsopensourceapp.data.local.model.scheduling.makeDefaultWorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.network.OkHttpSignedPutUploader
import com.flashcardsopensourceapp.data.local.repository.ai.LocalAiChatRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.CloudGuestSessionCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.guest.GuestCloudSessionCreationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.CloudIdentityResetCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.data.local.repository.cloudsync.account.LocalCloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.LocalSyncRepository
import com.flashcardsopensourceapp.data.local.repository.shared.SystemTimeProvider
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import com.flashcardsopensourceapp.data.local.review.SharedPreferencesReviewPreferencesStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient

private suspend fun unsupportedTestReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile {
    throw UnsupportedOperationException(
        "Cloud identity test fixture does not support managed media file downloads. mediaAssetId=$mediaAssetId"
    )
}

internal class CloudIdentityTestEnvironment private constructor(
    val context: Context,
    val database: AppDatabase,
    val cloudPreferencesStore: CloudPreferencesStore,
    val reviewPreferencesStore: ReviewPreferencesStore,
    val aiChatPreferencesStore: AiChatPreferencesStore,
    val aiChatHistoryStore: AiChatHistoryStore,
    val guestAiSessionStore: GuestAiSessionStore,
    val operationCoordinator: CloudOperationCoordinator,
    val resetCoordinator: CloudIdentityResetCoordinator,
    val aiChatRemoteService: AiChatRemoteService,
    private val appScope: CoroutineScope
) {
    // Frozen test input — intentionally not the real app version; do not bump on release (see docs/release-current-version.md).
    private val appVersion: String = "1.0.0"

    companion object {
        suspend fun create(): CloudIdentityTestEnvironment {
            val context = ApplicationProvider.getApplicationContext<Context>()
            clearCloudAndAiPreferences(context = context)
            val database = Room.inMemoryDatabaseBuilder(
                context = context,
                klass = AppDatabase::class.java
            ).allowMainThreadQueries().build()
            return open(context = context, database = database)
        }

        suspend fun open(context: Context, database: AppDatabase): CloudIdentityTestEnvironment {
            val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val cloudPreferencesStore = CloudPreferencesStore(context = context, database = database, appScope = appScope)
            val reviewPreferencesStore = SharedPreferencesReviewPreferencesStore(context = context)
            val aiChatPreferencesStore = AiChatPreferencesStore(context = context)
            val aiChatHistoryStore = AiChatHistoryStore(context = context)
            val guestAiSessionStore = GuestAiSessionStore(context = context)
            val operationCoordinator = CloudOperationCoordinator()
            val dispatchers = AiCoroutineDispatchers(io = Dispatchers.IO)
            val aiChatRemoteService = AiChatRemoteService(
                dispatchers = dispatchers,
                liveRemoteService = AiChatLiveRemoteService(dispatchers = dispatchers)
            )
            ensureLocalWorkspaceShell(
                database = database,
                currentTimeMillis = 100L
            )
            cloudPreferencesStore.hydrateCloudSettingsFromDatabase()
            val resetCoordinator = CloudIdentityResetCoordinator(
                database = database,
                cloudPreferencesStore = cloudPreferencesStore,
                aiChatPreferencesStore = aiChatPreferencesStore,
                aiChatHistoryStore = aiChatHistoryStore,
                aiChatStagedAttachmentStore = AiChatStagedAttachmentStore(context = context),
                guestAiSessionStore = guestAiSessionStore,
                ownOpenAiKeyStore = createOwnOpenAiKeyStore(context = context),
                onLocalWorkspaceRecreated = {},
                onFirstReviewOnboardingPersistenceFailed = { throw it }
            )
            return CloudIdentityTestEnvironment(
                context = context,
                database = database,
                cloudPreferencesStore = cloudPreferencesStore,
                reviewPreferencesStore = reviewPreferencesStore,
                aiChatPreferencesStore = aiChatPreferencesStore,
                aiChatHistoryStore = aiChatHistoryStore,
                guestAiSessionStore = guestAiSessionStore,
                operationCoordinator = operationCoordinator,
                resetCoordinator = resetCoordinator,
                aiChatRemoteService = aiChatRemoteService,
                appScope = appScope
            )
        }
    }

    suspend fun awaitGuideRefreshes() {
        withTimeout(5_000) {
            requireNotNull(appScope.coroutineContext[Job]).children.toList().joinAll()
        }
    }

    fun close() {
        closeRuntime()
        clearCloudAndAiPreferences(context = context)
    }

    fun closeRuntime() {
        runBlocking { requireNotNull(appScope.coroutineContext[Job]).cancelAndJoin() }
        database.close()
    }

    fun createCloudAccountRepository(
        remoteGateway: CloudRemoteGateway,
        onAnalyticsGuestIdentityLinkRequested: () -> Unit = {}
    ): LocalCloudAccountRepository = createCloudAccountRepository(
        remoteGateway, onAnalyticsGuestIdentityLinkRequested, guestSessionCoordinator = null
    )

    fun createCloudAccountRepository(
        remoteGateway: CloudRemoteGateway,
        onAnalyticsGuestIdentityLinkRequested: () -> Unit,
        guestSessionCoordinator: CloudGuestSessionCoordinator?,
        loadReviewMediaAssetFile: suspend (String) -> ReviewMediaAssetFile = ::unsupportedTestReviewMediaAssetFile
    ): LocalCloudAccountRepository {
        return LocalCloudAccountRepository(
            analytics = com.flashcardsopensourceapp.core.observability.analytics.NoOpAnalytics,
            database = database,
            preferencesStore = cloudPreferencesStore,
            remoteService = remoteGateway,
            syncLocalStore = createSyncLocalStore(),
            operationCoordinator = operationCoordinator,
            resetCoordinator = resetCoordinator,
            guestSessionStore = guestAiSessionStore,
            guestSessionCoordinator = guestSessionCoordinator,
            appVersion = appVersion,
            loadReviewMediaAssetFile = loadReviewMediaAssetFile,
            demoCardDraftProvider = ::testDemoCardDraft,
            onGuestUpgradeDemoCardCleanupFailed = ::throwGuestUpgradeDemoCardCleanupFailure,
            onReviewPromptConfigFetched = {},
            onAnalyticsGuestIdentityLinkRequested = onAnalyticsGuestIdentityLinkRequested
        )
    }

    suspend fun createRestartedCloudAccountRuntime(
        remoteGateway: CloudRemoteGateway
    ): RestartedCloudAccountRuntime {
        val restartedCloudPreferencesStore = CloudPreferencesStore(context = context, database = database, appScope = appScope)
        restartedCloudPreferencesStore.hydrateCloudSettingsFromDatabase()
        val restartedAiChatPreferencesStore = AiChatPreferencesStore(context = context)
        val restartedAiChatHistoryStore = AiChatHistoryStore(context = context)
        val restartedGuestAiSessionStore = GuestAiSessionStore(context = context)
        val restartedOperationCoordinator = CloudOperationCoordinator()
        val restartedResetCoordinator = CloudIdentityResetCoordinator(
            database = database,
            cloudPreferencesStore = restartedCloudPreferencesStore,
            aiChatPreferencesStore = restartedAiChatPreferencesStore,
            aiChatHistoryStore = restartedAiChatHistoryStore,
            aiChatStagedAttachmentStore = AiChatStagedAttachmentStore(context = context),
            guestAiSessionStore = restartedGuestAiSessionStore,
            ownOpenAiKeyStore = createOwnOpenAiKeyStore(context = context),
            onLocalWorkspaceRecreated = {},
            onFirstReviewOnboardingPersistenceFailed = { throw it }
        )
        val restartedSyncLocalStore = SyncLocalStore(
            database = database,
            preferencesStore = restartedCloudPreferencesStore,
            reviewPreferencesStore = reviewPreferencesStore,
            localProgressCacheStore = LocalProgressCacheStore(
                database = database,
                timeProvider = SystemTimeProvider
            ),
            timeProvider = SystemTimeProvider
        )
        val repository = LocalCloudAccountRepository(
            analytics = com.flashcardsopensourceapp.core.observability.analytics.NoOpAnalytics,
            database = database,
            preferencesStore = restartedCloudPreferencesStore,
            remoteService = remoteGateway,
            syncLocalStore = restartedSyncLocalStore,
            operationCoordinator = restartedOperationCoordinator,
            resetCoordinator = restartedResetCoordinator,
            guestSessionStore = restartedGuestAiSessionStore,
            guestSessionCoordinator = null,
            appVersion = appVersion,
            loadReviewMediaAssetFile = ::unsupportedTestReviewMediaAssetFile,
            demoCardDraftProvider = ::testDemoCardDraft,
            onGuestUpgradeDemoCardCleanupFailed = ::throwGuestUpgradeDemoCardCleanupFailure,
            onReviewPromptConfigFetched = {}
        )
        return RestartedCloudAccountRuntime(
            repository = repository,
            cloudPreferencesStore = restartedCloudPreferencesStore,
            guestAiSessionStore = restartedGuestAiSessionStore,
            syncLocalStore = restartedSyncLocalStore
        )
    }

    suspend fun createRestartedCloudGuestSessionRuntime(
        remoteGateway: CloudRemoteGateway
    ): RestartedCloudGuestSessionRuntime {
        val restartedCloudPreferencesStore = CloudPreferencesStore(context = context, database = database, appScope = appScope)
        restartedCloudPreferencesStore.hydrateCloudSettingsFromDatabase()
        val restartedAiChatPreferencesStore = AiChatPreferencesStore(context = context)
        val restartedAiChatHistoryStore = AiChatHistoryStore(context = context)
        val restartedGuestAiSessionStore = GuestAiSessionStore(context = context)
        val restartedOperationCoordinator = CloudOperationCoordinator()
        val restartedResetCoordinator = CloudIdentityResetCoordinator(
            database = database,
            cloudPreferencesStore = restartedCloudPreferencesStore,
            aiChatPreferencesStore = restartedAiChatPreferencesStore,
            aiChatHistoryStore = restartedAiChatHistoryStore,
            aiChatStagedAttachmentStore = AiChatStagedAttachmentStore(context = context),
            guestAiSessionStore = restartedGuestAiSessionStore,
            ownOpenAiKeyStore = createOwnOpenAiKeyStore(context = context),
            onLocalWorkspaceRecreated = {},
            onFirstReviewOnboardingPersistenceFailed = { throw it }
        )
        val restartedSyncLocalStore = SyncLocalStore(
            database = database,
            preferencesStore = restartedCloudPreferencesStore,
            reviewPreferencesStore = reviewPreferencesStore,
            localProgressCacheStore = LocalProgressCacheStore(
                database = database,
                timeProvider = SystemTimeProvider
            ),
            timeProvider = SystemTimeProvider
        )
        val coordinator = CloudGuestSessionCoordinator(
            database = database,
            preferencesStore = restartedCloudPreferencesStore,
            remoteService = remoteGateway,
            syncLocalStore = restartedSyncLocalStore,
            operationCoordinator = restartedOperationCoordinator,
            resetCoordinator = restartedResetCoordinator,
            guestSessionStore = restartedGuestAiSessionStore,
            loadReviewMediaAssetFile = ::unsupportedTestReviewMediaAssetFile,
            creationCoordinator = GuestCloudSessionCreationCoordinator(
                guestSessionStore = restartedGuestAiSessionStore,
                guestSessionCreator = aiChatRemoteService
            ),
            appVersion = appVersion
        )
        return RestartedCloudGuestSessionRuntime(
            cloudPreferencesStore = restartedCloudPreferencesStore,
            guestAiSessionStore = restartedGuestAiSessionStore,
            cloudGuestSessionCoordinator = coordinator
        )
    }

    fun createAiChatRepository(remoteGateway: CloudRemoteGateway): LocalAiChatRepository {
        val httpClient = OkHttpClient.Builder().addInterceptor { chain ->
            throw AssertionError("Unexpected Chat HTTP request: ${chain.request().url}")
        }.build()
        val chatRemoteService = AiChatRemoteService(
            dispatchers = AiCoroutineDispatchers(io = Dispatchers.IO),
            okHttpClient = httpClient
        )
        return LocalAiChatRepository(
            database = database,
            preferencesStore = cloudPreferencesStore,
            cloudRemoteService = remoteGateway,
            cloudGuestSessionCoordinator = createCloudGuestSessionCoordinatorWithGuestSessionCreator(
                remoteGateway = remoteGateway,
                guestSessionCreator = chatRemoteService
            ),
            operationCoordinator = operationCoordinator,
            syncRepository = createSyncRepository(remoteGateway = remoteGateway),
            aiChatRemoteService = chatRemoteService,
            signedPutUploader = OkHttpSignedPutUploader(okHttpClient = httpClient),
            historyStore = aiChatHistoryStore,
            aiChatPreferencesStore = aiChatPreferencesStore,
            ownOpenAiKeyStore = createOwnOpenAiKeyStore(context = context),
            analytics = com.flashcardsopensourceapp.core.observability.analytics.NoOpAnalytics
        )
    }

    fun createSyncRepository(remoteGateway: CloudRemoteGateway): LocalSyncRepository {
        return LocalSyncRepository(
            database = database,
            preferencesStore = cloudPreferencesStore,
            remoteService = remoteGateway,
            syncLocalStore = createSyncLocalStore(),
            operationCoordinator = operationCoordinator,
            resetCoordinator = resetCoordinator,
            guestSessionStore = guestAiSessionStore,
            cloudGuestSessionCoordinator = createCloudGuestSessionCoordinator(remoteGateway = remoteGateway),
            loadReviewMediaAssetFile = ::unsupportedTestReviewMediaAssetFile,
            appVersion = appVersion
        )
    }

    fun createCloudGuestSessionCoordinator(remoteGateway: CloudRemoteGateway): CloudGuestSessionCoordinator {
        return createCloudGuestSessionCoordinatorWithGuestSessionCreator(
            remoteGateway = remoteGateway,
            guestSessionCreator = aiChatRemoteService
        )
    }

    fun createCloudGuestSessionCoordinatorWithGuestSessionCreator(
        remoteGateway: CloudRemoteGateway,
        guestSessionCreator: GuestCloudSessionCreator
    ): CloudGuestSessionCoordinator = createCloudGuestSessionCoordinatorWithGuestSessionCreator(
        remoteGateway, guestSessionCreator, ::unsupportedTestReviewMediaAssetFile
    )

    fun createCloudGuestSessionCoordinatorWithGuestSessionCreator(
        remoteGateway: CloudRemoteGateway,
        guestSessionCreator: GuestCloudSessionCreator,
        loadReviewMediaAssetFile: suspend (String) -> ReviewMediaAssetFile
    ): CloudGuestSessionCoordinator {
        return CloudGuestSessionCoordinator(
            database = database,
            preferencesStore = cloudPreferencesStore,
            remoteService = remoteGateway,
            syncLocalStore = createSyncLocalStore(),
            operationCoordinator = operationCoordinator,
            resetCoordinator = resetCoordinator,
            guestSessionStore = guestAiSessionStore,
            loadReviewMediaAssetFile = loadReviewMediaAssetFile,
            creationCoordinator = GuestCloudSessionCreationCoordinator(
                guestSessionStore = guestAiSessionStore,
                guestSessionCreator = guestSessionCreator
            ),
            appVersion = appVersion
        )
    }

    suspend fun prepareLinkedCloudIdentity(localWorkspaceId: String) {
        cloudPreferencesStore.saveCredentials(
            credentials = createStoredCloudCredentials(idTokenExpiresAtMillis = Long.MAX_VALUE)
        )
        cloudPreferencesStore.updateCloudSettings(
            cloudState = com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState.LINKED,
            linkedUserId = "user-1",
            linkedWorkspaceId = localWorkspaceId,
            linkedEmail = "user@example.com",
            activeWorkspaceId = localWorkspaceId
        )
    }

    suspend fun requireLocalWorkspaceId(): String {
        return requireNotNull(database.workspaceDao().loadAnyWorkspace()?.workspaceId) {
            "Expected a local workspace."
        }
    }

    suspend fun createWorkspaceShell(
        workspaceId: String,
        createdAtMillis: Long
    ) {
        database.workspaceDao().insertWorkspace(
            WorkspaceEntity(
                workspaceId = workspaceId,
                name = localWorkspaceName,
                createdAtMillis = createdAtMillis
            )
        )
        val schedulerSettings = makeDefaultWorkspaceSchedulerSettings(
            workspaceId = workspaceId,
            updatedAtMillis = createdAtMillis
        )
        database.workspaceSchedulerSettingsDao().insertWorkspaceSchedulerSettings(
            WorkspaceSchedulerSettingsEntity(
                workspaceId = schedulerSettings.workspaceId,
                algorithm = schedulerSettings.algorithm,
                desiredRetention = schedulerSettings.desiredRetention,
                learningStepsMinutesJson = encodeSchedulerStepListJson(schedulerSettings.learningStepsMinutes),
                relearningStepsMinutesJson = encodeSchedulerStepListJson(schedulerSettings.relearningStepsMinutes),
                maximumIntervalDays = schedulerSettings.maximumIntervalDays,
                enableFuzz = schedulerSettings.enableFuzz,
                updatedAtMillis = schedulerSettings.updatedAtMillis
            )
        )
        database.syncStateDao().insertSyncState(
            syncStateEntityWithEmptyProgress(workspaceId = workspaceId)
        )
    }

    suspend fun seedWorkspaceData(workspaceId: String): String {
        val cardId = "card-$workspaceId"
        database.cardDao().insertCard(
            CardEntity(
                cardId = cardId,
                workspaceId = workspaceId,
                frontText = "Question",
                backText = "Answer",
                cardType = defaultCardType,
                metadataJson = encodeDefaultCardMetadataJson(createdAt = formatIsoTimestamp(100L)),
                dueAtMillis = null,
                createdAtMillis = 100L,
                updatedAtMillis = 100L,
                reps = 0,
                lapses = 0,
                fsrsCardState = FsrsCardState.NEW,
                fsrsStepIndex = null,
                fsrsStability = null,
                fsrsDifficulty = null,
                fsrsLastReviewedAtMillis = null,
                fsrsScheduledDays = null,
                deletedAtMillis = null,
                status = CardStatus.ACTIVE,
                lastSyncedOperationId = null
            )
        )
        database.reviewLogDao().insertReviewLog(
            ReviewLogEntity(
                reviewLogId = "review-$workspaceId",
                workspaceId = workspaceId,
                cardId = cardId,
                replicaId = "replica-$workspaceId",
                clientEventId = "event-$workspaceId",
                rating = ReviewRating.GOOD,
                reviewedAtMillis = 200L,
                reviewedAtServerIso = "2026-04-02T15:50:57.000Z",
                reviewedTimeZone = null
            )
        )
        return cardId
    }

    fun createSyncLocalStore(): SyncLocalStore {
        return SyncLocalStore(
            database = database,
            preferencesStore = cloudPreferencesStore,
            reviewPreferencesStore = reviewPreferencesStore,
            localProgressCacheStore = LocalProgressCacheStore(
                database = database,
                timeProvider = SystemTimeProvider
            ),
            timeProvider = SystemTimeProvider
        )
    }
}

private fun testDemoCardDraft(): CardDraft {
    return CardDraft(
        frontText = "Test demo card front",
        backText = "Test demo card back",
        tags = listOf("demo")
    )
}

private fun throwGuestUpgradeDemoCardCleanupFailure(workspaceId: String, error: Exception) {
    throw IllegalStateException("Guest upgrade demo card cleanup failed for workspace '$workspaceId'.", error)
}

private fun createOwnOpenAiKeyStore(context: Context): OwnOpenAiKeyStore {
    return OwnOpenAiKeyStore(
        context = context,
        scope = CoroutineScope(context = Dispatchers.IO)
    )
}

internal data class RestartedCloudAccountRuntime(
    val repository: LocalCloudAccountRepository,
    val cloudPreferencesStore: CloudPreferencesStore,
    val guestAiSessionStore: GuestAiSessionStore,
    val syncLocalStore: SyncLocalStore
)

internal data class RestartedCloudGuestSessionRuntime(
    val cloudPreferencesStore: CloudPreferencesStore,
    val guestAiSessionStore: GuestAiSessionStore,
    val cloudGuestSessionCoordinator: CloudGuestSessionCoordinator
)
