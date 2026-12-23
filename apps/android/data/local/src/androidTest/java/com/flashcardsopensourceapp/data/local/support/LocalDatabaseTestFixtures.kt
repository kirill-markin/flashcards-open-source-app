package com.flashcardsopensourceapp.data.local.support

import android.content.Context
import android.util.AtomicFile
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.flashcardsopensourceapp.data.local.bootstrap.ensureLocalWorkspaceShell
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncLocalStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.defaultCardType
import com.flashcardsopensourceapp.data.local.model.cards.encodeDefaultCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cloud.formatIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.scheduling.FsrsCardState
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatus
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.repository.CardsRepository
import com.flashcardsopensourceapp.data.local.repository.DecksRepository
import com.flashcardsopensourceapp.data.local.repository.cards.LocalCardsRepository
import com.flashcardsopensourceapp.data.local.repository.decks.LocalDecksRepository
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.repository.review.DownloadedReviewMediaAsset
import com.flashcardsopensourceapp.data.local.repository.review.LocalReviewRepository
import com.flashcardsopensourceapp.data.local.repository.review.ReviewMediaAssetDownloader
import com.flashcardsopensourceapp.data.local.repository.review.ReviewMediaAssetDownloadUrlLoader
import com.flashcardsopensourceapp.data.local.repository.workspace.LocalWorkspaceRepository
import com.flashcardsopensourceapp.data.local.repository.ReviewRepository
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.shared.SystemTimeProvider
import com.flashcardsopensourceapp.data.local.repository.shared.TimeProvider
import com.flashcardsopensourceapp.data.local.repository.WorkspaceRepository
import com.flashcardsopensourceapp.data.local.review.SharedPreferencesReviewPreferencesStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.io.File

internal data class LocalDatabaseTestRuntime(
    val context: Context,
    val database: AppDatabase,
    val preferencesStore: CloudPreferencesStore,
    val syncLocalStore: SyncLocalStore,
    val syncRepository: SyncRepository
)

internal suspend fun createLocalDatabaseTestRuntime(): LocalDatabaseTestRuntime {
    val context = ApplicationProvider.getApplicationContext<Context>()
    clearLocalDatabaseSharedPreferences(context = context)
    val database = createInMemoryAppDatabase(context = context)
    val preferencesStore = CloudPreferencesStore(context = context, database = database)
    preferencesStore.hydrateCloudSettingsFromDatabase()
    val syncLocalStore = SyncLocalStore(
        database = database,
        preferencesStore = preferencesStore,
        reviewPreferencesStore = SharedPreferencesReviewPreferencesStore(context = context),
        localProgressCacheStore = LocalProgressCacheStore(
            database = database,
            timeProvider = SystemTimeProvider
        ),
        timeProvider = SystemTimeProvider
    )
    return LocalDatabaseTestRuntime(
        context = context,
        database = database,
        preferencesStore = preferencesStore,
        syncLocalStore = syncLocalStore,
        syncRepository = FakeSyncRepository()
    )
}

internal fun closeLocalDatabaseTestRuntime(runtime: LocalDatabaseTestRuntime): Unit {
    runtime.database.close()
    clearLocalDatabaseSharedPreferences(context = runtime.context)
}

internal fun clearLocalDatabaseSharedPreferences(context: Context): Unit {
    // Keep one writer for this file. Deleting it can race a previous test's queued apply().
    val metadata = context.getSharedPreferences("flashcards-cloud-metadata", Context.MODE_PRIVATE)
    check(metadata.edit().clear().commit()) { "Could not clear test cloud metadata." }
    context.deleteSharedPreferences("flashcards-cloud-secrets")
    AtomicFile(File(context.filesDir, "flashcards-cloud-secrets-encrypted.bin")).delete()
    context.deleteSharedPreferences("flashcards-review-preferences")
}

internal fun createInMemoryAppDatabase(context: Context): AppDatabase {
    return Room.inMemoryDatabaseBuilder(
        context = context,
        klass = AppDatabase::class.java
    ).allowMainThreadQueries().build()
}

internal suspend fun bootstrapTestWorkspace(
    runtime: LocalDatabaseTestRuntime,
    currentTimeMillis: Long
): String {
    val workspaceId = ensureLocalWorkspaceShell(
        database = runtime.database,
        currentTimeMillis = currentTimeMillis
    ).workspaceId
    runtime.preferencesStore.hydrateCloudSettingsFromDatabase()
    return workspaceId
}

internal fun createTestCardsRepository(runtime: LocalDatabaseTestRuntime): CardsRepository {
    return LocalCardsRepository(
        database = runtime.database,
        preferencesStore = runtime.preferencesStore,
        syncLocalStore = runtime.syncLocalStore
    )
}

internal fun createTestDecksRepository(runtime: LocalDatabaseTestRuntime): DecksRepository {
    return LocalDecksRepository(
        database = runtime.database,
        preferencesStore = runtime.preferencesStore,
        syncLocalStore = runtime.syncLocalStore
    )
}

internal fun createTestWorkspaceRepository(runtime: LocalDatabaseTestRuntime): WorkspaceRepository {
    return LocalWorkspaceRepository(
        database = runtime.database,
        preferencesStore = runtime.preferencesStore,
        syncRepository = runtime.syncRepository,
        syncLocalStore = runtime.syncLocalStore
    )
}

internal fun createTestReviewRepository(runtime: LocalDatabaseTestRuntime): ReviewRepository =
    createTestReviewRepository(runtime, SystemTimeProvider)

internal fun createTestReviewRepository(runtime: LocalDatabaseTestRuntime, timeProvider: TimeProvider): ReviewRepository {
    return LocalReviewRepository(
        database = runtime.database,
        preferencesStore = runtime.preferencesStore,
        reviewPreferencesStore = SharedPreferencesReviewPreferencesStore(context = runtime.context),
        syncLocalStore = runtime.syncLocalStore,
        localProgressCacheStore = LocalProgressCacheStore(
            database = runtime.database,
            timeProvider = timeProvider
        ),
        timeProvider = timeProvider,
        mediaAssetFileCacheRootDirectory = File(runtime.context.filesDir, "managed-media-test-cache"),
        mediaAssetDownloadUrlLoader = UnsupportedTestReviewMediaAssetDownloadUrlLoader,
        mediaAssetDownloader = UnsupportedTestReviewMediaAssetDownloader,
        analytics = com.flashcardsopensourceapp.core.observability.analytics.NoOpAnalytics,
        onFirstReviewOnboardingPersistenceFailed = { throw it },
        onFirstReviewOnboardingSaved = {}
    )
}

private object UnsupportedTestReviewMediaAssetDownloadUrlLoader : ReviewMediaAssetDownloadUrlLoader {
    override suspend fun loadMediaAssetDownloadUrl(
        workspaceId: String,
        mediaAssetId: String
    ): MediaAssetDownloadUrl {
        throw UnsupportedOperationException(
            "Test review repository does not support managed media download URLs. " +
                "workspaceId=$workspaceId mediaAssetId=$mediaAssetId"
        )
    }
}

private object UnsupportedTestReviewMediaAssetDownloader : ReviewMediaAssetDownloader {
    override suspend fun downloadMediaAsset(
        url: String,
        targetFile: File,
        expectedSizeBytes: Long,
        expectedSha256: String
    ): DownloadedReviewMediaAsset {
        throw UnsupportedOperationException(
            "Test review repository does not support managed media file downloads. " +
                "url=$url targetFile=${targetFile.absolutePath} expectedSizeBytes=$expectedSizeBytes " +
                "expectedSha256=$expectedSha256"
        )
    }
}

internal fun makeDueReviewOrderingCardEntity(
    cardId: String,
    workspaceId: String,
    dueAtMillis: Long,
    createdAtMillis: Long,
    updatedAtMillis: Long
): CardEntity {
    return CardEntity(
        cardId = cardId,
        workspaceId = workspaceId,
        frontText = cardId,
        backText = "Back",
        cardType = defaultCardType,
        metadataJson = encodeDefaultCardMetadataJson(createdAt = formatIsoTimestamp(createdAtMillis)),
        dueAtMillis = dueAtMillis,
        createdAtMillis = createdAtMillis,
        updatedAtMillis = updatedAtMillis,
        reps = 1,
        lapses = 0,
        fsrsCardState = FsrsCardState.REVIEW,
        fsrsStepIndex = null,
        fsrsStability = 1.0,
        fsrsDifficulty = 1.0,
        fsrsLastReviewedAtMillis = createdAtMillis,
        fsrsScheduledDays = 1,
        deletedAtMillis = null,
        status = CardStatus.ACTIVE,
        lastSyncedOperationId = null
    )
}

internal fun makeNewReviewOrderingCardEntity(
    cardId: String,
    workspaceId: String,
    createdAtMillis: Long,
    updatedAtMillis: Long
): CardEntity {
    return CardEntity(
        cardId = cardId,
        workspaceId = workspaceId,
        frontText = cardId,
        backText = "Back",
        cardType = defaultCardType,
        metadataJson = encodeDefaultCardMetadataJson(createdAt = formatIsoTimestamp(createdAtMillis)),
        dueAtMillis = null,
        createdAtMillis = createdAtMillis,
        updatedAtMillis = updatedAtMillis,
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
}

private class FakeSyncRepository : SyncRepository {
    private val syncStatus = MutableStateFlow(
        SyncStatusSnapshot(
            status = SyncStatus.Idle,
            lastSuccessfulSyncAtMillis = null,
            lastErrorMessage = ""
        )
    )

    override fun observeSyncStatus(): Flow<SyncStatusSnapshot> {
        return syncStatus.asStateFlow()
    }

    override suspend fun scheduleSync() {
        syncStatus.value = syncStatus.value.copy(status = SyncStatus.Syncing)
        syncStatus.value = syncStatus.value.copy(status = SyncStatus.Idle)
    }

    override suspend fun syncNow() {
        syncStatus.value = syncStatus.value.copy(status = SyncStatus.Syncing)
        syncStatus.value = syncStatus.value.copy(status = SyncStatus.Idle)
    }
}
