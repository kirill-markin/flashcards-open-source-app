-- Schemas touched/read explicitly: auth, org, sync, ai, catalog, support, billing, community, content, progress, security, pg_catalog.

SET LOCAL lock_timeout = '5s';

-- A replica's current owner can change. Erase receipts by the durable owner before
-- the private ledger cascades, including Undo performed on a second installation.
CREATE FUNCTION auth.erase_study_receipts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM sync.applied_operations_current AS receipt
  USING content.study_actions AS action
  WHERE action.user_id = OLD.user_id AND receipt.entity_type = 'study_action'
    AND (receipt.workspace_id, receipt.replica_id, receipt.operation_id)
      = (action.workspace_id, action.replica_id, action.action_id::text);
  DELETE FROM sync.applied_operations_current AS receipt
  USING content.study_actions AS action JOIN content.study_cancellations AS undo USING (workspace_id, action_id)
  WHERE action.user_id = OLD.user_id AND receipt.entity_type = 'study_undo'
    AND (receipt.workspace_id, receipt.replica_id, receipt.operation_id)
      = (undo.workspace_id, undo.replica_id, undo.undo_operation_id::text);
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION auth.erase_study_receipts() FROM PUBLIC, backend_app, auth_app, reporting_readonly;
CREATE TRIGGER erase_study_receipts BEFORE DELETE ON org.user_settings
  FOR EACH ROW EXECUTE FUNCTION auth.erase_study_receipts();

-- Private helpers run only inside the verified transfers below.
CREATE FUNCTION auth.guest_study_replica(receipt auth.guest_upgrade_history, source_replica UUID)
RETURNS UUID LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE destination UUID;
BEGIN
  SELECT replica.replica_id INTO destination FROM auth.guest_replica_aliases AS mapping
    JOIN sync.workspace_replicas AS replica ON replica.replica_id = mapping.target_replica_id
    WHERE mapping.upgrade_id = receipt.upgrade_id AND mapping.source_guest_replica_id = source_replica
      AND replica.workspace_id = receipt.target_workspace_id AND replica.user_id = receipt.target_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Missing destination replica for guest study replica % during upgrade %',
      source_replica, receipt.upgrade_id USING ERRCODE = '23503';
  END IF;
  RETURN destination;
END;
$$;
REVOKE ALL ON FUNCTION auth.guest_study_replica(auth.guest_upgrade_history, UUID)
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;

CREATE FUNCTION auth.move_guest_study_cards(receipt auth.guest_upgrade_history) RETURNS VOID
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE source_id UUID := receipt.source_guest_workspace_id;
  destination_id UUID := receipt.target_workspace_id;
BEGIN
  -- Practice history can outlive a physical card.
  IF NOT EXISTS (SELECT 1 FROM content.cards WHERE workspace_id = source_id)
    AND NOT EXISTS (SELECT 1 FROM content.study_actions WHERE workspace_id = source_id)
    AND NOT EXISTS (SELECT 1 FROM content.study_cancellations WHERE workspace_id = source_id)
  THEN
    RETURN;
  END IF;
  IF source_id = destination_id OR NOT EXISTS (
    SELECT 1 FROM org.workspace_memberships WHERE workspace_id = source_id
      AND user_id = receipt.source_guest_user_id AND role = 'owner'
  ) OR EXISTS (SELECT 1 FROM org.workspace_memberships WHERE workspace_id = source_id
    AND user_id <> receipt.source_guest_user_id) THEN
    RAISE EXCEPTION 'Guest study transfer requires a distinct, solely owned source workspace %', source_id
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (SELECT 1 FROM content.study_actions WHERE workspace_id = source_id
    AND user_id <> receipt.source_guest_user_id) THEN
    RAISE EXCEPTION 'Guest workspace % still contains another author''s private study actions', source_id
      USING ERRCODE = '23514';
  END IF;

  -- Completed promotion jobs belong to the old workspace and normally cascade
  -- when its cards are recreated. A live job must finish before the move.
  IF EXISTS (SELECT 1 FROM content.generated_media_promotion_jobs
    WHERE workspace_id = source_id AND state IN ('pending', 'leased')) THEN
    RAISE EXCEPTION 'Guest workspace % has a pending media promotion. Retry after completion', source_id;
  END IF;
  DELETE FROM content.generated_media_promotion_jobs WHERE workspace_id = source_id AND state IN ('applied', 'failed');

  UPDATE content.study_actions AS action SET invalidated_at = statement_timestamp(), invalidation_reason = 'inactive'
    WHERE action.workspace_id = source_id AND action.user_id = receipt.source_guest_user_id
      AND action.invalidated_at IS NULL AND NOT EXISTS (SELECT 1 FROM content.cards AS card
        WHERE card.workspace_id = source_id AND card.card_id = action.card_id);

  WITH moved AS (
    UPDATE content.cards SET workspace_id = destination_id,
      last_modified_by_replica_id = auth.guest_study_replica(receipt, last_modified_by_replica_id),
      status_lww = CASE WHEN status_lww IS NOT NULL THEN jsonb_set(status_lww, '{lastModifiedByReplicaId}',
        to_jsonb(auth.guest_study_replica(receipt, (status_lww->>'lastModifiedByReplicaId')::uuid))) END
    WHERE workspace_id = source_id
    RETURNING card_id, last_modified_by_replica_id, last_operation_id, client_updated_at
  )
  INSERT INTO sync.hot_changes(workspace_id, entity_type, entity_id, action, replica_id, operation_id, client_updated_at)
    SELECT destination_id, 'card', card_id::text, 'upsert', last_modified_by_replica_id,
      last_operation_id, client_updated_at FROM moved;

  UPDATE content.study_card_fences SET workspace_id = destination_id WHERE workspace_id = source_id;
  UPDATE content.study_actions SET workspace_id = destination_id, user_id = receipt.target_user_id,
    replica_id = auth.guest_study_replica(receipt, replica_id)
    WHERE workspace_id = source_id AND user_id = receipt.source_guest_user_id;
  -- Review cancellations can survive their author's private ledger.
  UPDATE content.study_cancellations SET workspace_id = destination_id,
    replica_id = auth.guest_study_replica(receipt, replica_id), cancellation_sequence = DEFAULT,
    private_user_id = CASE WHEN private_user_id IS NOT NULL THEN receipt.target_user_id END
    WHERE workspace_id = source_id AND (private_user_id IS NULL OR private_user_id = receipt.source_guest_user_id);
END;
$$;
REVOKE ALL ON FUNCTION auth.move_guest_study_cards(auth.guest_upgrade_history)
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;

CREATE FUNCTION auth.transfer_workspace_study(source_user_id TEXT, target_user_id TEXT, retained_workspaces UUID[])
RETURNS VOID LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  -- The destination keeps its own opaque key on conflict. A new owner never inherits the source key.
  WITH moved AS (
    DELETE FROM content.review_deferrals WHERE user_id = source_user_id
      AND workspace_id = ANY(retained_workspaces)
    RETURNING *
  ), old_changes AS (
    DELETE FROM sync.hot_changes AS change USING moved
    WHERE change.workspace_id = moved.workspace_id AND change.entity_type = 'review_deferral'
      AND change.entity_id = moved.deferral_id::TEXT
  ), grades AS (
    SELECT DISTINCT ON (action.workspace_id, action.card_id) action.*
    FROM unnest(retained_workspaces) AS workspace(id)
    CROSS JOIN LATERAL (
      SELECT * FROM content.study_actions WHERE user_id = source_user_id AND workspace_id = workspace.id
      ORDER BY action_sequence DESC LIMIT 20
    ) AS action
    WHERE action.kind = 'review_rating' AND action.invalidated_at IS NULL
      AND action.occurred_at > statement_timestamp() - interval '24 hours'
      AND NOT EXISTS (SELECT 1 FROM content.study_cancellations WHERE action_id = action.action_id)
    ORDER BY action.workspace_id, action.card_id, action.action_sequence DESC
  ), source_holds AS (
    SELECT * FROM moved
    UNION ALL
    -- A grade without a personal row still clears a stale destination hold.
    SELECT grade.user_id, grade.workspace_id, grade.card_id, NULL, NULL,
      (grade.payload->'beforeSchedule'->>'fsrsLastReviewedAt')::timestamptz, grade.result_revision - 1,
      grade.occurred_at, grade.replica_id, grade.action_id::text, statement_timestamp(), statement_timestamp()
    FROM grades AS grade JOIN content.review_deferrals AS target USING (workspace_id, card_id)
    WHERE target.user_id = target_user_id AND grade.result_deferral_operation_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM moved WHERE workspace_id = grade.workspace_id AND card_id = grade.card_id)
  ), candidates AS (
    -- Both owners' holds and clears compete only on the current scheduling basis.
    SELECT hold.*, COALESCE(latest.client_updated_at, hold.client_updated_at) AS authored_at,
      (date_trunc('milliseconds', hold.observed_fsrs_last_reviewed_at)
         IS NOT DISTINCT FROM date_trunc('milliseconds', card.fsrs_last_reviewed_at)
       AND hold.observed_maintenance_revision BETWEEN card.review_deferral_invalidated_revision AND card.maintenance_revision
       AND (card.maintenance_reset_at IS NULL OR (card.maintenance_reset_at < hold.client_updated_at
         AND (card.review_deferral_invalidated_revision > 0 OR card.maintenance_reset_at < hold.updated_at)))) AS matches_basis
    FROM (
      SELECT * FROM source_holds
      UNION ALL
      SELECT target.* FROM source_holds JOIN content.review_deferrals AS target USING (workspace_id, card_id)
      WHERE target.user_id = target_user_id
    ) AS hold
    JOIN content.cards AS card USING (workspace_id, card_id)
    LEFT JOIN LATERAL (
      SELECT client_updated_at FROM sync.hot_changes
      WHERE workspace_id = hold.workspace_id AND entity_type = 'review_deferral' AND entity_id = hold.deferral_id::TEXT
      ORDER BY change_id DESC LIMIT 1
    ) AS latest ON true
    WHERE card.status = 'active' AND card.deleted_at IS NULL
  ), winners AS (
    -- A stale live destination already projects a tombstone one millisecond past its stored version.
    SELECT source.*, GREATEST(source.client_updated_at, date_trunc('milliseconds', target.client_updated_at)
      + CASE WHEN NOT target.matches_basis AND target.deleted_at IS NULL THEN interval '2 milliseconds'
             ELSE interval '1 millisecond' END) AS published_at
    FROM candidates AS source LEFT JOIN candidates AS target
      ON target.workspace_id = source.workspace_id AND target.card_id = source.card_id
        AND target.user_id = target_user_id
    WHERE source.user_id = source_user_id AND (
      (source.matches_basis AND (target.deferral_id IS NULL OR NOT target.matches_basis OR
        (source.authored_at, source.last_modified_by_replica_id, source.last_operation_id COLLATE "C")
          > (target.authored_at, target.last_modified_by_replica_id, target.last_operation_id COLLATE "C")))
      -- A grade's clear retains its previous basis. Preserve it for Undo only
      -- when there is no current destination hold or clear to displace.
      OR (source.deleted_at IS NOT NULL AND target.matches_basis IS NOT TRUE AND EXISTS (
        SELECT 1 FROM grades WHERE workspace_id = source.workspace_id AND card_id = source.card_id
      ))
    )
  ), bound_grades AS (
    -- Bind only the newest grade to its published clear. Its predecessor stays null for the next Undo.
    UPDATE content.study_actions AS action SET result_deferral_operation_id = winners.last_operation_id
    FROM winners JOIN grades USING (workspace_id, card_id)
    WHERE winners.deferral_id IS NULL AND action.action_id = grades.action_id
  ), lost_lineage AS (
    -- Only the winning owner's chain can restore holds on the merged card.
    UPDATE content.study_actions AS action
      SET invalidated_at = statement_timestamp(), invalidation_reason = 'external_hold'
    FROM source_holds AS source LEFT JOIN winners USING (workspace_id, card_id)
    WHERE action.workspace_id = source.workspace_id AND action.card_id = source.card_id
      AND action.user_id = CASE WHEN winners.card_id IS NULL THEN source_user_id ELSE target_user_id END
      AND action.kind IN ('review_later', 'review_rating') AND action.invalidated_at IS NULL
      AND action.occurred_at > statement_timestamp() - interval '24 hours'
  ), restored AS (
    INSERT INTO content.review_deferrals (
      user_id, workspace_id, card_id, deferred_until, observed_fsrs_last_reviewed_at,
      observed_maintenance_revision, client_updated_at, last_modified_by_replica_id, last_operation_id,
      updated_at, deleted_at
    )
    SELECT target_user_id, workspace_id, card_id, deferred_until, observed_fsrs_last_reviewed_at,
      observed_maintenance_revision, published_at, last_modified_by_replica_id, last_operation_id,
      updated_at, deleted_at
    FROM winners
    ON CONFLICT (user_id, workspace_id, card_id) DO UPDATE SET
      deferred_until = EXCLUDED.deferred_until,
      observed_fsrs_last_reviewed_at = EXCLUDED.observed_fsrs_last_reviewed_at,
      observed_maintenance_revision = EXCLUDED.observed_maintenance_revision,
      client_updated_at = EXCLUDED.client_updated_at,
      last_modified_by_replica_id = EXCLUDED.last_modified_by_replica_id,
      last_operation_id = EXCLUDED.last_operation_id,
      updated_at = EXCLUDED.updated_at,
      deleted_at = EXCLUDED.deleted_at
    RETURNING workspace_id, card_id, deferral_id
  )
  INSERT INTO sync.hot_changes (
    workspace_id, entity_type, entity_id, action, replica_id, operation_id, client_updated_at
  )
  SELECT workspace_id, 'review_deferral', restored.deferral_id::TEXT, 'upsert', last_modified_by_replica_id,
    last_operation_id, authored_at FROM restored JOIN winners USING (workspace_id, card_id);

  UPDATE content.study_cancellations SET private_user_id = target_user_id, cancellation_sequence = DEFAULT
    WHERE private_user_id = source_user_id AND workspace_id = ANY(retained_workspaces);
  UPDATE content.study_cancellations AS undo SET cancellation_sequence = DEFAULT
    FROM content.study_actions AS action
    WHERE action.user_id = source_user_id AND action.workspace_id = ANY(retained_workspaces)
      AND undo.workspace_id = action.workspace_id AND undo.review_event_id = action.action_id;
  -- Keep the global acceptance order across both stacks, including cancelled slots.
  UPDATE content.study_actions SET user_id = target_user_id
    WHERE user_id = source_user_id AND workspace_id = ANY(retained_workspaces);
END;
$$;
REVOKE ALL ON FUNCTION auth.transfer_workspace_study(TEXT, TEXT, UUID[])
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;

CREATE OR REPLACE FUNCTION org.workspace_is_unused_starter(target_workspace_id UUID, historical_baseline JSONB) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM org.workspaces AS workspace
    WHERE workspace.workspace_id = target_workspace_id
      AND (workspace.creation_origin = 'automatic_starter'
        OR workspace.creation_origin = 'unknown' AND historical_baseline IS NOT NULL
          AND historical_baseline = org.workspace_starter_baseline(target_workspace_id))
      AND workspace.name = 'Personal'
      AND workspace.fsrs_algorithm = 'fsrs-6'
      AND workspace.fsrs_desired_retention = 0.9
      AND workspace.fsrs_learning_steps_minutes = '[1,10]'::jsonb
      AND workspace.fsrs_relearning_steps_minutes = '[10]'::jsonb
      AND workspace.fsrs_maximum_interval_days = 36500
      AND workspace.fsrs_enable_fuzz = true
      AND (SELECT count(*) FROM org.workspace_memberships WHERE workspace_id = target_workspace_id) = 1
      AND EXISTS (SELECT 1 FROM org.workspace_memberships
        WHERE workspace_id = target_workspace_id AND role = 'owner')
      AND (SELECT count(*) FROM content.cards WHERE workspace_id = target_workspace_id) <= 1
      AND NOT EXISTS (
        SELECT 1 FROM content.cards AS card
        WHERE card.workspace_id = target_workspace_id AND NOT COALESCE(
          card.deleted_at IS NULL
          AND card.status = 'active'
          AND card.card_type = 'basic'
          AND card.front_text <> ''
          AND (workspace.creation_origin = 'unknown' OR (
            card.metadata->'version' = '1'::jsonb
          AND CASE WHEN jsonb_typeof(card.metadata) = 'object' THEN
            card.metadata - ARRAY['version', 'source', 'onboardingDemo'] END = '{}'::jsonb
          AND (card.metadata->'source' = 'null'::jsonb OR card.metadata->'source' = jsonb_build_object(
            'label', NULL, 'author', NULL, 'comment', NULL, 'importedAt', NULL, 'importId', NULL,
            'createdAt', to_char(date_trunc('milliseconds', card.created_at AT TIME ZONE 'UTC'),
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
          AND jsonb_typeof(card.metadata->'onboardingDemo') = 'object'
          AND card.metadata->'onboardingDemo'->'version' = '1'::jsonb
          AND CASE WHEN jsonb_typeof(card.metadata->'onboardingDemo') = 'object' THEN
            (card.metadata->'onboardingDemo') - ARRAY[
              'version', 'frontText', 'backText', 'tags', 'cardType', 'wasEdited'] END = '{}'::jsonb
          AND (NOT (card.metadata->'onboardingDemo' ? 'wasEdited')
            OR card.metadata->'onboardingDemo'->'wasEdited' = 'false'::jsonb)
          AND card.metadata->'onboardingDemo'->'frontText' = to_jsonb(card.front_text)
          AND card.metadata->'onboardingDemo'->'backText' = to_jsonb(card.back_text)
          AND card.metadata->'onboardingDemo'->'cardType' = to_jsonb(card.card_type)
          AND card.metadata->'onboardingDemo'->'tags' = to_jsonb(ARRAY(
            SELECT DISTINCT tag FROM unnest(card.tags) AS tag ORDER BY tag))
          AND card.tags = ARRAY['demo']::text[]))
          AND card.due_at IS NULL AND card.reps = 0 AND card.lapses = 0
          AND card.fsrs_card_state = 'new' AND card.fsrs_step_index IS NULL
          AND card.fsrs_stability IS NULL AND card.fsrs_difficulty IS NULL
          AND card.fsrs_last_reviewed_at IS NULL AND card.fsrs_scheduled_days IS NULL,
          false)
      )
      -- Stored roots include tombstones and terminal/archived history. Replicas,
      -- bootstrap hot rows and ordinary demo-sync idempotency alone prove no adoption.
      AND NOT EXISTS (SELECT 1 FROM content.decks WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.review_events WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.practice_answers WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.review_deferrals WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.study_actions WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.study_cancellations WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.study_card_fences WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM ai.chat_sessions WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM ai.workspace_chat_instructions WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.media_assets WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.media_upload_sessions WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.media_upload_session_creation_claims WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.media_blob_writer_reservations WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.media_blob_writer_attempts WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM content.generated_media_promotion_jobs WHERE workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM catalog.package_versions WHERE source_workspace_id = target_workspace_id)
      AND NOT EXISTS (SELECT 1 FROM sync.catalog_package_install_idempotency WHERE workspace_id = target_workspace_id)
  );
$$;

CREATE OR REPLACE FUNCTION auth.preview_account_union_with_baselines(source_user_id TEXT, target_user_id TEXT,
  row_limit INTEGER, workspace_limit INTEGER, historical_baselines JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE account_ids TEXT[] := ARRAY[source_user_id, target_user_id]; workspace_ids UUID[];
  owner_count INTEGER; fingerprint TEXT; roots JSONB; preferred UUID; suppressed UUID[]; unused_ids UUID[];
BEGIN
  IF historical_baselines IS NULL OR jsonb_typeof(historical_baselines) <> 'object'
    OR (SELECT count(*) FROM jsonb_object_keys(historical_baselines)) > 256 THEN
    RAISE EXCEPTION 'Bounded historical workspace baselines required' USING ERRCODE = '54000';
  END IF;
  IF row_limit IS NULL OR row_limit NOT BETWEEN 1 AND 50000
    OR workspace_limit IS NULL OR workspace_limit NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'Account union requires row budget 1..50000 and workspace budget 1..256'
      USING ERRCODE = '54000';
  END IF;
  IF source_user_id IS NULL OR target_user_id IS NULL OR source_user_id = target_user_id
    OR btrim(source_user_id) = '' OR btrim(target_user_id) = '' THEN
    RAISE EXCEPTION 'Account union requires two distinct accounts' USING ERRCODE = '23514';
  END IF;
  PERFORM auth.assert_account_live(source_user_id);
  PERFORM auth.assert_account_live(target_user_id);
  IF (SELECT count(*) FROM org.user_settings WHERE user_id = ANY(account_ids)) <> 2
    OR (SELECT count(DISTINCT user_id) FROM auth.user_identities
      WHERE user_id = ANY(account_ids) AND provider_type = 'cognito') <> 2 THEN
    RAISE EXCEPTION 'Account union requires two existing established account profiles' USING ERRCODE = '23514';
  END IF;
  SELECT ARRAY(SELECT DISTINCT workspace_id FROM org.workspace_memberships
    WHERE user_id = ANY(account_ids) ORDER BY workspace_id LIMIT workspace_limit + 1) INTO workspace_ids;
  IF cardinality(workspace_ids) NOT BETWEEN 1 AND workspace_limit THEN
    RAISE EXCEPTION 'Account union workspace inventory is empty or exceeds its budget' USING ERRCODE = '54000';
  END IF;
  WITH owner_rows AS MATERIALIZED (
    SELECT 'org.user_settings' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM org.user_settings AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'auth.account_retirements' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM auth.account_retirements AS r WHERE r.canonical_user_id = ANY(account_ids)
    UNION ALL
    SELECT 'auth.user_identities' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM auth.user_identities AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'auth.agent_api_keys' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM auth.agent_api_keys AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'auth.oauth_connections' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM auth.oauth_connections AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'auth.guest_sessions' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM auth.guest_sessions AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'org.workspace_memberships' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM org.workspace_memberships AS r WHERE r.workspace_id = ANY(workspace_ids)
    UNION ALL
    SELECT 'sync.installations' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM sync.installations AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'sync.workspace_replicas' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM sync.workspace_replicas AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'ai.chat_sessions' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM ai.chat_sessions AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'ai.chat_files' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM ai.chat_files AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'support.feedback_prompt_events' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM support.feedback_prompt_events AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'support.feedback_submissions' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM support.feedback_submissions AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'ai.consent_identities' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM ai.consent_identities AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'billing.purchases' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM billing.purchases AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'billing.grants' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM billing.grants AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'billing.stripe_customer_identities' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM billing.stripe_customer_identities AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'billing.stripe_checkout_attempts' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM billing.stripe_checkout_attempts AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'billing.history_subjects' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM billing.history_subjects AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'billing.user_billing_state' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM billing.user_billing_state AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'billing.entitlement_snapshots' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM billing.entitlement_snapshots AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'ai.usage_events' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM ai.usage_events AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'community.public_profiles' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM community.public_profiles AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'community.public_profile_aliases' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM community.public_profile_aliases AS r WHERE r.canonical_public_profile_id IN (SELECT public_profile_id FROM community.public_profiles WHERE user_id = ANY(account_ids))
    UNION ALL
    SELECT 'community.friendships' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM community.friendships AS r WHERE r.viewer_user_id = ANY(account_ids) OR r.friend_user_id = ANY(account_ids)
    UNION ALL
    SELECT 'community.friend_invitations' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM community.friend_invitations AS r WHERE r.inviter_user_id = ANY(account_ids) OR r.accepted_by_user_id = ANY(account_ids)
    UNION ALL
    SELECT 'content.review_events' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM content.review_events AS r WHERE r.reviewed_by_user_id = ANY(account_ids)
    UNION ALL
    SELECT 'content.practice_answers' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM content.practice_answers AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'content.review_deferrals' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM content.review_deferrals AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'content.study_actions', encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex')
      FROM content.study_actions AS r WHERE r.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'content.study_cancellations', encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex')
      FROM content.study_cancellations AS r WHERE r.private_user_id = ANY(account_ids)
    UNION ALL
    SELECT 'content.study_cancellations', encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex')
      FROM content.study_actions AS action JOIN content.study_cancellations AS r
        ON r.workspace_id = action.workspace_id AND r.review_event_id = action.action_id
      WHERE action.user_id = ANY(account_ids)
    UNION ALL
    SELECT 'community.public_review_activity_facts' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM community.public_review_activity_facts AS r WHERE r.reviewed_by_user_id = ANY(account_ids) OR r.public_profile_id IN (SELECT public_profile_id FROM community.public_profiles WHERE user_id = ANY(account_ids))
    UNION ALL
    SELECT 'progress.user_active_review_days' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM progress.user_active_review_days AS r WHERE r.reviewed_by_user_id = ANY(account_ids)
    UNION ALL
    SELECT 'community.leaderboard_snapshot_entries' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM community.leaderboard_snapshot_entries AS r WHERE r.public_profile_id IN (SELECT public_profile_id FROM community.public_profiles WHERE user_id = ANY(account_ids))
    UNION ALL
    SELECT 'community.streak_leaderboard_snapshot_entries' AS category, encode(sha256(convert_to(to_jsonb(r)::TEXT, 'UTF8')), 'hex') AS digest FROM community.streak_leaderboard_snapshot_entries AS r WHERE r.public_profile_id IN (SELECT public_profile_id FROM community.public_profiles WHERE user_id = ANY(account_ids))
    LIMIT row_limit + 1
  )
  SELECT count(*)::INTEGER, encode(sha256(convert_to(COALESCE(string_agg(category || ':' || digest, ',' ORDER BY category, digest), ''), 'UTF8')), 'hex')
    INTO owner_count, fingerprint FROM owner_rows;
  IF owner_count > row_limit THEN
    RAISE EXCEPTION 'Account union owner inventory exceeds its row budget' USING ERRCODE = '54000';
  END IF;
  SELECT ARRAY(SELECT workspace.workspace_id FROM org.workspaces AS workspace
    WHERE workspace.workspace_id = ANY(workspace_ids)
      AND org.workspace_is_unused_starter(workspace.workspace_id,COALESCE(historical_baselines->workspace.workspace_id::TEXT,
        (SELECT baseline FROM org.workspace_starter_baselines WHERE workspace_id=workspace.workspace_id)))
    ORDER BY workspace.workspace_id) INTO unused_ids;
  SELECT jsonb_agg(jsonb_build_object('workspace', to_jsonb(workspace),
    'unusedStarter', workspace.workspace_id = ANY(unused_ids)) ORDER BY workspace.workspace_id)
    INTO roots FROM org.workspaces AS workspace WHERE workspace.workspace_id = ANY(workspace_ids);
  SELECT workspace.workspace_id INTO preferred FROM org.workspaces AS workspace
  WHERE workspace.workspace_id = ANY(workspace_ids)
  ORDER BY workspace.workspace_id = ANY(unused_ids),
    workspace.workspace_id IS DISTINCT FROM (SELECT workspace_id FROM org.user_settings WHERE user_id = target_user_id),
    workspace.workspace_id IS DISTINCT FROM (SELECT workspace_id FROM org.user_settings WHERE user_id = source_user_id),
    workspace.created_at, workspace.workspace_id LIMIT 1;
  suppressed := array_remove(unused_ids, preferred);
  RETURN jsonb_build_object('sourceUserId', source_user_id, 'targetUserId', target_user_id,
    'rowLimit', row_limit, 'workspaceLimit', workspace_limit, 'ownerRows', owner_count,
    'fingerprint', fingerprint, 'workspaces', roots, 'workspaceIds', workspace_ids,
    'selectedWorkspaceId', preferred, 'suppressedWorkspaceIds', suppressed,
    'settingsPolicy', 'target_with_restrictive_privacy', 'publicProfilePolicy', 'target_with_restrictive_visibility');
END;
$$;

CREATE OR REPLACE FUNCTION community.transfer_account_community(source_user_id TEXT, target_user_id TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE source_profile UUID; target_profile UUID; private_workspaces UUID[];
BEGIN
  PERFORM auth.lock_account_retirement(source_user_id, target_user_id);
  SELECT ARRAY(
    SELECT workspace_id FROM content.review_deferrals WHERE user_id = source_user_id
    UNION
    SELECT workspace_id FROM content.practice_answers WHERE user_id = source_user_id
    UNION
    SELECT workspace_id FROM content.study_actions WHERE user_id = source_user_id
    UNION
    SELECT workspace_id FROM content.study_cancellations WHERE private_user_id = source_user_id
  ) INTO private_workspaces;
  INSERT INTO sync.workspace_sync_metadata(workspace_id)
    SELECT unnest(private_workspaces) ORDER BY 1 ON CONFLICT (workspace_id) DO NOTHING;
  PERFORM 1 FROM sync.workspace_sync_metadata WHERE workspace_id = ANY(private_workspaces)
    ORDER BY workspace_id FOR UPDATE;

  PERFORM 1 FROM community.public_profiles WHERE user_id IN (source_user_id, target_user_id)
    ORDER BY user_id FOR UPDATE;
  SELECT public_profile_id INTO source_profile FROM community.public_profiles WHERE user_id = source_user_id;
  SELECT public_profile_id INTO target_profile FROM community.public_profiles WHERE user_id = target_user_id;

  IF source_profile IS NOT NULL THEN
    IF target_profile IS NULL THEN
      UPDATE community.public_profiles SET user_id = target_user_id, updated_at = now()
        WHERE user_id = source_user_id;
      target_profile := source_profile;
    ELSE
      UPDATE community.public_profiles AS target SET
        leaderboard_participation_enabled = target.leaderboard_participation_enabled
          AND source.leaderboard_participation_enabled,
        updated_at = now()
      FROM community.public_profiles AS source
      WHERE target.user_id = target_user_id AND source.user_id = source_user_id;
    END IF;
  END IF;

  -- Historical shared-workspace authorship moves too; no event or scheduling value changes.
  UPDATE content.review_events SET reviewed_by_user_id = target_user_id
    WHERE reviewed_by_user_id = source_user_id;
  UPDATE community.public_review_activity_facts SET
    reviewed_by_user_id = CASE WHEN reviewed_by_user_id = source_user_id THEN target_user_id ELSE reviewed_by_user_id END,
    public_profile_id = CASE WHEN public_profile_id = source_profile THEN target_profile ELSE public_profile_id END
    WHERE reviewed_by_user_id = source_user_id OR public_profile_id = source_profile;

  -- Reassign the globally unique attempt in place, past any destination history cursor.
  UPDATE content.practice_answers SET user_id = target_user_id, practice_sequence = DEFAULT
    WHERE user_id = source_user_id;

  PERFORM auth.transfer_workspace_study(source_user_id, target_user_id, private_workspaces);

  DELETE FROM progress.user_active_review_days WHERE reviewed_by_user_id IN (source_user_id, target_user_id);
  INSERT INTO progress.user_active_review_days (
    reviewed_by_user_id, local_date, review_count, practice_count, first_reviewed_at_client,
    last_reviewed_at_client, time_zone, time_zone_source
  )
  SELECT target_user_id, local_date, count(*) FILTER (WHERE NOT practice)::INTEGER,
    count(*) FILTER (WHERE practice)::INTEGER, min(answered_at), max(answered_at),
    (array_agg(time_zone ORDER BY answered_at, practice, id))[1],
    (array_agg(time_zone_source ORDER BY answered_at, practice, id))[1]
  FROM progress.effective_study_answers WHERE user_id = target_user_id
  GROUP BY local_date;

  -- Insert transformed edges first: an existing canonical edge owns its private label and audit.
  INSERT INTO community.friendships (
    viewer_user_id, friend_user_id, friend_public_profile_id, friend_display_name,
    created_from_invitation_id, created_at
  )
  SELECT CASE WHEN viewer_user_id = source_user_id THEN target_user_id ELSE viewer_user_id END,
    CASE WHEN friend_user_id = source_user_id THEN target_user_id ELSE friend_user_id END,
    CASE WHEN friend_user_id = source_user_id THEN target_profile ELSE friend_public_profile_id END,
    friend_display_name, created_from_invitation_id, created_at
  FROM community.friendships
  WHERE (viewer_user_id = source_user_id OR friend_user_id = source_user_id)
    AND CASE WHEN viewer_user_id = source_user_id THEN target_user_id ELSE viewer_user_id END
      <> CASE WHEN friend_user_id = source_user_id THEN target_user_id ELSE friend_user_id END
  ON CONFLICT (viewer_user_id, friend_user_id) DO NOTHING;
  DELETE FROM community.friendships WHERE viewer_user_id = source_user_id OR friend_user_id = source_user_id;
  UPDATE community.friend_invitations SET
    inviter_user_id = CASE WHEN inviter_user_id = source_user_id THEN target_user_id ELSE inviter_user_id END,
    accepted_by_user_id = CASE WHEN accepted_by_user_id = source_user_id THEN target_user_id ELSE accepted_by_user_id END
    WHERE inviter_user_id = source_user_id OR accepted_by_user_id = source_user_id;

  -- Only these profiles are stale. Ordinary jobs regenerate counts and streaks from retained facts.
  DELETE FROM community.leaderboard_snapshot_entries WHERE public_profile_id IN (source_profile, target_profile);
  DELETE FROM community.streak_leaderboard_snapshot_entries WHERE public_profile_id IN (source_profile, target_profile);
  IF source_profile IS NOT NULL AND source_profile <> target_profile THEN
    UPDATE community.public_profile_aliases SET canonical_public_profile_id = target_profile
      WHERE canonical_public_profile_id = source_profile;
    DELETE FROM community.public_profiles WHERE user_id = source_user_id;
    INSERT INTO community.public_profile_aliases(alias_public_profile_id, canonical_public_profile_id)
      VALUES (source_profile, target_profile);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION auth.transfer_guest_owned_workspaces(upgrade UUID, secret_hash TEXT)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE receipt auth.guest_upgrade_history%ROWTYPE; retained_workspaces UUID[];
  private_workspaces UUID[]; affected_dates DATE[];
BEGIN
  -- The backend writes the receipt only after verifying the guest credential and target sign-in.
  SELECT * INTO receipt FROM auth.guest_upgrade_history AS history
    WHERE history.upgrade_id = upgrade
      AND history.source_guest_user_id = security.current_user_id()
      AND history.source_guest_session_secret_hash = secret_hash;
  IF NOT FOUND OR receipt.source_guest_user_id = receipt.target_user_id
    OR NOT EXISTS (SELECT 1 FROM auth.guest_sessions AS session
      WHERE session.session_id = receipt.source_guest_session_id
        AND session.user_id = receipt.source_guest_user_id
        AND session.session_secret_hash = secret_hash
        AND session.revoked_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM org.user_settings
      WHERE user_id = receipt.source_guest_user_id AND workspace_id = receipt.source_guest_workspace_id)
    OR EXISTS (SELECT 1 FROM auth.user_identities WHERE user_id = receipt.source_guest_user_id)
    OR NOT EXISTS (SELECT 1 FROM auth.user_identities
      WHERE provider_type = 'cognito' AND provider_subject = receipt.target_subject_user_id
        AND user_id = receipt.target_user_id)
    OR NOT EXISTS (SELECT 1 FROM org.workspace_memberships
      WHERE workspace_id = receipt.target_workspace_id AND user_id = receipt.target_user_id)
    THEN
      RAISE EXCEPTION 'Workspace ownership transfer requires a live guest upgrade' USING ERRCODE = '42501';
  END IF;

  SELECT ARRAY(SELECT workspace_id FROM org.workspace_memberships
    WHERE user_id = receipt.source_guest_user_id AND role = 'owner'
      AND workspace_id <> receipt.source_guest_workspace_id ORDER BY workspace_id)
    INTO retained_workspaces;
  INSERT INTO org.workspace_memberships AS destination(workspace_id, user_id, role, created_at)
    SELECT workspace_id, receipt.target_user_id, role, created_at
    FROM org.workspace_memberships
    WHERE user_id = receipt.source_guest_user_id AND workspace_id = ANY(retained_workspaces)
    ORDER BY workspace_id
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role
    WHERE destination.role <> EXCLUDED.role;

  -- An installation returning to the same workspace derives the same replica ID.
  UPDATE sync.workspace_replicas SET user_id = receipt.target_user_id
    WHERE user_id = receipt.source_guest_user_id AND workspace_id = ANY(retained_workspaces);

  private_workspaces := retained_workspaces || ARRAY[receipt.source_guest_workspace_id, receipt.target_workspace_id];
  INSERT INTO sync.workspace_sync_metadata(workspace_id)
    SELECT unnest(private_workspaces) ORDER BY 1 ON CONFLICT (workspace_id) DO NOTHING;
  PERFORM 1 FROM sync.workspace_sync_metadata WHERE workspace_id = ANY(private_workspaces)
    ORDER BY workspace_id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM content.study_actions WHERE user_id = receipt.source_guest_user_id
    AND workspace_id <> receipt.source_guest_workspace_id AND workspace_id <> ALL(retained_workspaces)) THEN
    RAISE EXCEPTION 'Guest % has study history outside owned workspaces during upgrade %',
      receipt.source_guest_user_id, receipt.upgrade_id USING ERRCODE = '23514';
  END IF;
  PERFORM auth.transfer_workspace_study(receipt.source_guest_user_id, receipt.target_user_id, retained_workspaces);
  PERFORM auth.move_guest_study_cards(receipt);

  WITH transferred_answers AS (
    UPDATE content.practice_answers AS answer SET
      user_id = receipt.target_user_id,
      workspace_id = CASE WHEN answer.workspace_id = receipt.source_guest_workspace_id
        THEN receipt.target_workspace_id ELSE answer.workspace_id END,
      replica_id = CASE WHEN answer.workspace_id = receipt.source_guest_workspace_id
        THEN auth.guest_study_replica(receipt, answer.replica_id) ELSE answer.replica_id END,
      practice_sequence = DEFAULT
    WHERE answer.user_id = receipt.source_guest_user_id
      AND (answer.workspace_id = receipt.source_guest_workspace_id OR answer.workspace_id = ANY(retained_workspaces))
    RETURNING local_date
  ), transferred_reviews AS (
    UPDATE content.review_events SET reviewed_by_user_id = receipt.target_user_id
      WHERE reviewed_by_user_id = receipt.source_guest_user_id AND workspace_id = ANY(retained_workspaces)
      RETURNING review_event_id, reviewed_local_date
  ), selected_reviews AS (
    UPDATE content.review_events SET workspace_id = receipt.target_workspace_id,
      replica_id = auth.guest_study_replica(receipt, replica_id), review_sequence = DEFAULT,
      reviewed_by_user_id = CASE WHEN reviewed_by_user_id = receipt.source_guest_user_id
        THEN receipt.target_user_id ELSE reviewed_by_user_id END
    WHERE workspace_id = receipt.source_guest_workspace_id
    RETURNING review_event_id, reviewed_local_date, reviewed_by_user_id
  ), owned_reviews AS (
    SELECT * FROM transferred_reviews
    UNION ALL
    SELECT review_event_id, reviewed_local_date FROM selected_reviews WHERE reviewed_by_user_id = receipt.target_user_id
  ), transferred_facts AS (
    UPDATE community.public_review_activity_facts AS fact
      SET reviewed_by_user_id = receipt.target_user_id,
        public_profile_id = (SELECT public_profile_id FROM community.public_profiles WHERE user_id = receipt.target_user_id)
      FROM owned_reviews AS review
      WHERE fact.review_event_id = review.review_event_id
        AND fact.reviewed_by_user_id = receipt.source_guest_user_id
  )
  SELECT ARRAY(
    SELECT local_date FROM transferred_answers
    UNION
    SELECT reviewed_local_date FROM owned_reviews WHERE reviewed_local_date IS NOT NULL
  ) INTO affected_dates;

  DELETE FROM progress.user_active_review_days
    WHERE reviewed_by_user_id = receipt.target_user_id AND local_date = ANY(affected_dates);
  INSERT INTO progress.user_active_review_days (
    reviewed_by_user_id, local_date, review_count, practice_count, first_reviewed_at_client,
    last_reviewed_at_client, time_zone, time_zone_source
  )
  SELECT receipt.target_user_id, local_date, count(*) FILTER (WHERE NOT practice)::INTEGER,
    count(*) FILTER (WHERE practice)::INTEGER, min(answered_at), max(answered_at),
    (array_agg(time_zone ORDER BY answered_at, practice, id))[1],
    (array_agg(time_zone_source ORDER BY answered_at, practice, id))[1]
  FROM progress.effective_study_answers
  WHERE user_id = receipt.target_user_id AND local_date = ANY(affected_dates)
  GROUP BY local_date ORDER BY local_date;
END;
$$;
