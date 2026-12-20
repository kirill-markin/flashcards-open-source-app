package com.flashcardsopensourceapp.data.local.migrations

import android.content.Context
import androidx.room.Room
import androidx.room.withTransaction
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.database.migrations.createAppDatabaseMigrations
import com.flashcardsopensourceapp.data.local.database.sync.PracticeHistoryCheckpoint
import com.flashcardsopensourceapp.data.local.database.sync.ReviewDeferralSnapshot
import com.flashcardsopensourceapp.data.local.model.cards.CardMetadata
import com.flashcardsopensourceapp.data.local.model.cards.encodeCardMetadataJson
import com.flashcardsopensourceapp.data.local.model.cards.makeDefaultCardSourceMetadata
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.createSyncCardOutboxEntry
import com.flashcardsopensourceapp.data.local.repository.cloudsync.support.syncStateEntityWithEmptyProgress
import com.flashcardsopensourceapp.data.local.support.makeDueReviewOrderingCardEntity
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

private fun dropStudyInvalidationsForMigration(database: SupportSQLiteDatabase) {
    database.execSQL("DROP INDEX index_outbox_entries_workspaceId_entityType_entityId")
    database.execSQL("DROP TABLE study_pulls")
    database.execSQL("DROP TABLE study_invalidations")
}

internal fun dropReviewModeTablesForMigration(database: SupportSQLiteDatabase) {
    dropStudyInvalidationsForMigration(database)
    database.execSQL("DROP TABLE catalog_review_cards")
    database.execSQL("DROP TABLE progress_personal_reviews")
    database.execSQL("DROP TABLE study_pending")
    database.execSQL("DROP TABLE study_schedule_receipts")
    database.execSQL("DROP TABLE study_cancellations")
    database.execSQL("DROP TABLE study_state")
    database.execSQL("DROP TABLE review_deferrals")
    database.execSQL("DROP TABLE practice_answers")
    database.execSQL("DROP TABLE review_mode_sync_state")
}

@RunWith(AndroidJUnit4::class)
class AppDatabaseMigration34To35Test {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val databaseName = "migration-34-to-35-test.db"
    private val workspace = WorkspaceEntity("workspace", "Workspace", 1L)
    private val settings = CloudSettings("installation", CloudAccountState.DISCONNECTED, null, null, null, workspace.workspaceId, 1L)
    private val ownerKey = reviewModeOwnerKey(settings, "https://api.example.com")
    private val linkedOwner = reviewModeOwnerKey(
        settings.copy(cloudState = CloudAccountState.LINKED, linkedUserId = "other"), "https://api.example.com"
    )
    private val card = makeDueReviewOrderingCardEntity(
        cardId = "card", workspaceId = workspace.workspaceId, dueAtMillis = 86_401_000L,
        createdAtMillis = 1_000L, updatedAtMillis = 1_000L
    )
    private val deferral = ReviewDeferralEntity(
        ownerKey = ownerKey, workspaceId = workspace.workspaceId, cardId = card.cardId, deferralId = null,
        deferredUntilMillis = 93_601_000L, clientUpdatedAtMillis = 86_401_000L,
        lastModifiedByReplicaId = settings.installationId, lastOperationId = "operation",
        fsrsLastReviewedAtMillis = card.fsrsLastReviewedAtMillis, maintenanceRevision = null, deletedAtMillis = null
    )
    private val answer = PracticeAnswerEntity(
        ownerKey = ownerKey, workspaceId = workspace.workspaceId, cardId = card.cardId,
        attemptId = "90bb87f2-e0f2-4c38-8207-0c94833f5abe", sessionId = "55e5553c-f2ec-4daf-a7b6-e4eb64fe32ab",
        rating = 0, answeredAtMillis = 86_402_000L, timeZone = "America/New_York", localDate = "1970-01-01",
        answeredAtServerIso = null, practiceSequenceId = null, progressAfterSequence = null, delaySeconds = 60, shownEarly = true
    )

    @After
    fun tearDown() {
        deleteMigrationDatabaseFixture(context, databaseName)
    }

    @Test
    fun populatedUpgradePreservesScheduleHistoryAndPendingWritesAndReopensPersonalData() = runBlocking {
        val review = ReviewLogEntity(
            "review", workspace.workspaceId, card.cardId, "replica", "event", ReviewRating.GOOD,
            1_000L, "1970-01-01T00:00:01.000Z", "UTC"
        )
        val outbox = createSyncCardOutboxEntry("pending", workspace.workspaceId, settings.installationId, card, 2_000L)
        val sync = syncStateEntityWithEmptyProgress(workspace.workspaceId).copy(
            lastSyncCursor = "42", lastReviewSequenceId = 19L, hasHydratedHotState = true, hasHydratedReviewHistory = true
        )
        withDatabase { fixture ->
            fixture.workspaceDao().insertWorkspace(workspace)
            fixture.cardDao().insertCard(card)
            fixture.reviewLogDao().insertReviewLog(review)
            fixture.outboxDao().insertOutboxEntry(outbox)
            fixture.syncStateDao().insertSyncState(sync)
            val sqlite = fixture.openHelper.writableDatabase
            dropReviewModeTablesForMigration(sqlite)
            sqlite.version = 34
        }

        withDatabase { database ->
            assertEmptyStreams(database)
            database.withTransaction {
                database.reviewModeDao().upsertDeferral(deferral)
                assertEquals(1, database.reviewModeDao().savePracticeAnswers(ownerKey, workspace.workspaceId, listOf(answer)))
            }
        }

        withDatabase { database ->
            val dao = database.reviewModeDao()
            val state = requireNotNull(database.syncStateDao().loadReviewModeSyncState(ownerKey, workspace.workspaceId))
            assertEquals(0L, state.lastPracticeSequenceId)
            assertEquals(false, state.hasHydratedPracticeHistory)
            assertNull(state.reviewDeferralsSnapshotHotChangeId)
            assertEquals(listOf(deferral), dao.loadActiveDeferrals(ownerKey, workspace.workspaceId, 86_402_000L, 0L, "", 1))
            assertEquals(emptyList<ReviewDeferralEntity>(), dao.loadActiveDeferrals(ownerKey, workspace.workspaceId, 93_601_000L, 0L, "", 1))
            assertEquals(listOf(answer), dao.loadLocalPracticeHistory(ownerKey, workspace.workspaceId, null, 2))
            assertEquals(listOf(answer), dao.loadPracticeAnswersForCard(ownerKey, workspace.workspaceId, card.cardId, Long.MAX_VALUE, "", 1))
            assertEquals(card, database.cardDao().loadCard(card.cardId))
            assertEquals(listOf(review), database.reviewLogDao().loadReviewLogs())
            assertEquals(listOf(outbox), database.outboxDao().loadAllOutboxEntries(workspace.workspaceId))
            assertEquals(sync, database.syncStateDao().loadSyncState(workspace.workspaceId))
        }
    }

    @Test
    fun version36UpgradeBackfillsAndMaintainsCatalogMembership() = runBlocking {
        val source = makeDefaultCardSourceMetadata("1970-01-01T00:00:01.000Z")
        fun imported(id: String) = card.copy(
            metadataJson = encodeCardMetadataJson(CardMetadata(1, source.copy(importId = id)))
        )
        val ordinary = card.copy(cardId = "ordinary")
        withDatabase { fixture ->
            fixture.workspaceDao().insertWorkspace(workspace)
            fixture.cardDao().insertCards(listOf(imported("first"), ordinary))
            val sqlite = fixture.openHelper.writableDatabase
            dropStudyInvalidationsForMigration(sqlite)
            sqlite.execSQL("DROP TABLE catalog_review_cards")
            sqlite.version = 36
        }

        withDatabase { database ->
            val ids = listOf(card.cardId, ordinary.cardId)
            suspend fun members(id: String) = database.reviewCountDao().heldImportCards(ids, id)
            assertEquals(listOf(card.cardId), members("first"))
            database.cardDao().updateCard(imported("second"))
            assertEquals(emptyList<String>(), members("first"))
            assertEquals(listOf(card.cardId), members("second"))
            database.cardDao().updateCard(card)
            assertEquals(emptyList<String>(), members("second"))
            database.cardDao().updateCard(imported("third"))
            assertEquals(listOf(card.cardId), members("third"))
            database.cardDao().deleteCard(card.cardId)
            assertEquals(emptyList<String>(), members("third"))
            assertEquals(ordinary, database.cardDao().loadCard(ordinary.cardId))
        }
    }

    @Test
    fun freshStoreMergesReplayAndCleansUpOnlyTheSelectedOwner() = runBlocking {
        val workspaceId = workspace.workspaceId
        withDatabase { database ->
            assertEmptyStreams(database)
            database.workspaceDao().insertWorkspace(workspace)
            database.cardDao().insertCard(card)
            val dao = database.reviewModeDao()
            val sync = database.syncStateDao()
            dao.upsertDeferral(deferral)
            dao.savePracticeAnswers(ownerKey, workspaceId, listOf(answer))
            assertNull(dao.loadDeferral(linkedOwner, workspaceId, card.cardId))
            assertNull(dao.loadPracticeAnswer(linkedOwner, workspaceId, answer.attemptId))
            val remote = answer.copy(ownerKey = linkedOwner, practiceSequenceId = 7L, answeredAtServerIso = "1970-01-02T00:00:03Z")
            val local = answer.copy(ownerKey = linkedOwner)
            val hold = deferral.copy(ownerKey = linkedOwner, deferralId = "opaque")
            dao.upsertDeferral(hold)
            dao.savePracticeAnswers(linkedOwner, workspaceId, listOf(local))
            sync.saveReviewDeferralSnapshot(ReviewDeferralSnapshot(linkedOwner, workspaceId, 42L))
            database.withTransaction {
                assertEquals(0, dao.savePracticeAnswers(linkedOwner, workspaceId, listOf(remote, local)))
                sync.savePracticeHistoryCheckpoint(PracticeHistoryCheckpoint(linkedOwner, workspaceId, 7L, true))
            }
            sync.deleteReviewModeScope(ownerKey, workspaceId)
            assertNull(dao.loadDeferral(ownerKey, workspaceId, card.cardId))
            assertNull(dao.loadPracticeAnswer(ownerKey, workspaceId, answer.attemptId))
            assertNull(sync.loadReviewModeSyncState(ownerKey, workspaceId))
            assertEquals(hold, dao.loadDeferralById(linkedOwner, workspaceId, "opaque"))
            assertEquals(listOf(remote), dao.loadPracticeHistory(linkedOwner, workspaceId, 0L, 2))
            assertEquals(listOf(remote), dao.loadPracticeAnswersForDate(linkedOwner, workspaceId, answer.localDate, Long.MAX_VALUE, "", 2))
            val state = requireNotNull(sync.loadReviewModeSyncState(linkedOwner, workspaceId))
            assertEquals(42L, state.reviewDeferralsSnapshotHotChangeId)
            assertEquals(7L, state.lastPracticeSequenceId)
            assertEquals(true, state.hasHydratedPracticeHistory)
            assertEquals(1L, state.deferralRevision)
            assertEquals(2L, state.practiceRevision)
        }
    }

    @Test
    fun reopenedPracticeHistoryPagesIncludeOfflineAndSyncedAnswersInScope() = runBlocking {
        val workspaceId = workspace.workspaceId
        val otherWorkspaceId = "other-workspace"
        val nextDay = answer.copy(
            attemptId = "80bb87f2-e0f2-4c38-8207-0c94833f5abe", answeredAtMillis = 86_401_000L,
            timeZone = "UTC", localDate = "1970-01-02"
        )
        val tied = answer.copy(
            attemptId = "a0bb87f2-e0f2-4c38-8207-0c94833f5abe",
            practiceSequenceId = 7L, answeredAtServerIso = "1970-01-02T00:00:03Z"
        )
        val earlier = answer.copy(
            attemptId = "b0bb87f2-e0f2-4c38-8207-0c94833f5abe", answeredAtMillis = 86_401_000L,
            practiceSequenceId = 8L, answeredAtServerIso = "1970-01-02T00:00:04Z"
        )
        withDatabase { database ->
            database.workspaceDao().insertWorkspace(workspace)
            database.workspaceDao().insertWorkspace(workspace.copy(workspaceId = otherWorkspaceId))
            val dao = database.reviewModeDao()
            dao.savePracticeAnswers(ownerKey, workspaceId, listOf(answer, earlier, tied, nextDay))
            val otherAnswers = listOf(nextDay, answer)
            dao.savePracticeAnswers(linkedOwner, workspaceId, otherAnswers.map { it.copy(ownerKey = linkedOwner) })
            dao.savePracticeAnswers(ownerKey, otherWorkspaceId, otherAnswers.map { it.copy(workspaceId = otherWorkspaceId) })
        }

        withDatabase { database ->
            val dao = database.reviewModeDao()
            val first = dao.loadLocalPracticeHistory(ownerKey, workspaceId, null, 2)
            assertEquals(listOf(nextDay, tied), first)
            val second = dao.loadLocalPracticeHistory(ownerKey, workspaceId, first.last(), 2)
            assertEquals(listOf(answer, earlier), second)
            assertEquals(emptyList<PracticeAnswerEntity>(), dao.loadLocalPracticeHistory(ownerKey, workspaceId, second.last(), 2))
            assertEquals(listOf(tied, answer), dao.loadLocalPracticeHistory(ownerKey, workspaceId, nextDay, 2))
            assertEquals(listOf(tied, earlier), dao.loadPracticeHistory(ownerKey, workspaceId, 0L, 4))
        }
    }

    private fun assertEmptyStreams(database: AppDatabase) {
        val sqlite = database.openHelper.writableDatabase
        assertEquals(38, sqlite.version)
        for (table in listOf(
            "review_deferrals", "practice_answers", "review_mode_sync_state",
            "progress_personal_reviews", "study_pending", "study_pulls", "study_invalidations",
            "study_schedule_receipts", "study_cancellations", "study_state"
        )) {
            assertEquals(0L, readMigrationSingleLong(sqlite, "SELECT COUNT(*) FROM $table"))
        }
    }

    private suspend fun withDatabase(block: suspend (AppDatabase) -> Unit) {
        val database = Room.databaseBuilder(context, AppDatabase::class.java, databaseName)
            .addMigrations(*createAppDatabaseMigrations())
            .build()
        try {
            block(database)
        } finally {
            database.close()
        }
    }
}
