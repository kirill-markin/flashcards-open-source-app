package com.flashcardsopensourceapp.data.local.database.migrations

import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import com.flashcardsopensourceapp.data.local.database.entities.cardsRecentlyReviewedDueIndexName
import com.flashcardsopensourceapp.data.local.database.entities.cardsReviewQueueIndexName
import com.flashcardsopensourceapp.data.local.model.cards.decodeCardMetadataJson

private const val androidInstallationId: String = "android-installation"

fun createAppDatabaseMigrations(): Array<Migration> {
    return arrayOf(
        migration2To3,
        migration3To4,
        migration4To5,
        migration5To6,
        migration6To7,
        migration7To8,
        migration8To9,
        migration9To10,
        migration10To11,
        migration11To12,
        migration12To13,
        migration13To14,
        migration14To15,
        migration15To16,
        migration16To17,
        migration17To18,
        migration18To19,
        migration19To20,
        migration20To21,
        migration21To22,
        migration22To23,
        migration23To24,
        migration24To25,
        migration25To26,
        migration26To27,
        migration27To28,
        migration28To29,
        migration29To30,
        migration30To31,
        migration31To32,
        migration32To33,
        migration33To34,
        migration34To35,
        migration35To36,
        migration36To37,
        migration37To38
    )
}

val migration2To3: Migration = object : Migration(2, 3) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE cards ADD COLUMN dueAtMillis INTEGER")
        db.execSQL("ALTER TABLE cards ADD COLUMN reps INTEGER NOT NULL DEFAULT 0")
        db.execSQL("ALTER TABLE cards ADD COLUMN lapses INTEGER NOT NULL DEFAULT 0")
        db.execSQL("ALTER TABLE cards ADD COLUMN fsrsCardState TEXT NOT NULL DEFAULT 'NEW'")
        db.execSQL("ALTER TABLE cards ADD COLUMN fsrsStepIndex INTEGER")
        db.execSQL("ALTER TABLE cards ADD COLUMN fsrsStability REAL")
        db.execSQL("ALTER TABLE cards ADD COLUMN fsrsDifficulty REAL")
        db.execSQL("ALTER TABLE cards ADD COLUMN fsrsLastReviewedAtMillis INTEGER")
        db.execSQL("ALTER TABLE cards ADD COLUMN fsrsScheduledDays INTEGER")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS workspace_scheduler_settings (
                workspaceId TEXT NOT NULL PRIMARY KEY,
                algorithm TEXT NOT NULL,
                desiredRetention REAL NOT NULL,
                learningStepsMinutesJson TEXT NOT NULL,
                relearningStepsMinutesJson TEXT NOT NULL,
                maximumIntervalDays INTEGER NOT NULL,
                enableFuzz INTEGER NOT NULL,
                updatedAtMillis INTEGER NOT NULL,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO workspace_scheduler_settings (
                workspaceId,
                algorithm,
                desiredRetention,
                learningStepsMinutesJson,
                relearningStepsMinutesJson,
                maximumIntervalDays,
                enableFuzz,
                updatedAtMillis
            )
            SELECT
                workspaceId,
                'fsrs-6',
                0.9,
                '[1,10]',
                '[10]',
                36500,
                1,
                createdAtMillis
            FROM workspaces
            """.trimIndent()
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS index_workspace_scheduler_settings_workspaceId ON workspace_scheduler_settings(workspaceId)"
        )
    }
}

val migration3To4: Migration = object : Migration(3, 4) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE cards ADD COLUMN deletedAtMillis INTEGER")
        db.execSQL("ALTER TABLE decks ADD COLUMN deletedAtMillis INTEGER")

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS review_logs_v4 (
                reviewLogId TEXT NOT NULL PRIMARY KEY,
                workspaceId TEXT NOT NULL,
                cardId TEXT NOT NULL,
                replicaId TEXT NOT NULL,
                clientEventId TEXT NOT NULL,
                rating TEXT NOT NULL,
                reviewedAtMillis INTEGER NOT NULL,
                reviewedAtServerIso TEXT NOT NULL,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE,
                FOREIGN KEY(cardId) REFERENCES cards(cardId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO review_logs_v4 (
                reviewLogId,
                workspaceId,
                cardId,
                replicaId,
                clientEventId,
                rating,
                reviewedAtMillis,
                reviewedAtServerIso
            )
            SELECT
                reviewLogId,
                workspaceId,
                cardId,
                '$androidInstallationId',
                reviewLogId,
                rating,
                reviewedAtMillis,
                '1970-01-01T00:00:00Z'
            FROM review_logs
            """.trimIndent()
        )
        db.execSQL("DROP TABLE review_logs")
        db.execSQL("ALTER TABLE review_logs_v4 RENAME TO review_logs")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_review_logs_workspaceId ON review_logs(workspaceId)")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_review_logs_cardId ON review_logs(cardId)")

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS outbox_entries_v4 (
                outboxEntryId TEXT NOT NULL PRIMARY KEY,
                workspaceId TEXT NOT NULL,
                installationId TEXT NOT NULL,
                entityType TEXT NOT NULL,
                entityId TEXT NOT NULL,
                operationType TEXT NOT NULL,
                payloadJson TEXT NOT NULL,
                clientUpdatedAtIso TEXT NOT NULL,
                createdAtMillis INTEGER NOT NULL,
                attemptCount INTEGER NOT NULL,
                lastError TEXT,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO outbox_entries_v4 (
                outboxEntryId,
                workspaceId,
                installationId,
                entityType,
                entityId,
                operationType,
                payloadJson,
                clientUpdatedAtIso,
                createdAtMillis,
                attemptCount,
                lastError
            )
            SELECT
                outboxEntryId,
                workspaceId,
                '$androidInstallationId',
                'workspace_scheduler_settings',
                workspaceId,
                operationType,
                payloadJson,
                '1970-01-01T00:00:00Z',
                createdAtMillis,
                0,
                NULL
            FROM outbox_entries
            """.trimIndent()
        )
        db.execSQL("DROP TABLE outbox_entries")
        db.execSQL("ALTER TABLE outbox_entries_v4 RENAME TO outbox_entries")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_outbox_entries_workspaceId ON outbox_entries(workspaceId)")

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS sync_state_v4 (
                workspaceId TEXT NOT NULL PRIMARY KEY,
                lastSyncCursor TEXT,
                lastReviewSequenceId INTEGER NOT NULL,
                hasHydratedHotState INTEGER NOT NULL,
                hasHydratedReviewHistory INTEGER NOT NULL,
                lastSyncAttemptAtMillis INTEGER,
                lastSuccessfulSyncAtMillis INTEGER,
                lastSyncError TEXT
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO sync_state_v4 (
                workspaceId,
                lastSyncCursor,
                lastReviewSequenceId,
                hasHydratedHotState,
                hasHydratedReviewHistory,
                lastSyncAttemptAtMillis,
                lastSuccessfulSyncAtMillis,
                lastSyncError
            )
            SELECT
                workspaceId,
                lastSyncCursor,
                0,
                CASE WHEN lastSyncCursor IS NULL THEN 0 ELSE 1 END,
                0,
                lastSyncAttemptAtMillis,
                NULL,
                NULL
            FROM sync_state
            """.trimIndent()
        )
        db.execSQL("DROP TABLE sync_state")
        db.execSQL("ALTER TABLE sync_state_v4 RENAME TO sync_state")
    }
}

val migration4To5: Migration = object : Migration(4, 5) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS review_logs_v5 (
                reviewLogId TEXT NOT NULL PRIMARY KEY,
                workspaceId TEXT NOT NULL,
                cardId TEXT NOT NULL,
                replicaId TEXT NOT NULL,
                clientEventId TEXT NOT NULL,
                rating TEXT NOT NULL,
                reviewedAtMillis INTEGER NOT NULL,
                reviewedAtServerIso TEXT NOT NULL,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE,
                FOREIGN KEY(cardId) REFERENCES cards(cardId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO review_logs_v5 (
                reviewLogId,
                workspaceId,
                cardId,
                replicaId,
                clientEventId,
                rating,
                reviewedAtMillis,
                reviewedAtServerIso
            )
            SELECT
                reviewLogId,
                workspaceId,
                cardId,
                replicaId,
                clientEventId,
                rating,
                reviewedAtMillis,
                reviewedAtServerIso
            FROM review_logs
            """.trimIndent()
        )
        db.execSQL("DROP TABLE review_logs")
        db.execSQL("ALTER TABLE review_logs_v5 RENAME TO review_logs")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_review_logs_workspaceId ON review_logs(workspaceId)")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_review_logs_cardId ON review_logs(cardId)")

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS outbox_entries_v5 (
                outboxEntryId TEXT NOT NULL PRIMARY KEY,
                workspaceId TEXT NOT NULL,
                installationId TEXT NOT NULL,
                entityType TEXT NOT NULL,
                entityId TEXT NOT NULL,
                operationType TEXT NOT NULL,
                payloadJson TEXT NOT NULL,
                clientUpdatedAtIso TEXT NOT NULL,
                createdAtMillis INTEGER NOT NULL,
                attemptCount INTEGER NOT NULL,
                lastError TEXT,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO outbox_entries_v5 (
                outboxEntryId,
                workspaceId,
                installationId,
                entityType,
                entityId,
                operationType,
                payloadJson,
                clientUpdatedAtIso,
                createdAtMillis,
                attemptCount,
                lastError
            )
            SELECT
                outboxEntryId,
                workspaceId,
                installationId,
                entityType,
                entityId,
                operationType,
                payloadJson,
                clientUpdatedAtIso,
                createdAtMillis,
                attemptCount,
                lastError
            FROM outbox_entries
            """.trimIndent()
        )
        db.execSQL("DROP TABLE outbox_entries")
        db.execSQL("ALTER TABLE outbox_entries_v5 RENAME TO outbox_entries")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_outbox_entries_workspaceId ON outbox_entries(workspaceId)")
    }
}

val migration5To6: Migration = object : Migration(5, 6) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS app_local_settings (
                settingsId INTEGER NOT NULL PRIMARY KEY,
                installationId TEXT NOT NULL,
                cloudState TEXT NOT NULL,
                linkedUserId TEXT,
                linkedWorkspaceId TEXT,
                linkedEmail TEXT,
                activeWorkspaceId TEXT,
                updatedAtMillis INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }
}

val migration6To7: Migration = object : Migration(6, 7) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_snapshot_cache (
                scopeKey TEXT NOT NULL PRIMARY KEY,
                scopeId TEXT NOT NULL,
                timeZone TEXT NOT NULL,
                fromLocalDate TEXT NOT NULL,
                toLocalDate TEXT NOT NULL,
                generatedAt TEXT,
                summaryCurrentStreakDays INTEGER,
                summaryHasReviewedToday INTEGER,
                summaryLastReviewedOn TEXT,
                summaryActiveReviewDays INTEGER,
                dailyReviewsJson TEXT NOT NULL,
                updatedAtMillis INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }
}

val migration7To8: Migration = object : Migration(7, 8) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_snapshot_cache_v8 (
                scopeKey TEXT NOT NULL PRIMARY KEY,
                scopeId TEXT NOT NULL,
                timeZone TEXT NOT NULL,
                fromLocalDate TEXT NOT NULL,
                toLocalDate TEXT NOT NULL,
                generatedAt TEXT,
                summaryCurrentStreakDays INTEGER,
                summaryHasReviewedToday INTEGER,
                summaryLastReviewedOn TEXT,
                summaryActiveReviewDays INTEGER,
                dailyReviewsJson TEXT NOT NULL,
                updatedAtMillis INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO progress_snapshot_cache_v8 (
                scopeKey,
                scopeId,
                timeZone,
                fromLocalDate,
                toLocalDate,
                generatedAt,
                summaryCurrentStreakDays,
                summaryHasReviewedToday,
                summaryLastReviewedOn,
                summaryActiveReviewDays,
                dailyReviewsJson,
                updatedAtMillis
            )
            SELECT
                scopeKey,
                scopeId,
                timeZone,
                fromLocalDate,
                toLocalDate,
                generatedAt,
                NULL,
                NULL,
                NULL,
                NULL,
                dailyReviewsJson,
                updatedAtMillis
            FROM progress_snapshot_cache
            """.trimIndent()
        )
        db.execSQL("DROP TABLE progress_snapshot_cache")
        db.execSQL("ALTER TABLE progress_snapshot_cache_v8 RENAME TO progress_snapshot_cache")
    }
}

val migration8To9: Migration = object : Migration(8, 9) {
    override fun migrate(db: SupportSQLiteDatabase) {
        val escapedTimeZone = java.time.ZoneId.systemDefault().id.replace("'", "''")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_local_day_counts (
                timeZone TEXT NOT NULL,
                workspaceId TEXT NOT NULL,
                localDate TEXT NOT NULL,
                reviewCount INTEGER NOT NULL,
                PRIMARY KEY(timeZone, workspaceId, localDate),
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_progress_local_day_counts_workspaceId
            ON progress_local_day_counts(workspaceId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_progress_local_day_counts_timeZone
            ON progress_local_day_counts(timeZone)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_review_history_state (
                workspaceId TEXT NOT NULL PRIMARY KEY,
                historyVersion INTEGER NOT NULL,
                reviewLogCount INTEGER NOT NULL,
                maxReviewedAtMillis INTEGER NOT NULL,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_progress_review_history_state_workspaceId
            ON progress_review_history_state(workspaceId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_local_cache_state (
                timeZone TEXT NOT NULL,
                workspaceId TEXT NOT NULL,
                historyVersion INTEGER NOT NULL,
                updatedAtMillis INTEGER NOT NULL,
                PRIMARY KEY(timeZone, workspaceId),
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_progress_local_cache_state_workspaceId
            ON progress_local_cache_state(workspaceId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_progress_local_cache_state_timeZone
            ON progress_local_cache_state(timeZone)
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO progress_review_history_state (
                workspaceId,
                historyVersion,
                reviewLogCount,
                maxReviewedAtMillis
            )
            SELECT
                workspaceId,
                COUNT(*) AS historyVersion,
                COUNT(*) AS reviewLogCount,
                MAX(reviewedAtMillis) AS maxReviewedAtMillis
            FROM review_logs
            GROUP BY workspaceId
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO progress_local_day_counts (
                timeZone,
                workspaceId,
                localDate,
                reviewCount
            )
            SELECT
                '$escapedTimeZone',
                workspaceId,
                date(reviewedAtMillis / 1000, 'unixepoch', 'localtime'),
                COUNT(*)
            FROM review_logs
            GROUP BY workspaceId, date(reviewedAtMillis / 1000, 'unixepoch', 'localtime')
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO progress_local_cache_state (
                timeZone,
                workspaceId,
                historyVersion,
                updatedAtMillis
            )
            SELECT
                '$escapedTimeZone',
                workspaceId,
                historyVersion,
                maxReviewedAtMillis
            FROM progress_review_history_state
            """.trimIndent()
        )
    }
}

val migration9To10: Migration = object : Migration(9, 10) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_summary_cache (
                scopeKey TEXT NOT NULL PRIMARY KEY,
                scopeId TEXT NOT NULL,
                timeZone TEXT NOT NULL,
                generatedAt TEXT,
                currentStreakDays INTEGER NOT NULL,
                hasReviewedToday INTEGER NOT NULL,
                lastReviewedOn TEXT,
                activeReviewDays INTEGER NOT NULL,
                updatedAtMillis INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_series_cache (
                scopeKey TEXT NOT NULL PRIMARY KEY,
                scopeId TEXT NOT NULL,
                timeZone TEXT NOT NULL,
                fromLocalDate TEXT NOT NULL,
                toLocalDate TEXT NOT NULL,
                generatedAt TEXT,
                dailyReviewsJson TEXT NOT NULL,
                updatedAtMillis INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO progress_series_cache (
                scopeKey,
                scopeId,
                timeZone,
                fromLocalDate,
                toLocalDate,
                generatedAt,
                dailyReviewsJson,
                updatedAtMillis
            )
            SELECT
                scopeKey,
                scopeId,
                timeZone,
                fromLocalDate,
                toLocalDate,
                generatedAt,
                dailyReviewsJson,
                updatedAtMillis
            FROM progress_snapshot_cache
            """.trimIndent()
        )
        db.execSQL("DROP TABLE progress_snapshot_cache")
    }
}

val migration10To11: Migration = object : Migration(10, 11) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS index_review_logs_reviewedAtMillis ON review_logs(reviewedAtMillis)"
        )
    }
}

val migration11To12: Migration = object : Migration(11, 12) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE sync_state ADD COLUMN blockedInstallationId TEXT")
    }
}

val migration12To13: Migration = object : Migration(12, 13) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE sync_state ADD COLUMN pendingReviewHistoryImport INTEGER NOT NULL DEFAULT 0")
    }
}

val migration13To14: Migration = object : Migration(13, 14) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS $cardsReviewQueueIndexName
            ON cards(workspaceId, dueAtMillis, createdAtMillis, cardId)
            """.trimIndent()
        )
    }
}

val migration14To15: Migration = object : Migration(14, 15) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_review_schedule_cache (
                scopeKey TEXT NOT NULL PRIMARY KEY,
                scopeId TEXT NOT NULL,
                timeZone TEXT NOT NULL,
                referenceLocalDate TEXT NOT NULL,
                generatedAt TEXT,
                totalCards INTEGER NOT NULL,
                bucketsJson TEXT NOT NULL,
                updatedAtMillis INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }
}

val migration15To16: Migration = object : Migration(15, 16) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            "ALTER TABLE outbox_entries ADD COLUMN affectsReviewSchedule INTEGER NOT NULL DEFAULT 0"
        )
        db.execSQL(
            """
            -- Conservative backfill: legacy card/upsert outbox rows pre-date the
            -- affectsReviewSchedule column, so mark them as schedule-affecting to
            -- avoid skipping FSRS/queue invalidations on first sync after upgrade.
            UPDATE outbox_entries
            SET affectsReviewSchedule = 1
            WHERE entityType = 'card' AND operationType = 'upsert'
            """.trimIndent()
        )
    }
}

val migration16To17: Migration = object : Migration(16, 17) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS $cardsRecentlyReviewedDueIndexName
            ON cards(workspaceId, fsrsLastReviewedAtMillis, dueAtMillis, createdAtMillis, cardId)
            """.trimIndent()
        )
    }
}

val migration17To18: Migration = object : Migration(17, 18) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN reviewHistoryWatermarksJson TEXT NOT NULL DEFAULT '[]'
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_series_cache
            ADD COLUMN reviewHistoryWatermarksJson TEXT NOT NULL DEFAULT '[]'
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_review_schedule_cache
            ADD COLUMN reviewHistoryWatermarksJson TEXT NOT NULL DEFAULT '[]'
            """.trimIndent()
        )
    }
}

val migration18To19: Migration = object : Migration(18, 19) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_leaderboard_cache (
                scopeKey TEXT NOT NULL PRIMARY KEY,
                scopeId TEXT NOT NULL,
                payloadJson TEXT NOT NULL,
                updatedAtMillis INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }
}

val migration19To20: Migration = object : Migration(19, 20) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            "ALTER TABLE progress_local_day_counts ADD COLUMN againCount INTEGER NOT NULL DEFAULT 0"
        )
        db.execSQL(
            "ALTER TABLE progress_local_day_counts ADD COLUMN hardCount INTEGER NOT NULL DEFAULT 0"
        )
        db.execSQL(
            "ALTER TABLE progress_local_day_counts ADD COLUMN goodCount INTEGER NOT NULL DEFAULT 0"
        )
        db.execSQL(
            "ALTER TABLE progress_local_day_counts ADD COLUMN easyCount INTEGER NOT NULL DEFAULT 0"
        )
        db.execSQL("DELETE FROM progress_local_cache_state")
    }
}

val migration20To21: Migration = object : Migration(20, 21) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("DELETE FROM progress_summary_cache")
        db.execSQL("DELETE FROM progress_series_cache")
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN longestStreakDays INTEGER NOT NULL DEFAULT 0
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN streakFreezeAvailableCredits INTEGER NOT NULL DEFAULT 0
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN streakFreezeCapacity INTEGER NOT NULL DEFAULT 0
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN streakFreezeBalanceUnits INTEGER NOT NULL DEFAULT 0
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN streakFreezeUnitsPerCredit INTEGER NOT NULL DEFAULT 1
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN streakFreezeNextCreditProgressUnits INTEGER NOT NULL DEFAULT 0
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN streakFreezeNextCreditRequiredUnits INTEGER NOT NULL DEFAULT 1
            """.trimIndent()
        )
        db.execSQL(
            """
            ALTER TABLE progress_series_cache
            ADD COLUMN streakDaysJson TEXT NOT NULL DEFAULT '[]'
            """.trimIndent()
        )
    }
}

val migration21To22: Migration = object : Migration(21, 22) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("DELETE FROM progress_summary_cache")
        db.execSQL(
            """
            ALTER TABLE progress_summary_cache
            ADD COLUMN streakFreezeEarnedUnitsPerStreakDay INTEGER NOT NULL DEFAULT 1
            """.trimIndent()
        )
    }
}

val migration22To23: Migration = object : Migration(22, 23) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE review_logs ADD COLUMN reviewedTimeZone TEXT")
    }
}

val migration23To24: Migration = object : Migration(23, 24) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS progress_streak_leaderboard_cache (
                scopeKey TEXT NOT NULL PRIMARY KEY,
                scopeId TEXT NOT NULL,
                payloadJson TEXT NOT NULL,
                updatedAtMillis INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }
}

val migration26To27: Migration = object : Migration(26, 27) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS media_assets (
                mediaAssetId TEXT NOT NULL PRIMARY KEY,
                workspaceId TEXT NOT NULL,
                mimeType TEXT NOT NULL,
                sizeBytes INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                sourceUrl TEXT,
                createdAtMillis INTEGER NOT NULL,
                clientUpdatedAtMillis INTEGER NOT NULL,
                lastModifiedByReplicaId TEXT NOT NULL,
                lastOperationId TEXT NOT NULL,
                updatedAtMillis INTEGER NOT NULL,
                deletedAtMillis INTEGER,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS index_media_assets_workspaceId ON media_assets(workspaceId)")
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_media_assets_workspaceId_updatedAtMillis_mediaAssetId
            ON media_assets(workspaceId, updatedAtMillis, mediaAssetId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_media_assets_workspaceId_sha256_mediaAssetId
            ON media_assets(workspaceId, sha256, mediaAssetId)
            """.trimIndent()
        )
        db.execSQL(
            """
            UPDATE sync_state
            SET lastSyncCursor = NULL,
                hasHydratedHotState = 0
            WHERE hasHydratedHotState = 1
            """.trimIndent()
        )
    }
}

val migration27To28: Migration = object : Migration(27, 28) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS media_assets_v28 (
                mediaAssetId TEXT NOT NULL PRIMARY KEY,
                workspaceId TEXT NOT NULL,
                mimeType TEXT NOT NULL,
                sizeBytes INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                sourceUrl TEXT,
                createdAtMillis INTEGER NOT NULL,
                clientUpdatedAtMillis INTEGER NOT NULL,
                lastModifiedByReplicaId TEXT NOT NULL,
                lastOperationId TEXT NOT NULL,
                updatedAtMillis INTEGER NOT NULL,
                deletedAtMillis INTEGER,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            INSERT INTO media_assets_v28 (
                mediaAssetId,
                workspaceId,
                mimeType,
                sizeBytes,
                sha256,
                sourceUrl,
                createdAtMillis,
                clientUpdatedAtMillis,
                lastModifiedByReplicaId,
                lastOperationId,
                updatedAtMillis,
                deletedAtMillis
            )
            SELECT
                mediaAssetId,
                workspaceId,
                mimeType,
                sizeBytes,
                sha256,
                sourceUrl,
                createdAtMillis,
                clientUpdatedAtMillis,
                lastModifiedByReplicaId,
                lastOperationId,
                updatedAtMillis,
                deletedAtMillis
            FROM media_assets
            """.trimIndent()
        )
        db.execSQL("DROP TABLE media_assets")
        db.execSQL("ALTER TABLE media_assets_v28 RENAME TO media_assets")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_media_assets_workspaceId ON media_assets(workspaceId)")
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_media_assets_workspaceId_updatedAtMillis_mediaAssetId
            ON media_assets(workspaceId, updatedAtMillis, mediaAssetId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_media_assets_workspaceId_sha256_mediaAssetId
            ON media_assets(workspaceId, sha256, mediaAssetId)
            """.trimIndent()
        )
    }
}

val migration28To29: Migration = object : Migration(28, 29) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS media_blob_cache (
                sha256 TEXT NOT NULL PRIMARY KEY,
                mimeType TEXT NOT NULL,
                sizeBytes INTEGER NOT NULL,
                localRelativePath TEXT NOT NULL,
                createdAtMillis INTEGER NOT NULL,
                lastAccessedAtMillis INTEGER NOT NULL,
                sourceMediaAssetId TEXT
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS index_media_blob_cache_localRelativePath
            ON media_blob_cache(localRelativePath)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_media_blob_cache_sourceMediaAssetId
            ON media_blob_cache(sourceMediaAssetId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_media_blob_cache_lastAccessedAtMillis
            ON media_blob_cache(lastAccessedAtMillis)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS media_transfer_queue (
                transferId TEXT NOT NULL PRIMARY KEY,
                workspaceId TEXT NOT NULL,
                mediaAssetId TEXT NOT NULL,
                kind TEXT NOT NULL,
                status TEXT NOT NULL,
                sha256 TEXT NOT NULL,
                mimeType TEXT NOT NULL,
                sizeBytes INTEGER NOT NULL,
                localRelativePath TEXT NOT NULL,
                attemptCount INTEGER NOT NULL,
                nextAttemptAtMillis INTEGER NOT NULL,
                lastError TEXT,
                createdAtMillis INTEGER NOT NULL,
                updatedAtMillis INTEGER NOT NULL,
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS index_media_transfer_queue_workspaceId ON media_transfer_queue(workspaceId)")
        db.execSQL(
            """
            CREATE INDEX IF NOT EXISTS index_media_transfer_queue_workspaceId_status_nextAttemptAtMillis_createdAtMillis
            ON media_transfer_queue(workspaceId, status, nextAttemptAtMillis, createdAtMillis)
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS index_media_transfer_queue_sha256 ON media_transfer_queue(sha256)")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_media_transfer_queue_mediaAssetId ON media_transfer_queue(mediaAssetId)")
    }
}

val migration29To30: Migration = object : Migration(29, 30) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("DELETE FROM progress_local_cache_state")
        db.execSQL("DELETE FROM progress_local_day_counts")
    }
}

val migration30To31: Migration = object : Migration(30, 31) {
    override fun migrate(db: SupportSQLiteDatabase) {
        val hexDigit = "[0-9a-f]"
        val uuidGlob = listOf(8, 4, 4, 4, 12).joinToString("-") { length -> hexDigit.repeat(length) }
        val timestampConflict = "Session creation retry does not match the committed immutable input. " +
            "sessionId=$uuidGlob conflictingFields=clientUpdatedAt"
        db.execSQL(
            """
            UPDATE main.media_transfer_queue
            SET status = 'queued', nextAttemptAtMillis = 0, lastError = NULL
            WHERE kind = 'upload' AND status = 'failed'
                AND (lastError GLOB ? OR lastError GLOB ?)
            """.trimIndent(),
            arrayOf(timestampConflict, "$timestampConflict Reference: $uuidGlob")
        )
    }
}

val migration31To32: Migration = object : Migration(31, 32) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE progress_summary_cache ADD COLUMN insightsJson TEXT")
    }
}

val migration32To33: Migration = object : Migration(32, 33) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE cards ADD COLUMN status TEXT NOT NULL DEFAULT 'active'")
        db.execSQL("ALTER TABLE main.cards ADD COLUMN lastSyncedOperationId TEXT")
        // Older clients may have acknowledged a suspension without storing it. Restart only hot hydration
        // so canonical winners preceding the saved cursor can also replay after pending outbox rows drain.
        db.execSQL("UPDATE sync_state SET lastSyncCursor = NULL, hasHydratedHotState = 0")
    }
}

val migration33To34: Migration = object : Migration(33, 34) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE main.card_addition_guide_refresh (" +
                "accountKey TEXT NOT NULL PRIMARY KEY, revision TEXT NOT NULL, latestAdditionAt TEXT, " +
                "settings_completed INTEGER, settings_previousCompleted INTEGER, settings_previousCutoff TEXT)"
        )
    }
}

val migration34To35: Migration = object : Migration(34, 35) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE main.review_mode_sync_state (
                ownerKey TEXT NOT NULL,
                workspaceId TEXT NOT NULL,
                lastPracticeSequenceId INTEGER NOT NULL DEFAULT 0,
                hasHydratedPracticeHistory INTEGER NOT NULL DEFAULT 0,
                reviewDeferralsSnapshotHotChangeId INTEGER,
                deferralRevision INTEGER NOT NULL DEFAULT 0,
                practiceRevision INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(ownerKey, workspaceId),
                FOREIGN KEY(workspaceId) REFERENCES workspaces(workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX main.index_review_mode_sync_state_workspaceId ON review_mode_sync_state(workspaceId)")
        db.execSQL(
            """
            CREATE TABLE main.review_deferrals (
                ownerKey TEXT NOT NULL,
                workspaceId TEXT NOT NULL,
                cardId TEXT NOT NULL,
                deferralId TEXT,
                deferredUntilMillis INTEGER,
                clientUpdatedAtMillis INTEGER NOT NULL,
                lastModifiedByReplicaId TEXT NOT NULL,
                lastOperationId TEXT NOT NULL,
                fsrsLastReviewedAtMillis INTEGER,
                maintenanceRevision INTEGER,
                deletedAtMillis INTEGER,
                PRIMARY KEY(ownerKey, workspaceId, cardId),
                FOREIGN KEY(ownerKey, workspaceId) REFERENCES review_mode_sync_state(ownerKey, workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE UNIQUE INDEX main.index_review_deferrals_ownerKey_workspaceId_deferralId
            ON review_deferrals(ownerKey, workspaceId, deferralId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX main.index_review_deferrals_ownerKey_workspaceId_deletedAtMillis_deferredUntilMillis_cardId
            ON review_deferrals(ownerKey, workspaceId, deletedAtMillis, deferredUntilMillis, cardId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE main.practice_answers (
                ownerKey TEXT NOT NULL,
                workspaceId TEXT NOT NULL,
                attemptId TEXT NOT NULL,
                cardId TEXT NOT NULL,
                sessionId TEXT NOT NULL,
                rating INTEGER NOT NULL,
                answeredAtMillis INTEGER NOT NULL,
                timeZone TEXT NOT NULL,
                localDate TEXT NOT NULL,
                answeredAtServerIso TEXT,
                practiceSequenceId INTEGER,
                delaySeconds INTEGER NOT NULL,
                shownEarly INTEGER NOT NULL,
                PRIMARY KEY(ownerKey, workspaceId, attemptId),
                FOREIGN KEY(ownerKey, workspaceId) REFERENCES review_mode_sync_state(ownerKey, workspaceId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE UNIQUE INDEX main.index_practice_answers_ownerKey_workspaceId_practiceSequenceId
            ON practice_answers(ownerKey, workspaceId, practiceSequenceId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX main.index_practice_answers_ownerKey_workspaceId_localDate_answeredAtMillis_attemptId
            ON practice_answers(ownerKey, workspaceId, localDate, answeredAtMillis, attemptId)
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE INDEX main.index_practice_answers_ownerKey_workspaceId_cardId_answeredAtMillis_attemptId
            ON practice_answers(ownerKey, workspaceId, cardId, answeredAtMillis, attemptId)
            """.trimIndent()
        )
    }
}

val migration35To36: Migration = object : Migration(35, 36) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("""
            CREATE TABLE main.progress_personal_reviews (
                ownerKey TEXT NOT NULL, workspaceId TEXT NOT NULL, actionId TEXT NOT NULL, reviewedAtMillis INTEGER NOT NULL,
                localDate TEXT, rating TEXT NOT NULL, afterSequence INTEGER NOT NULL, throughSequence INTEGER,
                dispatched INTEGER NOT NULL, PRIMARY KEY(ownerKey, workspaceId, actionId),
                FOREIGN KEY(ownerKey, workspaceId) REFERENCES review_mode_sync_state(ownerKey, workspaceId) ON DELETE CASCADE
            )
        """)
        db.execSQL("""
            CREATE INDEX main.index_progress_personal_reviews_ownerKey_workspaceId_localDate
            ON progress_personal_reviews(ownerKey, workspaceId, localDate)
        """)
        db.execSQL("""
            CREATE INDEX main.index_progress_personal_reviews_ownerKey_workspaceId_throughSequence
            ON progress_personal_reviews(ownerKey, workspaceId, throughSequence)
        """)
        db.execSQL("ALTER TABLE main.practice_answers ADD COLUMN progressAfterSequence INTEGER")
        // A legacy push may have reached the server before the process recorded any attempt.
        db.execSQL("""
            UPDATE main.practice_answers SET progressAfterSequence = 0
            WHERE practiceSequenceId IS NULL AND answeredAtServerIso IS NULL
        """)
        db.execSQL("DELETE FROM main.progress_local_cache_state")
        db.execSQL("DELETE FROM main.progress_local_day_counts")
        db.execSQL("DELETE FROM main.progress_review_schedule_cache")
        db.execSQL("DELETE FROM main.progress_leaderboard_cache")
        db.execSQL("DELETE FROM main.progress_streak_leaderboard_cache")
        db.execSQL("""
            CREATE TABLE main.study_state (
                ownerKey TEXT NOT NULL, workspaceId TEXT NOT NULL, stackJson TEXT NOT NULL,
                cancellationCursor INTEGER NOT NULL, refreshCardsJson TEXT, reconciliationError TEXT, deviceAheadMillis INTEGER,
                stackReceivedAtMillis INTEGER, replayCancellations INTEGER NOT NULL,
                PRIMARY KEY(ownerKey, workspaceId),
                FOREIGN KEY(ownerKey, workspaceId) REFERENCES review_mode_sync_state(ownerKey, workspaceId) ON DELETE CASCADE
            )
        """)
        db.execSQL("""
            CREATE TABLE main.study_cancellations (
                ownerKey TEXT NOT NULL, workspaceId TEXT NOT NULL, actionId TEXT NOT NULL, kind TEXT NOT NULL,
                pendingUndoId TEXT, confirmedUndoId TEXT, sequenceId INTEGER, afterCancellation INTEGER NOT NULL,
                dispatched INTEGER NOT NULL, PRIMARY KEY(ownerKey, workspaceId, actionId),
                FOREIGN KEY(ownerKey, workspaceId) REFERENCES review_mode_sync_state(ownerKey, workspaceId) ON DELETE CASCADE
            )
        """)
        db.execSQL("""
            CREATE INDEX main.index_study_cancellations_workspaceId_actionId
            ON study_cancellations(workspaceId, actionId)
        """)
        db.execSQL("""
            CREATE TABLE main.study_schedule_receipts (
                ownerKey TEXT NOT NULL, workspaceId TEXT NOT NULL, installationId TEXT NOT NULL, cardId TEXT NOT NULL,
                operationId TEXT NOT NULL, expectedRevision INTEGER NOT NULL,
                PRIMARY KEY(ownerKey, workspaceId, installationId, cardId),
                FOREIGN KEY(ownerKey, workspaceId) REFERENCES review_mode_sync_state(ownerKey, workspaceId) ON DELETE CASCADE
            )
        """)
        db.execSQL("""
            CREATE TABLE main.study_pending (
                operationId TEXT NOT NULL PRIMARY KEY, ownerKey TEXT NOT NULL, workspaceId TEXT NOT NULL,
                cardId TEXT NOT NULL, kind TEXT NOT NULL, predatesRejection INTEGER NOT NULL, dispatched INTEGER NOT NULL,
                FOREIGN KEY(operationId) REFERENCES outbox_entries(outboxEntryId) ON DELETE CASCADE
            )
        """)
        db.execSQL("CREATE INDEX main.index_study_pending_ownerKey_workspaceId_cardId ON study_pending(ownerKey, workspaceId, cardId)")
    }
}

val migration36To37: Migration = object : Migration(36, 37) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("""
            CREATE TABLE main.catalog_review_cards (
                cardId TEXT NOT NULL PRIMARY KEY, importId TEXT NOT NULL,
                FOREIGN KEY(cardId) REFERENCES cards(cardId) ON DELETE CASCADE
            )
        """)
        db.compileStatement("INSERT INTO main.catalog_review_cards(cardId, importId) VALUES (?, ?)").use { insert ->
            db.query("SELECT cardId, metadataJson FROM main.cards").use { rows ->
                while (rows.moveToNext()) {
                    val id = decodeCardMetadataJson(rows.getString(1)).source?.importId ?: continue
                    insert.bindString(1, rows.getString(0))
                    insert.bindString(2, id)
                    insert.executeInsert()
                }
            }
        }
        db.execSQL("CREATE INDEX main.index_catalog_review_cards_importId ON catalog_review_cards(importId)")
    }
}

val migration37To38: Migration = object : Migration(37, 38) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("""
            CREATE TABLE main.study_invalidations (
                operationId TEXT NOT NULL PRIMARY KEY, refused INTEGER NOT NULL,
                FOREIGN KEY(operationId) REFERENCES outbox_entries(outboxEntryId) ON DELETE CASCADE
            )
        """)
        db.execSQL("""
            CREATE INDEX main.index_outbox_entries_workspaceId_entityType_entityId
            ON outbox_entries(workspaceId, entityType, entityId)
        """)
        db.execSQL("""
            CREATE TABLE main.study_pulls (
                ownerKey TEXT NOT NULL, workspaceId TEXT NOT NULL, requestId TEXT NOT NULL, afterCancellation INTEGER NOT NULL,
                PRIMARY KEY(ownerKey, workspaceId),
                FOREIGN KEY(ownerKey, workspaceId) REFERENCES review_mode_sync_state(ownerKey, workspaceId) ON DELETE CASCADE
            )
        """)
    }
}
