package com.flashcardsopensourceapp.data.local.database.core

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.TypeConverters
import com.flashcardsopensourceapp.data.local.database.cards.CardDao
import com.flashcardsopensourceapp.data.local.database.cards.DeckDao
import com.flashcardsopensourceapp.data.local.database.cards.TagDao
import com.flashcardsopensourceapp.data.local.database.cards.WorkspaceDao
import com.flashcardsopensourceapp.data.local.database.cards.WorkspaceSchedulerSettingsDao
import com.flashcardsopensourceapp.data.local.database.entities.AppLocalSettingsEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideRefreshEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardTagEntity
import com.flashcardsopensourceapp.data.local.database.entities.CatalogReviewCard
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaBlobCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaTransferQueueEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLeaderboardCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalCacheStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLocalDayCountEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewHistoryStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSeriesCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressStreakLeaderboardCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSummaryCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewModeSyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.SyncStateEntity
import com.flashcardsopensourceapp.data.local.database.entities.TagEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.database.migrations.createAppDatabaseMigrations
import com.flashcardsopensourceapp.data.local.database.media.MediaAssetDao
import com.flashcardsopensourceapp.data.local.database.media.MediaTransferDao
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReview
import com.flashcardsopensourceapp.data.local.database.progress.ProgressCardDao
import com.flashcardsopensourceapp.data.local.database.progress.ProgressLocalCacheDao
import com.flashcardsopensourceapp.data.local.database.progress.ProgressRemoteCacheDao
import com.flashcardsopensourceapp.data.local.database.review.ReviewCardSelectionDao
import com.flashcardsopensourceapp.data.local.database.review.ReviewCountDao
import com.flashcardsopensourceapp.data.local.database.review.ReviewLogDao
import com.flashcardsopensourceapp.data.local.database.review.ReviewModeDao
import com.flashcardsopensourceapp.data.local.database.review.ReviewQueueDao
import com.flashcardsopensourceapp.data.local.database.review.StudyDao
import com.flashcardsopensourceapp.data.local.database.review.StudyInvalidation
import com.flashcardsopensourceapp.data.local.database.review.StudyPull
import com.flashcardsopensourceapp.data.local.database.review.StudyState
import com.flashcardsopensourceapp.data.local.database.review.StudyScheduleReceipt
import com.flashcardsopensourceapp.data.local.database.review.StudyCancellationRow
import com.flashcardsopensourceapp.data.local.database.review.PendingStudyRow
import com.flashcardsopensourceapp.data.local.database.sync.OutboxDao
import com.flashcardsopensourceapp.data.local.database.sync.SyncStateDao
import java.util.concurrent.atomic.AtomicLong

private const val appDatabaseName: String = "flashcards-android.db"

@Database(
    entities = [
        AppLocalSettingsEntity::class,
        WorkspaceEntity::class,
        WorkspaceSchedulerSettingsEntity::class,
        DeckEntity::class,
        MediaAssetEntity::class,
        MediaBlobCacheEntity::class,
        MediaTransferQueueEntity::class,
        CardEntity::class,
        CatalogReviewCard::class,
        TagEntity::class,
        CardTagEntity::class,
        ReviewLogEntity::class,
        PersonalReview::class,
        StudyState::class,
        StudyInvalidation::class,
        StudyPull::class,
        StudyScheduleReceipt::class,
        StudyCancellationRow::class,
        PendingStudyRow::class,
        ReviewModeSyncStateEntity::class,
        ReviewDeferralEntity::class,
        PracticeAnswerEntity::class,
        OutboxEntryEntity::class,
        SyncStateEntity::class,
        CardAdditionGuideRefreshEntity::class,
        ProgressSummaryCacheEntity::class,
        ProgressSeriesCacheEntity::class,
        ProgressReviewScheduleCacheEntity::class,
        ProgressLeaderboardCacheEntity::class,
        ProgressStreakLeaderboardCacheEntity::class,
        ProgressLocalDayCountEntity::class,
        ProgressReviewHistoryStateEntity::class,
        ProgressLocalCacheStateEntity::class
    ],
    version = 38,
    exportSchema = false
)
@TypeConverters(DatabaseTypeConverters::class)
abstract class AppDatabase : RoomDatabase() {
    // Deleting an absent row must also invalidate ranking requests already in flight.
    internal val leaderboardParticipationRevision = AtomicLong()

    abstract fun appLocalSettingsDao(): AppLocalSettingsDao
    abstract fun workspaceDao(): WorkspaceDao
    abstract fun workspaceSchedulerSettingsDao(): WorkspaceSchedulerSettingsDao
    abstract fun deckDao(): DeckDao
    abstract fun mediaAssetDao(): MediaAssetDao
    abstract fun mediaTransferDao(): MediaTransferDao
    abstract fun cardDao(): CardDao
    abstract fun reviewQueueDao(): ReviewQueueDao
    abstract fun reviewCardSelectionDao(): ReviewCardSelectionDao
    abstract fun reviewCountDao(): ReviewCountDao
    abstract fun progressCardDao(): ProgressCardDao
    abstract fun tagDao(): TagDao
    abstract fun reviewLogDao(): ReviewLogDao
    abstract fun studyDao(): StudyDao
    abstract fun reviewModeDao(): ReviewModeDao
    abstract fun outboxDao(): OutboxDao
    abstract fun syncStateDao(): SyncStateDao
    abstract fun progressRemoteCacheDao(): ProgressRemoteCacheDao
    abstract fun progressLocalCacheDao(): ProgressLocalCacheDao
}

fun closeAppDatabase(database: AppDatabase) {
    database.close()
}

fun buildAppDatabase(context: Context): AppDatabase {
    return Room.databaseBuilder(
        context = context,
        klass = AppDatabase::class.java,
        name = appDatabaseName
    ).addMigrations(*createAppDatabaseMigrations()).build()
}
