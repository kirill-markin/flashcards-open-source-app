-- Schemas touched/read explicitly: content, org, sync, progress, security, pg_catalog.

SET LOCAL lock_timeout = '5s';

-- Tag-only revisions leave this lower bound on a tap's maintenance basis unchanged.
ALTER TABLE content.cards
  ADD COLUMN review_deferral_invalidated_revision BIGINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT cards_review_deferral_invalidated_revision CHECK (
    review_deferral_invalidated_revision BETWEEN 0 AND maintenance_revision
  ) NOT VALID;

-- Internal maintenance metadata must not change existing starter digests.
CREATE OR REPLACE FUNCTION org.workspace_starter_baseline(target_workspace_id UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('workspace',encode(sha256(convert_to((to_jsonb(w)-'starter_suppressed_at')::TEXT,'UTF8')),'hex'),
    'cards',encode(sha256(convert_to(COALESCE((SELECT jsonb_agg(
      CASE WHEN c.status = 'active' THEN to_jsonb(c) - ARRAY['status', 'status_lww', 'review_deferral_invalidated_revision']
        ELSE to_jsonb(c) - ARRAY['status_lww', 'review_deferral_invalidated_revision'] END ORDER BY card_id
    ) FROM content.cards c WHERE c.workspace_id=w.workspace_id),'[]'::JSONB)::TEXT,'UTF8')),'hex'))
  FROM org.workspaces w WHERE w.workspace_id=target_workspace_id
    AND (SELECT count(*) FROM content.cards WHERE workspace_id=target_workspace_id) <= 1;
$$;

CREATE TABLE content.review_deferrals (
  user_id TEXT NOT NULL REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES org.workspaces(workspace_id) ON DELETE CASCADE,
  card_id UUID NOT NULL REFERENCES content.cards(card_id) ON DELETE CASCADE,
  deferral_id UUID NOT NULL UNIQUE DEFAULT pg_catalog.gen_random_uuid(),
  deferred_until TIMESTAMPTZ,
  observed_fsrs_last_reviewed_at TIMESTAMPTZ,
  observed_maintenance_revision BIGINT NOT NULL CHECK (observed_maintenance_revision BETWEEN 0 AND 9007199254740991),
  client_updated_at TIMESTAMPTZ NOT NULL,
  last_modified_by_replica_id UUID NOT NULL,
  last_operation_id TEXT NOT NULL CHECK (pg_catalog.btrim(last_operation_id) <> ''),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, workspace_id, card_id),
  CONSTRAINT review_deferrals_replica_workspace_fk
    FOREIGN KEY (workspace_id, last_modified_by_replica_id) REFERENCES sync.workspace_replicas(workspace_id, replica_id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT review_deferrals_deadline CHECK ((deferred_until IS NULL) = (deleted_at IS NOT NULL))
);

CREATE INDEX idx_review_deferrals_live_deadline
  ON content.review_deferrals(user_id, workspace_id, deferred_until, card_id)
  WHERE deleted_at IS NULL;

CREATE INDEX idx_review_deferrals_card
  ON content.review_deferrals(card_id, workspace_id);

CREATE INDEX idx_review_deferrals_workspace_replica
  ON content.review_deferrals(workspace_id, last_modified_by_replica_id);

-- Card removal must leave the personal history and its pagination cursor intact.
CREATE TABLE content.practice_answers (
  attempt_id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES org.workspaces(workspace_id) ON DELETE CASCADE,
  card_id UUID NOT NULL,
  session_id UUID NOT NULL,
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 0 AND 3),
  answered_at_client TIMESTAMPTZ NOT NULL,
  answered_at_server TIMESTAMPTZ NOT NULL DEFAULT now(),
  time_zone TEXT NOT NULL CHECK (pg_catalog.btrim(time_zone) <> ''),
  local_date DATE NOT NULL,
  replica_id UUID NOT NULL,
  delay_seconds INTEGER NOT NULL CHECK (delay_seconds > 0),
  shown_early BOOLEAN NOT NULL,
  practice_sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  UNIQUE (user_id, workspace_id, practice_sequence),
  CONSTRAINT practice_answers_replica_workspace_fk
    FOREIGN KEY (workspace_id, replica_id) REFERENCES sync.workspace_replicas(workspace_id, replica_id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX idx_practice_answers_card_history
  ON content.practice_answers(workspace_id, user_id, card_id, answered_at_client DESC, attempt_id);

CREATE INDEX idx_practice_answers_workspace_replica
  ON content.practice_answers(workspace_id, replica_id);

ALTER TABLE content.review_deferrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE content.practice_answers ENABLE ROW LEVEL SECURITY;

-- Override the content schema's default table and sequence privileges.
REVOKE ALL ON TABLE content.review_deferrals, content.practice_answers FROM backend_app;
REVOKE ALL ON SEQUENCE content.practice_answers_practice_sequence_seq FROM backend_app;

GRANT SELECT ON TABLE content.review_deferrals, content.practice_answers TO backend_app;
GRANT INSERT (
  user_id, workspace_id, card_id, deferred_until, observed_fsrs_last_reviewed_at,
  observed_maintenance_revision, client_updated_at, last_modified_by_replica_id, last_operation_id, deleted_at
), UPDATE (
  deferred_until, observed_fsrs_last_reviewed_at, observed_maintenance_revision,
  client_updated_at, last_modified_by_replica_id, last_operation_id, updated_at, deleted_at
) ON TABLE content.review_deferrals TO backend_app;

GRANT INSERT (
  attempt_id, user_id, workspace_id, card_id, session_id, rating, answered_at_client,
  time_zone, local_date, replica_id, delay_seconds, shown_early
) ON TABLE content.practice_answers TO backend_app;

CREATE POLICY review_deferrals_personal ON content.review_deferrals TO backend_app
  USING (user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id))
  WITH CHECK (
    user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id)
    AND EXISTS (SELECT 1 FROM content.cards AS card
      WHERE card.workspace_id = review_deferrals.workspace_id AND card.card_id = review_deferrals.card_id)
    AND EXISTS (SELECT 1 FROM sync.workspace_replicas AS replica
      WHERE replica.workspace_id = review_deferrals.workspace_id AND replica.replica_id = review_deferrals.last_modified_by_replica_id)
  );

CREATE POLICY practice_answers_personal ON content.practice_answers TO backend_app
  USING (user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id))
  WITH CHECK (
    user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id)
    AND EXISTS (SELECT 1 FROM content.cards AS card
      WHERE card.workspace_id = practice_answers.workspace_id AND card.card_id = practice_answers.card_id)
    AND EXISTS (SELECT 1 FROM sync.workspace_replicas AS replica
      WHERE replica.workspace_id = practice_answers.workspace_id AND replica.replica_id = practice_answers.replica_id)
  );

-- The old checks and constant defaults already satisfy these predicates. Scanning
-- existing rows here would keep exclusive locks through the migration commit.
ALTER TABLE org.user_settings
  ADD COLUMN review_later_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN review_later_delay_seconds INTEGER NOT NULL DEFAULT 7200,
  ADD COLUMN practice_again_seconds INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN practice_hard_seconds INTEGER NOT NULL DEFAULT 600,
  ADD COLUMN practice_good_seconds INTEGER NOT NULL DEFAULT 900,
  ADD COLUMN practice_easy_seconds INTEGER NOT NULL DEFAULT 1200,
  ADD COLUMN practice_later_seconds INTEGER NOT NULL DEFAULT 1500,
  ADD CONSTRAINT user_settings_review_mode_delays CHECK (
    review_later_delay_seconds > 0 AND practice_again_seconds > 0 AND practice_hard_seconds > 0
    AND practice_good_seconds > 0 AND practice_easy_seconds > 0 AND practice_later_seconds > 0
  ) NOT VALID;

ALTER TABLE progress.user_active_review_days
  ADD COLUMN practice_count INTEGER NOT NULL DEFAULT 0,
  DROP CONSTRAINT user_active_review_days_review_count_check,
  ADD CONSTRAINT user_active_review_days_counts CHECK (
    review_count >= 0 AND practice_count >= 0 AND (review_count > 0 OR practice_count > 0)
  ) NOT VALID;

GRANT SELECT (practice_count), INSERT (practice_count), UPDATE (practice_count)
  ON TABLE progress.user_active_review_days TO backend_app;

ALTER TABLE sync.hot_changes
  DROP CONSTRAINT hot_changes_entity_type_check,
  ADD CONSTRAINT hot_changes_entity_type_check CHECK (
    entity_type IN ('card', 'deck', 'workspace_scheduler_settings', 'media_asset', 'review_deferral')
  ) NOT VALID;

ALTER TABLE sync.applied_operations_current
  DROP CONSTRAINT applied_operations_current_entity_type_check,
  ADD CONSTRAINT applied_operations_current_entity_type_check CHECK (
    entity_type IN ('card', 'deck', 'workspace_scheduler_settings', 'review_event', 'media_asset',
                    'review_deferral', 'practice_answer')
  ) NOT VALID;
