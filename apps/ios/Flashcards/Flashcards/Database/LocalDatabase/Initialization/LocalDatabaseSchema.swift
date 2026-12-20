import Foundation

enum LocalDatabaseSchema {
    static let currentVersion: Int = 34
    static let cardStatusColumnSQL = "TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'))"
    static let cardStatusHydrationColumnSQL = "INTEGER NOT NULL DEFAULT 0 CHECK (needs_card_status_hydration IN (0, 1))"
    static let guestDemoCleanupDispatchedColumnSQL = "INTEGER NOT NULL DEFAULT 0 CHECK (guest_demo_cleanup_dispatched IN (0, 1))"

    static let cardAdditionOnboardingTableSQL = """
        CREATE TABLE IF NOT EXISTS main.first_card_addition_onboarding (
            settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
            owner_user_id TEXT,
            completed INTEGER CHECK (completed IN (0, 1)),
            pending_creation_operation_id TEXT,
            acknowledged_creation_at TEXT,
            needs_server_reconciliation INTEGER NOT NULL DEFAULT 0 CHECK (needs_server_reconciliation IN (0, 1)),
            needs_server_refresh INTEGER NOT NULL DEFAULT 0 CHECK (needs_server_refresh IN (0, 1)),
            server_supports_preference INTEGER CHECK (server_supports_preference IN (0, 1)),
            local_reset_at TEXT,
            guest_adoption_completed INTEGER CHECK (guest_adoption_completed IN (0, 1)),
            guest_adoption_reset_at TEXT,
            guest_adoption_clock_skew_at TEXT,
            guest_adoption_api_base_url TEXT,
            generation TEXT NOT NULL,
            snapshot_sequence INTEGER NOT NULL DEFAULT 0,
            applied_snapshot_sequence INTEGER NOT NULL DEFAULT 0
        );
        """

    static let studySQL = """
        CREATE TABLE IF NOT EXISTS main.study_state (
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            cursor INTEGER NOT NULL DEFAULT 0,
            cancellations_have_more INTEGER NOT NULL DEFAULT 0 CHECK (cancellations_have_more IN (0, 1)),
            stack_json TEXT NOT NULL DEFAULT '[]',
            stack_generation INTEGER NOT NULL DEFAULT 0,
            refresh_token TEXT,
            PRIMARY KEY (workspace_id, owner_id)
        );
        CREATE TABLE IF NOT EXISTS main.study_progress_revisions (
            workspace_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            revision TEXT NOT NULL,
            PRIMARY KEY (workspace_id, owner_id),
            FOREIGN KEY (workspace_id, owner_id) REFERENCES study_state(workspace_id, owner_id)
                ON UPDATE CASCADE ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS main.study_progress_reviews (
            workspace_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            action_id TEXT NOT NULL,
            after_sequence INTEGER,
            through_sequence INTEGER,
            first_after_cursor INTEGER,
            PRIMARY KEY (workspace_id, owner_id, action_id),
            FOREIGN KEY (workspace_id, owner_id) REFERENCES study_state(workspace_id, owner_id)
                ON UPDATE CASCADE ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS main.study_progress_dispatch (
            operation_id TEXT PRIMARY KEY REFERENCES outbox(operation_id) ON DELETE CASCADE
        );
        -- Reports cover workspaces that have no local shell or study_state row.
        CREATE TABLE IF NOT EXISTS main.study_progress_observations (
            workspace_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            cancellation_sequence INTEGER NOT NULL,
            first_seen INTEGER,
            PRIMARY KEY (owner_id, workspace_id, cancellation_sequence)
        );
        CREATE TABLE IF NOT EXISTS main.study_progress_membership (
            owner_id TEXT PRIMARY KEY NOT NULL,
            revision TEXT NOT NULL,
            retired_json TEXT NOT NULL,
            retirement_confirmed_by INTEGER
        );
        CREATE INDEX IF NOT EXISTS main.idx_progress_undo ON outbox(workspace_id, json_extract(payload_json, '$.ownerId'))
            WHERE entity_type = 'study_undo' AND json_extract(payload_json, '$.entry.payload.rating') IS NOT NULL;
        CREATE TABLE IF NOT EXISTS main.study_invalidations (
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            action_id TEXT NOT NULL,
            operation_id TEXT NOT NULL,
            PRIMARY KEY (workspace_id, owner_id, action_id, operation_id)
        );
        CREATE TABLE IF NOT EXISTS main.study_cancellations (
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            action_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            cancellation_sequence INTEGER,
            PRIMARY KEY (workspace_id, owner_id, action_id)
        );
        CREATE TABLE IF NOT EXISTS main.study_local_actions (
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            action_id TEXT NOT NULL,
            rejected INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (workspace_id, action_id)
        );
        CREATE TABLE IF NOT EXISTS main.discarded_guest_demo_reviews (
            review_event_id TEXT PRIMARY KEY NOT NULL REFERENCES review_events(review_event_id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS main.study_rejections (
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            issue_id TEXT NOT NULL,
            message TEXT NOT NULL,
            PRIMARY KEY (workspace_id, owner_id, issue_id)
        );
        CREATE TABLE IF NOT EXISTS main.pending_card_tag_revisions (
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            PRIMARY KEY (workspace_id, card_id)
        );
        CREATE TABLE IF NOT EXISTS main.study_repairs (
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL,
            card_id TEXT NOT NULL,
            reason TEXT,
            hot_id INTEGER,
            predecessor TEXT,
            PRIMARY KEY (workspace_id, owner_id, card_id)
        );
        CREATE INDEX IF NOT EXISTS main.idx_pending_study_card ON outbox(
            workspace_id, json_extract(payload_json, '$.ownerId'), json_extract(payload_json, '$.entry.payload.cardId')
        ) WHERE entity_type IN ('study_action', 'study_undo');
        CREATE INDEX IF NOT EXISTS main.idx_study_undo_target ON outbox(workspace_id, entity_id)
            WHERE entity_type = 'study_undo';
        CREATE INDEX IF NOT EXISTS main.idx_study_stack ON outbox(workspace_id, json_extract(payload_json, '$.ownerId'))
            WHERE entity_type = 'study_action';
        CREATE INDEX IF NOT EXISTS main.idx_study_rejected ON study_local_actions(workspace_id, owner_id, action_id)
            WHERE rejected = 1;
        CREATE VIEW IF NOT EXISTS main.nonimportable_study_answers AS
            SELECT workspace_id, entity_id AS action_id FROM outbox WHERE entity_type IN ('study_action', 'study_undo')
            UNION ALL
            SELECT workspace_id, action_id FROM study_local_actions WHERE rejected = 1
            UNION ALL
            SELECT workspace_id, action_id FROM study_cancellations WHERE kind = 'review_rating';
        CREATE VIEW IF NOT EXISTS main.study_exclusions AS
            SELECT workspace_id, owner_id, action_id FROM study_cancellations
            UNION ALL
            SELECT workspace_id, json_extract(payload_json, '$.ownerId'), entity_id FROM outbox
            WHERE entity_type = 'study_undo'
            UNION ALL
            SELECT workspace_id, owner_id, action_id FROM study_local_actions WHERE rejected = 1;
        CREATE VIEW IF NOT EXISTS main.effective_practice_answers AS
            SELECT a.* FROM practice_answers a
            WHERE NOT EXISTS (SELECT 1 FROM study_exclusions x
                WHERE x.workspace_id = a.workspace_id AND x.owner_id = a.owner_id AND x.action_id = a.attempt_id);
        CREATE VIEW IF NOT EXISTS main.study_current_owner AS
            SELECT installation_id, CASE WHEN cloud_state IN ('linked', 'guest')
                THEN 'user:' || linked_user_id ELSE 'local:' || installation_id END AS owner_id
            FROM app_local_settings WHERE settings_id = 1;
        CREATE VIEW IF NOT EXISTS main.effective_review_events AS
            SELECT r.* FROM review_events r
            WHERE NOT EXISTS (SELECT 1 FROM study_exclusions x
                WHERE x.workspace_id = r.workspace_id AND x.action_id = r.review_event_id
                  AND x.owner_id = (SELECT owner_id FROM study_current_owner));
        CREATE VIEW IF NOT EXISTS main.personal_review_events AS
            SELECT r.* FROM effective_review_events r CROSS JOIN study_current_owner o
            WHERE r.replica_id = o.installation_id OR EXISTS (
                SELECT 1 FROM study_progress_reviews p WHERE p.workspace_id = r.workspace_id
                    AND p.owner_id = o.owner_id AND p.action_id = r.review_event_id
            ) OR EXISTS (
                SELECT 1 FROM study_local_actions a WHERE a.workspace_id = r.workspace_id
                    AND a.owner_id = o.owner_id AND a.action_id = r.review_event_id
            );
        """

    static let reviewModesSQL = """
        CREATE TABLE IF NOT EXISTS main.review_deferrals (
            owner_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
            card_id TEXT NOT NULL,
            deferral_id TEXT,
            deferred_until_millis INTEGER,
            client_updated_at_millis INTEGER NOT NULL,
            last_modified_by_replica_id TEXT NOT NULL,
            last_operation_id TEXT NOT NULL,
            fsrs_last_reviewed_at_millis INTEGER,
            maintenance_revision INTEGER NOT NULL CHECK (maintenance_revision BETWEEN 0 AND 9007199254740991),
            deleted_at_millis INTEGER,
            PRIMARY KEY (workspace_id, owner_id, card_id),
            CHECK (deferred_until_millis IS NOT NULL OR deleted_at_millis IS NOT NULL)
        );

        CREATE UNIQUE INDEX IF NOT EXISTS main.idx_review_deferrals_remote
            ON review_deferrals(workspace_id, owner_id, deferral_id)
            WHERE deferral_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS main.idx_review_deferrals_active_expiry
            ON review_deferrals(workspace_id, owner_id, deferred_until_millis, card_id)
            WHERE deleted_at_millis IS NULL;

        CREATE TABLE IF NOT EXISTS main.practice_answers (
            attempt_id TEXT PRIMARY KEY NOT NULL,
            owner_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
            card_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            rating INTEGER NOT NULL CHECK (rating BETWEEN 0 AND 3),
            answered_at_client_millis INTEGER NOT NULL,
            time_zone TEXT NOT NULL CHECK (length(trim(time_zone)) > 0),
            answered_local_date TEXT NOT NULL CHECK (answered_local_date IS date(answered_local_date, '+0 days')),
            answered_at_server_millis INTEGER,
            practice_sequence_id INTEGER CHECK (practice_sequence_id > 0),
            delay_seconds INTEGER NOT NULL CHECK (delay_seconds > 0),
            shown_early INTEGER NOT NULL CHECK (shown_early IN (0, 1))
        );

        CREATE UNIQUE INDEX IF NOT EXISTS main.idx_practice_answers_sequence
            ON practice_answers(workspace_id, owner_id, practice_sequence_id);

        CREATE INDEX IF NOT EXISTS main.idx_practice_answers_date
            ON practice_answers(workspace_id, owner_id, answered_local_date, card_id);

        CREATE INDEX IF NOT EXISTS main.idx_practice_answers_time
            ON practice_answers(workspace_id, owner_id, answered_at_client_millis DESC, attempt_id DESC);

        CREATE INDEX IF NOT EXISTS main.idx_practice_answers_card_time
            ON practice_answers(workspace_id, owner_id, card_id, answered_at_client_millis DESC, attempt_id DESC);

        CREATE TABLE IF NOT EXISTS main.review_mode_sync_state (
            owner_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            last_applied_practice_sequence_id INTEGER NOT NULL DEFAULT 0 CHECK (last_applied_practice_sequence_id >= 0),
            has_hydrated_practice_history INTEGER NOT NULL DEFAULT 0 CHECK (has_hydrated_practice_history IN (0, 1)),
            review_deferrals_snapshot_change_id INTEGER CHECK (review_deferrals_snapshot_change_id >= 0),
            PRIMARY KEY (workspace_id, owner_id)
        );
        """

    static var baseMigrationSQL: String {
        let defaultEnableFuzzValue: Int = defaultSchedulerSettingsConfig.enableFuzz ? 1 : 0

        return """
        CREATE TABLE IF NOT EXISTS workspaces (
            workspace_id TEXT PRIMARY KEY, -- workspace identifier shared across local and server stores
            name TEXT NOT NULL, -- human-readable workspace name shown in the UI
            created_at TEXT NOT NULL, -- local creation timestamp for the workspace row
            fsrs_algorithm TEXT NOT NULL DEFAULT '\(defaultSchedulerSettingsConfig.algorithm)' CHECK (fsrs_algorithm = '\(defaultSchedulerSettingsConfig.algorithm)'), -- scheduler algorithm name kept aligned with the backend contract
            fsrs_desired_retention REAL NOT NULL DEFAULT \(defaultSchedulerSettingsConfig.desiredRetention) CHECK (fsrs_desired_retention > 0 AND fsrs_desired_retention < 1), -- desired recall probability target
            fsrs_learning_steps_minutes_json TEXT NOT NULL DEFAULT '\(defaultSchedulerSettingsConfig.learningStepsMinutesJson)', -- JSON-encoded learning steps mirrored from the backend row
            fsrs_relearning_steps_minutes_json TEXT NOT NULL DEFAULT '\(defaultSchedulerSettingsConfig.relearningStepsMinutesJson)', -- JSON-encoded relearning steps mirrored from the backend row
            fsrs_maximum_interval_days INTEGER NOT NULL DEFAULT \(defaultSchedulerSettingsConfig.maximumIntervalDays) CHECK (fsrs_maximum_interval_days >= 1), -- maximum interval cap mirrored from the backend row
            fsrs_enable_fuzz INTEGER NOT NULL DEFAULT \(defaultEnableFuzzValue) CHECK (fsrs_enable_fuzz IN (0, 1)), -- whether FSRS fuzzing is enabled
            fsrs_client_updated_at TEXT NOT NULL, -- client-side LWW timestamp for the most recent local or synced scheduler-settings winner
            fsrs_last_modified_by_replica_id TEXT NOT NULL, -- device that produced the currently winning scheduler-settings row
            fsrs_last_operation_id TEXT NOT NULL, -- client-generated operation identifier used as the deterministic final LWW tie-break
            fsrs_updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP -- last time the local mirror row was written or merged
        );

        CREATE TABLE IF NOT EXISTS user_settings (
            user_id TEXT PRIMARY KEY,
            workspace_id TEXT REFERENCES workspaces(workspace_id) ON DELETE SET NULL,
            email TEXT,
            locale TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS cards (
            card_id TEXT PRIMARY KEY, -- card identifier generated locally so the row can be created offline
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE, -- workspace ownership for isolation and pull scoping
            front_text TEXT NOT NULL, -- prompt shown to the learner
            back_text TEXT NOT NULL, -- answer shown after reveal
            card_type TEXT NOT NULL DEFAULT '\(basicCardType)' CHECK (length(trim(card_type)) > 0), -- canonical card rendering type preserved across sync
            metadata_json TEXT NOT NULL, -- JSON-encoded structured card metadata preserved across sync
            tags_json TEXT NOT NULL, -- JSON-encoded tag list used by local filtering and sync payload generation
            due_at TEXT, -- TODO: remove after sync and UI no longer need the raw dueAt wire value
            due_at_millis INTEGER, -- strict UTC epoch-millisecond key used by local review scheduling; NULL for new or malformed due_at
            created_at TEXT NOT NULL, -- original card creation timestamp that must survive later edits, reviews, deletes, and sync merges
            reps INTEGER NOT NULL CHECK (reps >= 0), -- denormalized total successful review count cached on the row
            lapses INTEGER NOT NULL CHECK (lapses >= 0), -- denormalized lapse count cached on the row
            fsrs_card_state TEXT NOT NULL CHECK (fsrs_card_state IN ('new', 'learning', 'review', 'relearning')), -- persisted FSRS state required for offline scheduling
            fsrs_step_index INTEGER CHECK (fsrs_step_index IS NULL OR fsrs_step_index >= 0), -- current learning or relearning step index when applicable
            fsrs_stability REAL, -- FSRS memory stability estimate
            fsrs_difficulty REAL, -- FSRS difficulty estimate
            fsrs_last_reviewed_at TEXT, -- timestamp of the most recent review incorporated into this card row
            fsrs_last_reviewed_at_millis INTEGER, -- strict UTC epoch-millisecond key for the most recent review timestamp
            fsrs_scheduled_days INTEGER CHECK (fsrs_scheduled_days IS NULL OR fsrs_scheduled_days >= 0), -- interval length that produced the current due_at
            client_updated_at TEXT NOT NULL, -- client-side LWW timestamp for the most recent local or synced card winner
            last_modified_by_replica_id TEXT NOT NULL, -- device that produced the currently winning card row
            last_operation_id TEXT NOT NULL, -- client-generated operation identifier used as the deterministic final LWW tie-break
            updated_at TEXT NOT NULL, -- last time the local mirror row was written or merged
            deleted_at TEXT,
            status \(cardStatusColumnSQL)
        );

        CREATE TABLE IF NOT EXISTS decks (
            deck_id TEXT PRIMARY KEY, -- deck identifier generated locally so the row can be created offline
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE, -- workspace ownership for isolation and pull scoping
            name TEXT NOT NULL, -- user-visible deck name
            filter_definition_json TEXT NOT NULL, -- JSON-encoded deck filter definition mirrored to sync payloads
            created_at TEXT NOT NULL, -- original deck creation timestamp that must survive later updates
            client_updated_at TEXT NOT NULL, -- client-side LWW timestamp for the most recent local or synced deck winner
            last_modified_by_replica_id TEXT NOT NULL, -- device that produced the currently winning deck row
            last_operation_id TEXT NOT NULL, -- client-generated operation identifier used as the deterministic final LWW tie-break
            updated_at TEXT NOT NULL, -- last time the local mirror row was written or merged
            deleted_at TEXT -- tombstone timestamp; non-NULL means the deck is deleted but must still sync
        );

        CREATE TABLE IF NOT EXISTS media_assets (
            media_asset_id TEXT NOT NULL, -- managed media identifier referenced by fcasset: Markdown links
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE, -- workspace ownership for isolation and pull scoping
            mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) > 0), -- backend-provided MIME type used for read-only rendering
            size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0), -- byte size metadata only; media bytes are never stored in this table
            sha256 TEXT NOT NULL CHECK (length(trim(sha256)) > 0), -- content digest from the backend registry
            source_url TEXT, -- original external source URL when available
            created_at TEXT NOT NULL, -- original asset creation timestamp
            client_updated_at TEXT NOT NULL, -- client-side LWW timestamp for the most recent media registry winner
            last_modified_by_replica_id TEXT NOT NULL, -- replica that produced the currently winning registry row
            last_operation_id TEXT NOT NULL, -- client-generated operation identifier used as the deterministic final LWW tie-break
            updated_at TEXT NOT NULL, -- last time the local mirror row was written or merged
            deleted_at TEXT, -- tombstone timestamp; non-NULL means the asset is unavailable but must still sync
            PRIMARY KEY (workspace_id, media_asset_id)
        );

        CREATE TABLE IF NOT EXISTS media_blob_cache (
            sha256 TEXT PRIMARY KEY CHECK (length(trim(sha256)) = 64), -- content digest used to dedupe app-private media files
            mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) > 0), -- MIME type for local rendering without rereading registry rows
            size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0), -- byte size metadata only; bytes live in app-private files
            local_relative_path TEXT NOT NULL UNIQUE CHECK (length(trim(local_relative_path)) > 0), -- path below the app media cache root
            created_at TEXT NOT NULL, -- when this cache entry was first recorded locally
            last_accessed_at TEXT NOT NULL, -- cache eviction and diagnostics timestamp
            source_media_asset_id TEXT -- optional registry id that first populated this cache entry
        );

        CREATE TABLE IF NOT EXISTS media_transfer_queue (
            transfer_id TEXT PRIMARY KEY, -- client-generated transfer job id
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE, -- workspace that owns the transfer
            media_asset_id TEXT NOT NULL CHECK (length(trim(media_asset_id)) > 0), -- managed media id associated with the transfer
            kind TEXT NOT NULL CHECK (kind IN ('upload', 'download')), -- byte transfer direction
            status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'succeeded', 'failed')), -- queue state independent from the sync outbox
            sha256 TEXT NOT NULL CHECK (length(trim(sha256)) = 64), -- content digest for cache lookup and upload verification
            mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) > 0), -- expected media MIME type
            size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0), -- expected byte count
            local_relative_path TEXT NOT NULL CHECK (length(trim(local_relative_path)) > 0), -- app-private source or destination path
            attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0), -- retry counter for transfer diagnostics
            next_attempt_at TEXT, -- NULL means eligible immediately when status is pending or failed
            claimed_at TEXT, -- durable lease timestamp while a worker owns this transfer attempt
            last_error TEXT, -- most recent transfer failure message for diagnostics
            created_at TEXT NOT NULL, -- when the job entered the queue
            updated_at TEXT NOT NULL, -- when the queue row last changed
            CHECK (
                (status = 'in_progress' AND claimed_at IS NOT NULL)
                OR (status IN ('pending', 'failed', 'succeeded') AND claimed_at IS NULL)
            )
        );

        CREATE TABLE IF NOT EXISTS review_events (
            review_event_id TEXT PRIMARY KEY, -- immutable review event identifier generated locally for append-only sync
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE, -- workspace ownership for isolation and pull scoping
            card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE, -- card reviewed by this event
            replica_id TEXT NOT NULL, -- workspace replica that recorded the review event
            client_event_id TEXT NOT NULL, -- client-generated review-event idempotency key reused on push retry
            rating INTEGER NOT NULL CHECK (rating BETWEEN 0 AND 3), -- review rating from Again to Easy
            reviewed_at_client TEXT NOT NULL, -- timestamp captured on the device when the user answered
            reviewed_time_zone TEXT, -- IANA timezone identifier captured on the device when the review was created
            reviewed_at_server TEXT NOT NULL, -- local mirror of the backend receive timestamp once synced; local writes use current device time until ack
            UNIQUE (workspace_id, replica_id, client_event_id)
        );

        CREATE TABLE IF NOT EXISTS card_tags (
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE, -- workspace ownership for local tag queries and deck filters
            card_id TEXT NOT NULL REFERENCES cards(card_id) ON DELETE CASCADE, -- card that currently exposes the tag in its local winning row
            tag TEXT NOT NULL, -- normalized tag value extracted from cards.tags_json for indexed local reads
            PRIMARY KEY (workspace_id, card_id, tag)
        );

        CREATE TABLE IF NOT EXISTS outbox (
            operation_id TEXT PRIMARY KEY, -- unique local operation id used for idempotent sync push
            workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE, -- workspace that owns the pending sync operation
            installation_id TEXT NOT NULL, -- installation that created the pending sync operation before the backend stamps a workspace replica
            entity_type TEXT NOT NULL, -- sync root targeted by the operation: card, deck, workspace_scheduler_settings, or review_event
            entity_id TEXT NOT NULL, -- identifier of the logical sync root targeted by the operation
            operation_type TEXT NOT NULL, -- mutation kind sent to the backend, such as upsert or append
            payload_json TEXT NOT NULL, -- serialized entity payload that can be uploaded without rereading application tables
            client_updated_at TEXT NOT NULL, -- client-side LWW timestamp associated with the pending operation
            created_at TEXT NOT NULL, -- when the pending operation entered the local outbox
            attempt_count INTEGER NOT NULL DEFAULT 0, -- retry counter for sync diagnostics and exponential backoff decisions
            review_schedule_impact INTEGER NOT NULL DEFAULT 1 CHECK (review_schedule_impact IN (0, 1)), -- whether this pending operation must force the local review schedule overlay
            guest_demo_cleanup_dispatched \(guestDemoCleanupDispatchedColumnSQL),
            is_initial_create INTEGER NOT NULL DEFAULT 0 CHECK (is_initial_create IN (0, 1)), -- whether this is the very first local upsert for the entity, used by pending card-total deltas to count creates that have not yet been acknowledged
            last_error TEXT -- most recent sync failure message for debugging and user-facing diagnostics
        );

        CREATE TABLE IF NOT EXISTS sync_state (
            workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id) ON DELETE CASCADE, -- workspace scope for hot-state and review-history sync progress
            last_applied_hot_change_id INTEGER NOT NULL DEFAULT 0, -- highest hot-state change already merged into the local mirror
            last_applied_review_sequence_id INTEGER NOT NULL DEFAULT 0, -- highest append-only review-history sequence already imported locally
            has_hydrated_hot_state INTEGER NOT NULL DEFAULT 0, -- whether the blocking current-state bootstrap already completed locally
            has_hydrated_review_history INTEGER NOT NULL DEFAULT 0, -- whether the background review-history backfill already completed locally
            needs_card_status_hydration \(cardStatusHydrationColumnSQL),
            pending_remote_card_refresh_token TEXT,
            review_schedule_acknowledgement_token TEXT,
            pending_review_history_import INTEGER NOT NULL DEFAULT 0 CHECK (pending_review_history_import IN (0, 1)), -- whether an empty-remote bootstrap still needs local review-history import before pull
            updated_at TEXT NOT NULL -- last time the local pull cursor state changed
        );

        CREATE TABLE IF NOT EXISTS pending_card_maintenance_refresh (
            workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            refresh_token TEXT NOT NULL,
            preview_fingerprint TEXT NOT NULL,
            is_acknowledged INTEGER NOT NULL CHECK (is_acknowledged IN (0, 1))
        );

        CREATE TABLE IF NOT EXISTS first_review_onboarding (
            settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
            owner_user_id TEXT,
            completed INTEGER NOT NULL CHECK (completed IN (0, 1)),
            is_known INTEGER NOT NULL CHECK (is_known IN (0, 1)),
            pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
            generation TEXT NOT NULL,
            completion_review_tokens_json TEXT NOT NULL DEFAULT '[]'
        );

        \(cardAdditionOnboardingTableSQL)

        \(reviewModesSQL)
        \(studySQL)

        CREATE TABLE IF NOT EXISTS app_local_settings (
            settings_id INTEGER PRIMARY KEY CHECK (settings_id = 1),
            installation_id TEXT NOT NULL,
            cloud_state TEXT NOT NULL CHECK (cloud_state IN ('disconnected', 'linking-ready', 'guest', 'linked')),
            linked_user_id TEXT,
            linked_workspace_id TEXT,
            active_workspace_id TEXT,
            linked_email TEXT,
            onboarding_completed INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_cards_workspace_created_at
            ON cards(workspace_id, created_at DESC, card_id ASC);

        CREATE INDEX IF NOT EXISTS idx_cards_workspace_updated_at
            ON cards(workspace_id, updated_at DESC, card_id ASC);

        \(reviewIndexesSQL)

        CREATE INDEX IF NOT EXISTS main.idx_cards_workspace_import_due
            ON cards(workspace_id, \(cardImportIdSQL), due_at_millis, created_at, card_id)
            WHERE \(cardStoreReviewableSQL) AND \(cardImportIdSQL) IS NOT NULL;

        CREATE INDEX IF NOT EXISTS main.idx_cards_workspace_import_recent_due
            ON cards(workspace_id, \(cardImportIdSQL), fsrs_last_reviewed_at_millis, due_at_millis, created_at, card_id)
            WHERE \(cardStoreReviewableSQL) AND \(cardImportIdSQL) IS NOT NULL
                AND due_at_millis IS NOT NULL AND fsrs_last_reviewed_at_millis IS NOT NULL;

        CREATE INDEX IF NOT EXISTS main.idx_cards_workspace_import_new
            ON cards(workspace_id, \(cardImportIdSQL), created_at, card_id)
            WHERE \(cardStoreReviewableSQL) AND \(cardImportIdSQL) IS NOT NULL AND due_at IS NULL;

        CREATE INDEX IF NOT EXISTS main.idx_cards_workspace_import_created
            ON cards(workspace_id, \(cardImportIdSQL), created_at, card_id)
            WHERE \(cardStoreReviewableSQL) AND \(cardImportIdSQL) IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_cards_workspace_fsrs_last_reviewed_at
            ON cards(workspace_id, fsrs_last_reviewed_at DESC)
            WHERE deleted_at IS NULL;

        CREATE INDEX IF NOT EXISTS idx_decks_workspace_created_at
            ON decks(workspace_id, created_at DESC, deck_id DESC);

        CREATE INDEX IF NOT EXISTS idx_media_assets_workspace_updated_at
            ON media_assets(workspace_id, updated_at DESC, media_asset_id ASC);

        CREATE INDEX IF NOT EXISTS idx_media_blob_cache_last_accessed_at
            ON media_blob_cache(last_accessed_at ASC, sha256 ASC);

        CREATE INDEX IF NOT EXISTS idx_media_blob_cache_source_media_asset_id
            ON media_blob_cache(source_media_asset_id)
            WHERE source_media_asset_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_media_transfer_queue_due
            ON media_transfer_queue(status, next_attempt_at, created_at ASC, transfer_id ASC)
            WHERE status IN ('pending', 'failed');

        CREATE INDEX IF NOT EXISTS idx_media_transfer_queue_stale_claim
            ON media_transfer_queue(status, claimed_at, updated_at ASC, transfer_id ASC)
            WHERE status = 'in_progress';

        CREATE INDEX IF NOT EXISTS idx_media_transfer_queue_workspace_status
            ON media_transfer_queue(workspace_id, status, updated_at DESC, transfer_id ASC);

        CREATE INDEX IF NOT EXISTS idx_media_transfer_queue_media_asset
            ON media_transfer_queue(workspace_id, media_asset_id, status);

        CREATE INDEX IF NOT EXISTS idx_card_tags_workspace_tag_card
            ON card_tags(workspace_id, tag, card_id);

        CREATE INDEX IF NOT EXISTS idx_card_tags_workspace_card_tag
            ON card_tags(workspace_id, card_id, tag);

        CREATE INDEX IF NOT EXISTS idx_review_events_workspace_card_time
            ON review_events(workspace_id, card_id, reviewed_at_server DESC);

        CREATE INDEX IF NOT EXISTS idx_review_events_reviewed_at_client
            ON review_events(reviewed_at_client);

        CREATE INDEX IF NOT EXISTS idx_outbox_workspace_created_at
            ON outbox(workspace_id, created_at ASC);

        CREATE INDEX IF NOT EXISTS idx_outbox_workspace_card
            ON outbox(workspace_id, entity_id)
            WHERE entity_type = 'card';
        """
    }

    static let reviewIndexesSQL = """
        CREATE INDEX IF NOT EXISTS main.idx_cards_workspace_due_millis_active
            ON cards(workspace_id, due_at_millis, created_at ASC, card_id ASC)
            WHERE \(cardStoreReviewableSQL) AND due_at_millis IS NOT NULL;

        CREATE INDEX IF NOT EXISTS main.idx_cards_workspace_new_due_active
            ON cards(workspace_id, created_at ASC, card_id ASC)
            WHERE \(cardStoreReviewableSQL) AND due_at IS NULL;

        CREATE INDEX IF NOT EXISTS main.idx_cards_workspace_fsrs_last_reviewed_millis_due_active
            ON cards(workspace_id, fsrs_last_reviewed_at_millis, due_at_millis, created_at ASC, card_id ASC)
            WHERE \(cardStoreReviewableSQL) AND due_at_millis IS NOT NULL AND fsrs_last_reviewed_at_millis IS NOT NULL;
        """

    static let resetSQL: String = """
    DROP VIEW IF EXISTS main.nonimportable_study_answers;
    DROP VIEW IF EXISTS main.effective_practice_answers;
    DROP VIEW IF EXISTS main.personal_review_events;
    DROP VIEW IF EXISTS main.effective_review_events;
    DROP VIEW IF EXISTS main.study_current_owner;
    DROP VIEW IF EXISTS main.study_exclusions;
    DROP TABLE IF EXISTS main.study_progress_dispatch;
    DROP TABLE IF EXISTS main.study_progress_membership;
    DROP TABLE IF EXISTS main.study_progress_observations;
    DROP TABLE IF EXISTS main.study_progress_reviews;
    DROP TABLE IF EXISTS main.study_progress_revisions;
    DROP TABLE IF EXISTS outbox;
    DROP TABLE IF EXISTS media_transfer_queue;
    DROP TABLE IF EXISTS media_blob_cache;
    DROP TABLE IF EXISTS sync_state;
    DROP TABLE IF EXISTS main.review_mode_sync_state;
    DROP TABLE IF EXISTS main.pending_card_tag_revisions;
    DROP TABLE IF EXISTS main.discarded_guest_demo_reviews;
    DROP TABLE IF EXISTS main.study_rejections;
    DROP TABLE IF EXISTS main.study_repairs;
    DROP TABLE IF EXISTS main.study_local_actions;
    DROP TABLE IF EXISTS main.study_invalidations;
    DROP TABLE IF EXISTS main.study_cancellations;
    DROP TABLE IF EXISTS main.study_state;
    DROP TABLE IF EXISTS main.practice_answers;
    DROP TABLE IF EXISTS main.review_deferrals;
    DROP TABLE IF EXISTS pending_card_maintenance_refresh;
    DROP TABLE IF EXISTS review_events;
    DROP TABLE IF EXISTS media_assets;
    DROP TABLE IF EXISTS decks;
    DROP TABLE IF EXISTS card_tags;
    DROP TABLE IF EXISTS cards;
    DROP TABLE IF EXISTS workspace_scheduler_settings;
    DROP TABLE IF EXISTS user_settings;
    DROP TABLE IF EXISTS first_review_onboarding;
    DROP TABLE IF EXISTS first_card_addition_onboarding;
    DROP TABLE IF EXISTS app_local_settings;
    DROP TABLE IF EXISTS workspaces;
    PRAGMA user_version = 0;
    """
}
