import Foundation

private struct DueAtMillisMigrationRow {
    let cardId: String
    let dueAt: String
}

private struct FsrsLastReviewedAtMillisMigrationRow {
    let cardId: String
    let fsrsLastReviewedAt: String
}

private struct LegacyEffortCardMigrationRow {
    let cardId: String
    let tagsJson: String
    let effortLevel: String
}

private struct LegacyEffortDeckMigrationRow {
    let deckId: String
    let filterDefinitionJson: String
}

private struct CardMetadataMigrationRow {
    let cardId: String
    let createdAt: String
}

struct LocalDatabaseMigrator {
    let core: DatabaseCore

    func migrate() throws {
        var schemaVersion = try self.loadSchemaVersion()
        let hasPreFullFsrsSchema = try self.hasPreFullFsrsSchema()
        if schemaVersion > 0 && schemaVersion < 4 {
            throw self.unsupportedLegacySchemaError(reason: "schema version \(schemaVersion)")
        } else if schemaVersion == 0 && hasPreFullFsrsSchema {
            throw self.unsupportedLegacySchemaError(reason: "pre-full-fsrs schema")
        }

        if schemaVersion == 0 {
            try self.core.inTransaction {
                try self.createCurrentSchema()
            }
            return
        }

        let startingSchemaVersion = schemaVersion
        while schemaVersion < LocalDatabaseSchema.currentVersion {
            switch schemaVersion {
            case 4:
                try self.migrateSchemaVersion4To5()
                schemaVersion = 5
            case 5:
                try self.migrateSchemaVersion5To6()
                schemaVersion = 6
            case 6:
                try self.migrateSchemaVersion6To7()
                schemaVersion = 7
            case 7:
                try self.migrateSchemaVersion7To8()
                schemaVersion = 8
            case 8:
                try self.migrateSchemaVersion8To9()
                schemaVersion = 9
            case 9:
                try self.migrateSchemaVersion9To10()
                schemaVersion = 10
            case 10:
                try self.migrateSchemaVersion10To11()
                schemaVersion = 11
            case 11:
                try self.migrateSchemaVersion11To12()
                schemaVersion = 12
            case 12:
                try self.migrateSchemaVersion12To13()
                schemaVersion = 13
            case 13:
                try self.migrateSchemaVersion13To14()
                schemaVersion = 14
            case 14:
                try self.migrateSchemaVersion14To15()
                schemaVersion = 15
            case 15:
                try self.migrateSchemaVersion15To16()
                schemaVersion = 16
            case 16:
                try self.migrateSchemaVersion16To17()
                schemaVersion = 17
            case 17:
                try self.migrateSchemaVersion17To18()
                schemaVersion = 18
            case 18:
                try self.migrateSchemaVersion18To19()
                schemaVersion = 19
            case 19:
                try self.migrateSchemaVersion19To20()
                schemaVersion = 20
            case 20:
                try self.migrateSchemaVersion20To21()
                schemaVersion = 21
            case 21:
                try self.migrateSchemaVersion21To22()
                schemaVersion = 22
            case 22:
                try self.migrateSchemaVersion22To23()
                schemaVersion = 23
            case 23:
                try self.migrateSchemaVersion23To24()
                schemaVersion = 24
            case 24:
                try self.migrateSchemaVersion24To25()
                schemaVersion = 25
            case 25:
                try self.migrateSchemaVersion25To26()
                schemaVersion = 26
            case 26:
                try self.migrateSchemaVersion26To27()
                schemaVersion = 27
            case 27:
                try self.migrateSchemaVersion27To28()
                schemaVersion = 28
            case 28:
                try self.migrateSchemaVersion28To29()
                schemaVersion = 29
            case 29:
                try self.migrateSchemaVersion29To30()
                schemaVersion = 30
            case 30:
                try self.migrateSchemaVersion30To31()
                schemaVersion = 31
            case 31:
                try self.migrateSchemaVersion31To32()
                schemaVersion = 32
            case 32:
                schemaVersion = 33
                try self.core.inTransaction {
                    try self.core.executeScript(
                        sql: LocalDatabaseSchema.reviewModesSQL,
                        errorContext: "Failed to create local review deferrals and practice history"
                    )
                    try self.setSchemaVersion(version: schemaVersion)
                }
                continue
            case 33:
                schemaVersion = 34
                try self.core.inTransaction {
                    try self.core.executeScript(sql: LocalDatabaseSchema.studySQL, errorContext: "Failed to create study history")
                    try self.setSchemaVersion(version: schemaVersion)
                }
                continue
            default:
                throw LocalStoreError.database("Unsupported local schema version: \(schemaVersion)")
            }

            try self.setSchemaVersion(version: schemaVersion)
        }

        try self.runBaseSchemaMigrationSQL()

        if startingSchemaVersion < 7 {
            try self.rebuildCardTagsReadModel()
        }
    }

    func createCurrentSchema() throws {
        try self.runBaseSchemaMigrationSQL()
        try self.setSchemaVersion(version: LocalDatabaseSchema.currentVersion)
    }

    func resetLocalSchema() throws {
        try self.core.executeScript(
            sql: LocalDatabaseSchema.resetSQL,
            errorContext: "Failed to reset local schema"
        )
    }

    private func runBaseSchemaMigrationSQL() throws {
        try self.core.executeScript(
            sql: LocalDatabaseSchema.baseMigrationSQL,
            errorContext: "Failed to run local migrations"
        )
    }

    private func migrateSchemaVersion29To30() throws {
        try self.core.inTransaction {
            try self.core.executeScript(
                sql: LocalDatabaseSchema.cardAdditionOnboardingTableSQL,
                errorContext: "Failed to create first card addition onboarding"
            )
            try self.core.execute(
                sql: """
                INSERT OR IGNORE INTO main.first_card_addition_onboarding
                    (settings_id, owner_user_id, completed, generation)
                SELECT 1, linked_user_id,
                    CASE WHEN cloud_state IN ('disconnected', 'linking-ready') AND linked_user_id IS NULL THEN 1 END,
                    lower(hex(randomblob(16)))
                FROM main.app_local_settings WHERE settings_id = 1
                """,
                values: []
            )
        }
    }

    private func migrateSchemaVersion30To31() throws {
        try self.core.inTransaction {
            let columns = [
                "guest_adoption_completed": "INTEGER CHECK (guest_adoption_completed IN (0, 1))",
                "guest_adoption_reset_at": "TEXT",
                "guest_adoption_clock_skew_at": "TEXT",
                "guest_adoption_api_base_url": "TEXT"
            ]
            for (name, definition) in columns {
                if try !self.core.columnExists(tableName: "first_card_addition_onboarding", columnName: name) {
                    try self.core.execute(
                        sql: "ALTER TABLE main.first_card_addition_onboarding ADD COLUMN \(name) \(definition)",
                        values: []
                    )
                }
            }
            try self.core.execute(
                sql: """
                UPDATE main.first_card_addition_onboarding
                SET guest_adoption_completed = COALESCE(completed, 0), guest_adoption_reset_at = local_reset_at
                WHERE owner_user_id IS NULL AND (completed = 1 OR local_reset_at IS NOT NULL)
                """,
                values: []
            )
        }
    }

    private func migrateSchemaVersion31To32() throws {
        if try !self.core.columnExists(tableName: "first_card_addition_onboarding", columnName: "acknowledged_creation_at") {
            try self.core.execute(
                sql: "ALTER TABLE main.first_card_addition_onboarding ADD COLUMN acknowledged_creation_at TEXT",
                values: []
            )
        }
    }

    private func migrateSchemaVersion4To5() throws {
        if try self.core.columnExists(tableName: "cards", columnName: "created_at") {
            return
        }

        try self.core.execute(
            sql: """
            ALTER TABLE cards
            ADD COLUMN created_at TEXT NOT NULL DEFAULT ''
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            UPDATE cards
            SET created_at = updated_at
            WHERE created_at = ''
            """,
            values: []
        )
    }

    private func migrateSchemaVersion5To6() throws {
        try self.core.execute(
            sql: "DROP INDEX IF EXISTS idx_cards_workspace_updated_at",
            values: []
        )
        try self.core.execute(
            sql: "DROP INDEX IF EXISTS idx_decks_workspace_updated_active",
            values: []
        )
    }

    private func migrateSchemaVersion6To7() throws {}

    /// The old single-feed sync cursor cannot be translated into the new hot-state
    /// cursor safely because the backend no longer replays the legacy change log.
    /// We preserve all local canonical tables and outbox rows, but force the first
    /// sync on the new app version to start from a fresh hot bootstrap.
    private func migrateSchemaVersion7To8() throws {
        try self.core.execute(
            sql: """
            CREATE TABLE sync_state_v8 (
                workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
                last_applied_hot_change_id INTEGER NOT NULL DEFAULT 0,
                last_applied_review_sequence_id INTEGER NOT NULL DEFAULT 0,
                has_hydrated_hot_state INTEGER NOT NULL DEFAULT 0,
                has_hydrated_review_history INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            INSERT INTO sync_state_v8 (
                workspace_id,
                last_applied_hot_change_id,
                last_applied_review_sequence_id,
                has_hydrated_hot_state,
                has_hydrated_review_history,
                updated_at
            )
            SELECT
                workspace_id,
                0,
                0,
                0,
                0,
                updated_at
            FROM sync_state
            """,
            values: []
        )
        try self.core.execute(sql: "DROP TABLE sync_state", values: [])
        try self.core.execute(sql: "ALTER TABLE sync_state_v8 RENAME TO sync_state", values: [])
    }

    private func migrateSchemaVersion8To9() throws {
        try self.core.execute(
            sql: """
            CREATE TABLE app_local_settings_v9 (
                settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
                installation_id TEXT NOT NULL,
                cloud_state TEXT NOT NULL CHECK (cloud_state IN ('disconnected', 'linking-ready', 'guest', 'linked')),
                linked_user_id TEXT,
                linked_workspace_id TEXT,
                linked_email TEXT,
                onboarding_completed INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            INSERT INTO app_local_settings_v9 (
                settings_id,
                installation_id,
                cloud_state,
                linked_user_id,
                linked_workspace_id,
                linked_email,
                onboarding_completed,
                updated_at
            )
            -- Schema v8 stored the stable installation identity in the legacy
            -- device_id column. v9 keeps the same value and renames the local column.
            SELECT
                settings_id,
                device_id,
                cloud_state,
                linked_user_id,
                linked_workspace_id,
                linked_email,
                onboarding_completed,
                updated_at
            FROM app_local_settings
            """,
            values: []
        )
        try self.core.execute(sql: "DROP TABLE app_local_settings", values: [])
        try self.core.execute(sql: "ALTER TABLE app_local_settings_v9 RENAME TO app_local_settings", values: [])
    }

    private func migrateSchemaVersion9To10() throws {
        try self.core.execute(
            sql: """
            CREATE TABLE app_local_settings_v10 (
                settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
                installation_id TEXT NOT NULL,
                cloud_state TEXT NOT NULL CHECK (cloud_state IN ('disconnected', 'linking-ready', 'guest', 'linked')),
                linked_user_id TEXT,
                linked_workspace_id TEXT,
                active_workspace_id TEXT,
                linked_email TEXT,
                onboarding_completed INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            INSERT INTO app_local_settings_v10 (
                settings_id,
                installation_id,
                cloud_state,
                linked_user_id,
                linked_workspace_id,
                active_workspace_id,
                linked_email,
                onboarding_completed,
                updated_at
            )
            SELECT
                settings_id,
                installation_id,
                cloud_state,
                linked_user_id,
                linked_workspace_id,
                linked_workspace_id,
                linked_email,
                onboarding_completed,
                updated_at
            FROM app_local_settings
            """,
            values: []
        )
        try self.core.execute(sql: "DROP TABLE app_local_settings", values: [])
        try self.core.execute(sql: "ALTER TABLE app_local_settings_v10 RENAME TO app_local_settings", values: [])
    }

    private func migrateSchemaVersion10To11() throws {
        try self.core.execute(
            sql: """
            CREATE TABLE review_events_v11 (
                review_event_id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
                card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
                replica_id TEXT NOT NULL,
                client_event_id TEXT NOT NULL,
                rating INTEGER NOT NULL CHECK (rating BETWEEN 0 AND 3),
                reviewed_at_client TEXT NOT NULL,
                reviewed_at_server TEXT NOT NULL,
                UNIQUE (workspace_id, replica_id, client_event_id)
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            INSERT INTO review_events_v11 (
                review_event_id,
                workspace_id,
                card_id,
                replica_id,
                client_event_id,
                rating,
                reviewed_at_client,
                reviewed_at_server
            )
            -- Schema v10 stored the server-stamped replica id in the legacy
            -- device_id column. v11 keeps the same value and renames the local column.
            SELECT
                review_event_id,
                workspace_id,
                card_id,
                device_id,
                client_event_id,
                rating,
                reviewed_at_client,
                reviewed_at_server
            FROM review_events
            """,
            values: []
        )
        try self.core.execute(sql: "DROP TABLE review_events", values: [])
        try self.core.execute(sql: "ALTER TABLE review_events_v11 RENAME TO review_events", values: [])
        try self.core.execute(
            sql: "CREATE INDEX IF NOT EXISTS idx_review_events_workspace_card_time ON review_events(workspace_id, card_id, reviewed_at_server DESC)",
            values: []
        )

        try self.core.execute(
            sql: """
            CREATE TABLE outbox_v11 (
                operation_id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
                installation_id TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                operation_type TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                client_updated_at TEXT NOT NULL,
                created_at TEXT NOT NULL,
                attempt_count INTEGER NOT NULL DEFAULT 0,
                last_error TEXT
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            INSERT INTO outbox_v11 (
                operation_id,
                workspace_id,
                installation_id,
                entity_type,
                entity_id,
                operation_type,
                payload_json,
                client_updated_at,
                created_at,
                attempt_count,
                last_error
            )
            -- Schema v10 stored the stable installation identity in the legacy
            -- device_id column. v11 keeps the same value and renames the local column.
            SELECT
                operation_id,
                workspace_id,
                device_id,
                entity_type,
                entity_id,
                operation_type,
                payload_json,
                client_updated_at,
                created_at,
                attempt_count,
                last_error
            FROM outbox
            """,
            values: []
        )
        try self.core.execute(sql: "DROP TABLE outbox", values: [])
        try self.core.execute(sql: "ALTER TABLE outbox_v11 RENAME TO outbox", values: [])
        try self.core.execute(
            sql: "CREATE INDEX IF NOT EXISTS idx_outbox_workspace_created_at ON outbox(workspace_id, created_at ASC)",
            values: []
        )

        try self.core.execute(
            sql: """
            CREATE TABLE app_local_settings_v11 (
                settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
                installation_id TEXT NOT NULL,
                cloud_state TEXT NOT NULL CHECK (cloud_state IN ('disconnected', 'linking-ready', 'guest', 'linked')),
                linked_user_id TEXT,
                linked_workspace_id TEXT,
                active_workspace_id TEXT,
                linked_email TEXT,
                onboarding_completed INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            INSERT INTO app_local_settings_v11 (
                settings_id,
                installation_id,
                cloud_state,
                linked_user_id,
                linked_workspace_id,
                active_workspace_id,
                linked_email,
                onboarding_completed,
                updated_at
            )
            -- Schema v10 still used device_id as the local storage name for the
            -- stable installation identity. v11 renames that local column.
            SELECT
                settings_id,
                device_id,
                cloud_state,
                linked_user_id,
                linked_workspace_id,
                active_workspace_id,
                linked_email,
                onboarding_completed,
                updated_at
            FROM app_local_settings
            """,
            values: []
        )
        try self.core.execute(sql: "DROP TABLE app_local_settings", values: [])
        try self.core.execute(sql: "ALTER TABLE app_local_settings_v11 RENAME TO app_local_settings", values: [])
    }

    private func migrateSchemaVersion11To12() throws {
        try self.core.execute(
            sql: "CREATE INDEX IF NOT EXISTS idx_review_events_reviewed_at_client ON review_events(reviewed_at_client)",
            values: []
        )
    }

    private func migrateSchemaVersion12To13() throws {
        if try self.core.columnExists(tableName: "cards", columnName: "due_at_millis") == false {
            try self.core.execute(
                sql: """
                ALTER TABLE cards
                ADD COLUMN due_at_millis INTEGER
                """,
                values: []
            )
        }

        try self.populateDueAtMillisFromDueAtText()
        try self.core.execute(sql: "DROP INDEX IF EXISTS idx_cards_workspace_due_active", values: [])
        try self.core.execute(sql: "DROP INDEX IF EXISTS idx_cards_workspace_due_created_active", values: [])
        try self.createDueAtMillisIndexes()
    }

    private func migrateSchemaVersion13To14() throws {
        if try self.core.columnExists(tableName: "outbox", columnName: "review_schedule_impact") {
            try self.backfillLegacyOutboxReviewScheduleImpact()
            return
        }

        // `NOT NULL DEFAULT 1` is "safe-on": every legacy outbox row gets marked
        // as schedule-impacting by default, then the backfill below explicitly
        // downgrades the three known-non-impacting entity types. The remaining
        // entity_type — `card` — is the only one that can carry schedule writes,
        // and pre-existing card rows are conservatively treated as impacting until
        // reconciled by the next push. The CHECK constraint is the load-bearing
        // typecheck preventing accidental NULL/non-binary values from ever being
        // mis-counted by the impacting-counter family in CloudSyncResult.
        try self.core.execute(
            sql: """
            ALTER TABLE outbox
            ADD COLUMN review_schedule_impact INTEGER NOT NULL DEFAULT 1 CHECK (review_schedule_impact IN (0, 1))
            """,
            values: []
        )
        try self.backfillLegacyOutboxReviewScheduleImpact()
    }

    // Downgrades the three entity types that are never schedule-impacting by
    // construction: `deck` and `workspace_scheduler_settings` carry no card
    // schedule state, and `review_event` rows record only the rating/timestamp
    // pair (the schedule write that follows a review is enqueued separately on
    // the matching `card` upsert with reviewScheduleImpact: true).
    private func backfillLegacyOutboxReviewScheduleImpact() throws {
        try self.core.execute(
            sql: """
            UPDATE outbox
            SET review_schedule_impact = 0
            WHERE entity_type IN ('deck', 'workspace_scheduler_settings', 'review_event')
            """,
            values: []
        )
    }

    // Adds the `is_initial_create` outbox column so pending card-total deltas can
    // read create-vs-update intent directly off the row instead of inferring it
    // from a timestamp coincidence (cards.created_at == client_updated_at). The
    // legacy heuristic was correct but fragile: any change that decoupled the two
    // writes would silently drift the unsynced-cards counter. Persisting the bit
    // makes the data self-describing.
    private func migrateSchemaVersion14To15() throws {
        if try self.core.columnExists(tableName: "outbox", columnName: "is_initial_create") {
            try self.backfillLegacyOutboxIsInitialCreate()
            return
        }

        try self.core.execute(
            sql: """
            ALTER TABLE outbox
            ADD COLUMN is_initial_create INTEGER NOT NULL DEFAULT 0 CHECK (is_initial_create IN (0, 1))
            """,
            values: []
        )
        try self.backfillLegacyOutboxIsInitialCreate()
    }

    // Replays the legacy detection heuristic exactly once at migration time:
    // a pending card upsert whose client_updated_at matches the card's created_at
    // is the first local create. This mirrors the previous in-memory check in
    // OutboxStore.parsePendingReviewScheduleCardTotalChange so pre-existing
    // outbox rows continue to count correctly after the schema change.
    private func backfillLegacyOutboxIsInitialCreate() throws {
        try self.core.execute(
            sql: """
            UPDATE outbox
            SET is_initial_create = 1
            WHERE entity_type = 'card'
                AND operation_type = 'upsert'
                AND EXISTS (
                    SELECT 1 FROM cards
                    WHERE cards.workspace_id = outbox.workspace_id
                        AND cards.card_id = outbox.entity_id
                        AND cards.created_at = outbox.client_updated_at
                )
            """,
            values: []
        )
    }

    private func migrateSchemaVersion15To16() throws {
        if try self.core.columnExists(tableName: "cards", columnName: "fsrs_last_reviewed_at_millis") == false {
            try self.core.execute(
                sql: """
                ALTER TABLE cards
                ADD COLUMN fsrs_last_reviewed_at_millis INTEGER
                """,
                values: []
            )
        }

        try self.populateFsrsLastReviewedAtMillisFromText()
        try self.createFsrsLastReviewedAtMillisIndex()
    }

    private func migrateSchemaVersion16To17() throws {
        guard try self.core.columnExists(tableName: "sync_state", columnName: "pending_review_history_import") == false else {
            return
        }

        try self.core.execute(
            sql: """
            ALTER TABLE sync_state
            ADD COLUMN pending_review_history_import INTEGER NOT NULL DEFAULT 0 CHECK (pending_review_history_import IN (0, 1))
            """,
            values: []
        )
    }

    private func migrateSchemaVersion17To18() throws {
        guard try self.core.columnExists(tableName: "review_events", columnName: "reviewed_time_zone") == false else {
            return
        }

        try self.core.execute(
            sql: """
            ALTER TABLE review_events
            ADD COLUMN reviewed_time_zone TEXT
            """,
            values: []
        )
    }

    private func migrateSchemaVersion18To19() throws {
        if try self.core.columnExists(tableName: "cards", columnName: "effort_level") {
            try self.appendLegacyEffortTagsToCards()
            try self.core.execute(sql: "DROP INDEX IF EXISTS idx_cards_workspace_effort_created_active", values: [])
            try self.core.execute(sql: "ALTER TABLE cards DROP COLUMN effort_level", values: [])
        }

        try self.rewriteLegacyDeckFilterDefinitions()
        try self.rebuildCardTagsReadModel()
    }

    private func migrateSchemaVersion19To20() throws {
        try self.rebuildReviewOrderIndexesWithCreatedAtAscending()
    }

    private func migrateSchemaVersion20To21() throws {
        if try self.core.columnExists(tableName: "cards", columnName: "card_type") == false {
            try self.core.execute(
                sql: """
                ALTER TABLE cards
                ADD COLUMN card_type TEXT NOT NULL DEFAULT '\(basicCardType)' CHECK (length(trim(card_type)) > 0)
                """,
                values: []
            )
        }

        if try self.core.columnExists(tableName: "cards", columnName: "metadata_json") == false {
            try self.core.execute(
                sql: """
                ALTER TABLE cards
                ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{"version":1,"source":null}'
                """,
                values: []
            )
        }

        try self.backfillCardMetadata()
    }

    private func backfillCardMetadata() throws {
        try self.core.execute(
            sql: """
            UPDATE cards
            SET card_type = '\(basicCardType)'
            WHERE card_type IS NULL OR trim(card_type) = ''
            """,
            values: []
        )

        let rows = try self.core.query(
            sql: """
            SELECT card_id, created_at
            FROM cards
            WHERE metadata_json = '{"version":1,"source":null}'
                OR metadata_json = ''
            ORDER BY card_id ASC
            """,
            values: []
        ) { statement in
            CardMetadataMigrationRow(
                cardId: DatabaseCore.columnText(statement: statement, index: 0),
                createdAt: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }

        for row in rows {
            try self.core.execute(
                sql: """
                UPDATE cards
                SET metadata_json = ?
                WHERE card_id = ?
                """,
                values: [
                    .text(try self.core.encodeJsonString(value: makeDefaultCardMetadata(createdAt: row.createdAt))),
                    .text(row.cardId)
                ]
            )
        }
    }

    private func migrateSchemaVersion21To22() throws {
        try self.core.execute(
            sql: """
            CREATE TABLE IF NOT EXISTS media_assets (
                media_asset_id TEXT NOT NULL,
                workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
                mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) > 0),
                size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
                sha256 TEXT NOT NULL CHECK (length(trim(sha256)) > 0),
                source_url TEXT,
                created_at TEXT NOT NULL,
                client_updated_at TEXT NOT NULL,
                last_modified_by_replica_id TEXT NOT NULL,
                last_operation_id TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                deleted_at TEXT,
                PRIMARY KEY (workspace_id, media_asset_id)
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_media_assets_workspace_updated_at
            ON media_assets(workspace_id, updated_at DESC, media_asset_id ASC)
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            UPDATE sync_state
            SET
                last_applied_hot_change_id = 0,
                has_hydrated_hot_state = 0,
                updated_at = ?
            """,
            values: [.text(nowIsoTimestamp())]
        )
    }

    private func migrateSchemaVersion22To23() throws {
        guard try self.core.columnExists(tableName: "media_assets", columnName: "storage_key") else {
            return
        }

        try self.core.execute(
            sql: """
            ALTER TABLE media_assets
            DROP COLUMN storage_key
            """,
            values: []
        )
    }

    private func migrateSchemaVersion23To24() throws {
        try self.core.execute(
            sql: """
            CREATE TABLE IF NOT EXISTS media_blob_cache (
                sha256 TEXT PRIMARY KEY CHECK (length(trim(sha256)) = 64),
                mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) > 0),
                size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
                local_relative_path TEXT NOT NULL UNIQUE CHECK (length(trim(local_relative_path)) > 0),
                created_at TEXT NOT NULL,
                last_accessed_at TEXT NOT NULL,
                source_media_asset_id TEXT
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE TABLE IF NOT EXISTS media_transfer_queue (
                transfer_id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
                media_asset_id TEXT NOT NULL CHECK (length(trim(media_asset_id)) > 0),
                kind TEXT NOT NULL CHECK (kind IN ('upload', 'download')),
                status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'succeeded', 'failed')),
                sha256 TEXT NOT NULL CHECK (length(trim(sha256)) = 64),
                mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) > 0),
                size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
                local_relative_path TEXT NOT NULL CHECK (length(trim(local_relative_path)) > 0),
                attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
                next_attempt_at TEXT,
                claimed_at TEXT,
                last_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                CHECK (
                    (status = 'in_progress' AND claimed_at IS NOT NULL)
                    OR (status IN ('pending', 'failed', 'succeeded') AND claimed_at IS NULL)
                )
            )
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_media_blob_cache_last_accessed_at
            ON media_blob_cache(last_accessed_at ASC, sha256 ASC)
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_media_blob_cache_source_media_asset_id
            ON media_blob_cache(source_media_asset_id)
            WHERE source_media_asset_id IS NOT NULL
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_media_transfer_queue_due
            ON media_transfer_queue(status, next_attempt_at, created_at ASC, transfer_id ASC)
            WHERE status IN ('pending', 'failed')
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_media_transfer_queue_stale_claim
            ON media_transfer_queue(status, claimed_at, updated_at ASC, transfer_id ASC)
            WHERE status = 'in_progress'
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_media_transfer_queue_workspace_status
            ON media_transfer_queue(workspace_id, status, updated_at DESC, transfer_id ASC)
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_media_transfer_queue_media_asset
            ON media_transfer_queue(workspace_id, media_asset_id, status)
            """,
            values: []
        )
    }

    private func appendLegacyEffortTagsToCards() throws {
        let rows = try self.core.query(
            sql: """
            SELECT card_id, tags_json, effort_level
            FROM cards
            ORDER BY card_id ASC
            """,
            values: []
        ) { statement in
            LegacyEffortCardMigrationRow(
                cardId: DatabaseCore.columnText(statement: statement, index: 0),
                tagsJson: DatabaseCore.columnText(statement: statement, index: 1),
                effortLevel: DatabaseCore.columnText(statement: statement, index: 2)
            )
        }

        for row in rows {
            let tags: [String]
            do {
                tags = try self.core.decoder.decode([String].self, from: Data(row.tagsJson.utf8))
            } catch {
                throw LocalStoreError.database(
                    "Stored card tags JSON is invalid for card \(row.cardId) during schema v18 to v19 migration: \(error)"
                )
            }

            let nextTags = try tagsAppendingLegacyEffortTag(tags: tags, effortLevel: row.effortLevel)
            guard nextTags != tags else {
                continue
            }

            try self.core.execute(
                sql: """
                UPDATE cards
                SET tags_json = ?
                WHERE card_id = ?
                """,
                values: [
                    .text(try self.core.encodeJsonString(value: nextTags)),
                    .text(row.cardId)
                ]
            )
        }
    }

    private func rewriteLegacyDeckFilterDefinitions() throws {
        let rows = try self.core.query(
            sql: """
            SELECT deck_id, filter_definition_json
            FROM decks
            ORDER BY deck_id ASC
            """,
            values: []
        ) { statement in
            LegacyEffortDeckMigrationRow(
                deckId: DatabaseCore.columnText(statement: statement, index: 0),
                filterDefinitionJson: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }

        for row in rows {
            let filterDefinition: DeckFilterDefinition
            do {
                filterDefinition = try self.core.decoder.decode(
                    DeckFilterDefinition.self,
                    from: Data(row.filterDefinitionJson.utf8)
                )
            } catch {
                throw LocalStoreError.database(
                    "Stored deck filter JSON is invalid for deck \(row.deckId) during schema v18 to v19 migration: \(error)"
                )
            }

            try self.core.execute(
                sql: """
                UPDATE decks
                SET filter_definition_json = ?
                WHERE deck_id = ?
                """,
                values: [
                    .text(try self.core.encodeJsonString(value: filterDefinition)),
                    .text(row.deckId)
                ]
            )
        }
    }

    private func populateDueAtMillisFromDueAtText() throws {
        let rows = try self.core.query(
            sql: """
            SELECT card_id, due_at
            FROM cards
            WHERE due_at IS NOT NULL AND due_at_millis IS NULL
            """,
            values: []
        ) { statement in
            DueAtMillisMigrationRow(
                cardId: DatabaseCore.columnText(statement: statement, index: 0),
                dueAt: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }

        for row in rows {
            guard let dueAtMillis = parseStrictIsoTimestampEpochMillis(value: row.dueAt) else {
                continue
            }

            try self.core.execute(
                sql: """
                UPDATE cards
                SET due_at_millis = ?
                WHERE card_id = ?
                """,
                values: [
                    .integer(dueAtMillis),
                    .text(row.cardId)
                ]
            )
        }
    }

    private func createDueAtMillisIndexes() throws {
        try self.createDueAtMillisReviewOrderIndexesWithCreatedAtAscending()
    }

    private func populateFsrsLastReviewedAtMillisFromText() throws {
        let rows = try self.core.query(
            sql: """
            SELECT card_id, fsrs_last_reviewed_at
            FROM cards
            WHERE fsrs_last_reviewed_at IS NOT NULL
                AND fsrs_last_reviewed_at_millis IS NULL
            """,
            values: []
        ) { statement in
            FsrsLastReviewedAtMillisMigrationRow(
                cardId: DatabaseCore.columnText(statement: statement, index: 0),
                fsrsLastReviewedAt: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }

        for row in rows {
            guard let fsrsLastReviewedAtMillis = parseStrictIsoTimestampEpochMillis(value: row.fsrsLastReviewedAt) else {
                continue
            }

            try self.core.execute(
                sql: """
                UPDATE cards
                SET fsrs_last_reviewed_at_millis = ?
                WHERE card_id = ?
                """,
                values: [
                    .integer(fsrsLastReviewedAtMillis),
                    .text(row.cardId)
                ]
            )
        }
    }

    private func createFsrsLastReviewedAtMillisIndex() throws {
        try self.createFsrsLastReviewedAtMillisReviewOrderIndexWithCreatedAtAscending()
    }

    private func rebuildReviewOrderIndexesWithCreatedAtAscending() throws {
        try self.core.execute(
            sql: "DROP INDEX IF EXISTS idx_cards_workspace_due_millis_active",
            values: []
        )
        try self.core.execute(
            sql: "DROP INDEX IF EXISTS idx_cards_workspace_new_due_active",
            values: []
        )
        try self.core.execute(
            sql: "DROP INDEX IF EXISTS idx_cards_workspace_fsrs_last_reviewed_millis_due_active",
            values: []
        )
        try self.createDueAtMillisReviewOrderIndexesWithCreatedAtAscending()
        try self.createFsrsLastReviewedAtMillisReviewOrderIndexWithCreatedAtAscending()
    }

    private func createDueAtMillisReviewOrderIndexesWithCreatedAtAscending() throws {
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_cards_workspace_due_millis_active
                ON cards(workspace_id, due_at_millis, created_at ASC, card_id ASC)
                WHERE deleted_at IS NULL AND due_at_millis IS NOT NULL
            """,
            values: []
        )
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_cards_workspace_new_due_active
                ON cards(workspace_id, created_at ASC, card_id ASC)
                WHERE deleted_at IS NULL AND due_at IS NULL
            """,
            values: []
        )
    }

    private func createFsrsLastReviewedAtMillisReviewOrderIndexWithCreatedAtAscending() throws {
        try self.core.execute(
            sql: """
            CREATE INDEX IF NOT EXISTS idx_cards_workspace_fsrs_last_reviewed_millis_due_active
                ON cards(workspace_id, fsrs_last_reviewed_at_millis, due_at_millis, created_at ASC, card_id ASC)
                WHERE deleted_at IS NULL AND due_at_millis IS NOT NULL AND fsrs_last_reviewed_at_millis IS NOT NULL
            """,
            values: []
        )
    }

    /**
     Rebuilds the normalized tag read model from canonical card rows so future
     local queries can use indexed tag filtering without hydrating all cards.
     */
    private func rebuildCardTagsReadModel() throws {
        try self.core.execute(
            sql: "DELETE FROM card_tags",
            values: []
        )
        try self.core.execute(
            sql: """
            INSERT INTO card_tags (workspace_id, card_id, tag)
            SELECT
                cards.workspace_id,
                cards.card_id,
                tag_value.value
            FROM cards
            JOIN json_each(cards.tags_json) AS tag_value
            WHERE cards.deleted_at IS NULL AND tag_value.value IS NOT NULL AND tag_value.value <> ''
            """,
            values: []
        )
    }

    private func migrateSchemaVersion24To25() throws {
        try self.core.executeScript(
            sql: """
            CREATE TABLE IF NOT EXISTS first_review_onboarding (
                settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
                owner_user_id TEXT,
                completed INTEGER NOT NULL CHECK (completed IN (0, 1)),
                is_known INTEGER NOT NULL CHECK (is_known IN (0, 1)),
                pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
                generation TEXT NOT NULL,
                completion_review_tokens_json TEXT NOT NULL DEFAULT '[]'
            );
            INSERT OR IGNORE INTO first_review_onboarding
            SELECT 1, linked_user_id, EXISTS(SELECT 1 FROM review_events),
                CASE WHEN cloud_state IN ('guest', 'linked') THEN 0 ELSE 1 END,
                0, lower(hex(randomblob(16))), '[]'
            FROM app_local_settings WHERE settings_id = 1;
            """,
            errorContext: "Failed to migrate first review onboarding"
        )
    }

    private func migrateSchemaVersion25To26() throws {
        try self.core.inTransaction {
            if try self.core.columnExists(tableName: "cards", columnName: "status") == false {
                try self.core.execute(
                    sql: "ALTER TABLE main.cards ADD COLUMN status \(LocalDatabaseSchema.cardStatusColumnSQL)",
                    values: []
                )
            }
            if try self.core.columnExists(tableName: "sync_state", columnName: "needs_card_status_hydration") == false {
                try self.core.execute(
                    sql: "ALTER TABLE main.sync_state ADD COLUMN needs_card_status_hydration \(LocalDatabaseSchema.cardStatusHydrationColumnSQL)",
                    values: []
                )
                try self.core.execute(
                    sql: "UPDATE main.sync_state SET needs_card_status_hydration = 1 WHERE last_applied_hot_change_id > 0 OR has_hydrated_hot_state = 1",
                    values: []
                )
            }
            try self.core.executeScript(
                sql: """
                DROP INDEX IF EXISTS main.idx_cards_workspace_due_millis_active;
                DROP INDEX IF EXISTS main.idx_cards_workspace_new_due_active;
                DROP INDEX IF EXISTS main.idx_cards_workspace_fsrs_last_reviewed_millis_due_active;
                \(LocalDatabaseSchema.reviewIndexesSQL)
                """,
                errorContext: "Failed to rebuild local review eligibility indexes"
            )
        }
    }

    private func migrateSchemaVersion26To27() throws {
        if try self.core.columnExists(tableName: "sync_state", columnName: "pending_remote_card_refresh_token") == false {
            try self.core.execute(
                sql: "ALTER TABLE main.sync_state ADD COLUMN pending_remote_card_refresh_token TEXT",
                values: []
            )
        }
    }

    private func migrateSchemaVersion27To28() throws {
        try self.core.inTransaction {
            if try self.core.columnExists(tableName: "outbox", columnName: "guest_demo_cleanup_dispatched") == false {
                try self.core.execute(
                    sql: "ALTER TABLE main.outbox ADD COLUMN guest_demo_cleanup_dispatched \(LocalDatabaseSchema.guestDemoCleanupDispatchedColumnSQL)",
                    values: []
                )
                try self.core.execute(
                    sql: "UPDATE main.outbox SET guest_demo_cleanup_dispatched = 1 WHERE operation_type = ? AND attempt_count > 0",
                    values: [.text(SyncAction.deleteGuestDemo.rawValue)]
                )
            }
        }
    }

    private func migrateSchemaVersion28To29() throws {
        if try self.core.columnExists(tableName: "sync_state", columnName: "review_schedule_acknowledgement_token") == false {
            try self.core.execute(
                sql: "ALTER TABLE main.sync_state ADD COLUMN review_schedule_acknowledgement_token TEXT",
                values: []
            )
        }
    }

    private func loadSchemaVersion() throws -> Int {
        let rows = try self.core.query(
            sql: "PRAGMA user_version",
            values: []
        ) { statement in
            Int(DatabaseCore.columnInt64(statement: statement, index: 0))
        }

        guard let version = rows.first else {
            throw LocalStoreError.database("Failed to read SQLite schema version")
        }

        return version
    }

    private func setSchemaVersion(version: Int) throws {
        try self.core.executeScript(
            sql: "PRAGMA user_version = \(version);",
            errorContext: "Failed to update SQLite schema version"
        )
    }

    private func unsupportedLegacySchemaError(reason: String) -> LocalStoreError {
        LocalStoreError.database(
            "Legacy local schema upgrade is unsupported (\(reason)). Delete the local database and relaunch the app."
        )
    }

    private func hasPreFullFsrsSchema() throws -> Bool {
        if try self.core.tableExists(name: "cards") == false {
            return false
        }

        if try self.core.columnExists(tableName: "cards", columnName: "fsrs_card_state") == false {
            return true
        }

        if try self.core.columnExists(tableName: "workspaces", columnName: "fsrs_algorithm") == false {
            return true
        }

        return try self.core.tableExists(name: "workspace_scheduler_settings")
    }
}
