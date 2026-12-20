-- Schemas touched/read explicitly: content, sync, org, security, progress, pg_catalog.

SET LOCAL lock_timeout = '5s';

CREATE INDEX idx_review_events_owner_day ON content.review_events(reviewed_by_user_id, reviewed_local_date)
  WHERE reviewed_local_date IS NOT NULL;
CREATE INDEX idx_practice_answers_owner_day ON content.practice_answers(user_id, local_date);

ALTER TABLE sync.applied_operations_current
  DROP CONSTRAINT applied_operations_current_entity_type_check,
  ADD CONSTRAINT applied_operations_current_entity_type_check CHECK (
    entity_type IN ('card', 'deck', 'workspace_scheduler_settings', 'review_event', 'media_asset',
                    'review_deferral', 'practice_answer', 'study_action', 'study_undo')
  ) NOT VALID;

CREATE FUNCTION content.is_study_schedule(snapshot JSONB)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT jsonb_typeof(snapshot) = 'object' AND snapshot ?& fields AND snapshot - fields = '{}'::jsonb
  FROM (VALUES (ARRAY['dueAt', 'reps', 'lapses', 'fsrsCardState', 'fsrsStepIndex', 'fsrsStability',
                      'fsrsDifficulty', 'fsrsLastReviewedAt', 'fsrsScheduledDays'])) AS schedule(fields);
$$;
REVOKE ALL ON FUNCTION content.is_study_schedule(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION content.is_study_schedule(JSONB) TO backend_app;

-- Every rating uses its action UUID as the immutable answer ID. Later has no answer.
CREATE TABLE content.study_actions (
  action_id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES org.workspaces(workspace_id) ON DELETE CASCADE,
  replica_id UUID NOT NULL,
  card_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review_rating', 'review_later', 'practice_rating', 'practice_later')),
  occurred_at TIMESTAMPTZ NOT NULL,
  action_sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  depends_on_operation_id UUID CHECK (depends_on_operation_id <> action_id),
  payload JSONB NOT NULL,
  previous_deferred_until TIMESTAMPTZ,
  previous_deferral_operation_id TEXT,
  result_deferral_operation_id TEXT,
  result_revision BIGINT NOT NULL CHECK (result_revision BETWEEN 0 AND 9007199254740991),
  resulting_hot_change_id BIGINT,
  review_event_id UUID GENERATED ALWAYS AS (CASE WHEN kind = 'review_rating' THEN action_id END) STORED
    REFERENCES content.review_events(review_event_id) ON DELETE CASCADE,
  attempt_id UUID GENERATED ALWAYS AS (CASE WHEN kind = 'practice_rating' THEN action_id END) STORED
    REFERENCES content.practice_answers(attempt_id) ON DELETE CASCADE,
  invalidated_at TIMESTAMPTZ,
  invalidation_reason TEXT,
  FOREIGN KEY (workspace_id, replica_id) REFERENCES sync.workspace_replicas(workspace_id, replica_id)
    DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (user_id, workspace_id, action_sequence),
  CHECK ((invalidated_at IS NULL) = (invalidation_reason IS NULL)),
  CHECK (previous_deferred_until IS NULL OR previous_deferral_operation_id IS NOT NULL),
  CHECK (kind IN ('review_rating', 'review_later') OR
    (previous_deferred_until IS NULL AND previous_deferral_operation_id IS NULL AND result_deferral_operation_id IS NULL)),
  CHECK ((jsonb_typeof(payload) = 'object' AND payload->'version' = '1'::jsonb
    AND payload->>'kind' = kind AND (payload->>'cardId')::uuid = card_id
    AND payload->'filter'->>'kind' IN ('allCards', 'deck', 'tags', 'catalogImport')) IS TRUE),
  CHECK ((payload ? 'beforeSchedule') = (kind = 'review_rating')
    AND (payload ? 'afterSchedule') = (kind = 'review_rating')),
  CHECK (kind <> 'review_rating' OR (
    content.is_study_schedule(payload->'beforeSchedule') AND content.is_study_schedule(payload->'afterSchedule')
  ))
);

CREATE INDEX idx_study_actions_card ON content.study_actions(workspace_id, card_id, occurred_at)
  WHERE invalidated_at IS NULL;
CREATE INDEX idx_study_actions_replica ON content.study_actions(workspace_id, replica_id);
CREATE INDEX idx_study_actions_review ON content.study_actions(review_event_id) WHERE review_event_id IS NOT NULL;
CREATE INDEX idx_study_actions_attempt ON content.study_actions(attempt_id) WHERE attempt_id IS NOT NULL;

-- A cancelled shared answer outlives erasure of the author's private stack.
-- Private cancellations disappear along with their owner.
CREATE TABLE content.study_cancellations (
  action_id UUID PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('review_rating', 'review_later', 'practice_rating', 'practice_later')),
  workspace_id UUID NOT NULL REFERENCES org.workspaces(workspace_id) ON DELETE CASCADE,
  private_user_id TEXT REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  replica_id UUID NOT NULL,
  undo_operation_id UUID NOT NULL UNIQUE CHECK (undo_operation_id <> action_id),
  depends_on_operation_id UUID CHECK (depends_on_operation_id <> undo_operation_id),
  client_updated_at TIMESTAMPTZ NOT NULL,
  cancelled_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  cancellation_sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  result_revision BIGINT NOT NULL CHECK (result_revision BETWEEN 0 AND 9007199254740991),
  resulting_hot_change_id BIGINT,
  review_event_id UUID GENERATED ALWAYS AS (CASE WHEN kind = 'review_rating' THEN action_id END) STORED
    REFERENCES content.review_events(review_event_id) ON DELETE CASCADE,
  attempt_id UUID GENERATED ALWAYS AS (CASE WHEN kind = 'practice_rating' THEN action_id END) STORED
    REFERENCES content.practice_answers(attempt_id) ON DELETE CASCADE,
  CHECK ((private_user_id IS NULL) = (kind = 'review_rating')),
  FOREIGN KEY (workspace_id, replica_id) REFERENCES sync.workspace_replicas(workspace_id, replica_id)
    DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (workspace_id, cancellation_sequence)
);

CREATE INDEX idx_study_cancellations_private ON content.study_cancellations(private_user_id, workspace_id, cancellation_sequence)
  WHERE private_user_id IS NOT NULL;
CREATE INDEX idx_study_cancellations_shared ON content.study_cancellations(workspace_id, cancellation_sequence)
  WHERE private_user_id IS NULL;
CREATE INDEX idx_study_cancellations_replica ON content.study_cancellations(workspace_id, replica_id);
CREATE INDEX idx_study_cancellations_review ON content.study_cancellations(review_event_id) WHERE review_event_id IS NOT NULL;
CREATE INDEX idx_study_cancellations_attempt ON content.study_cancellations(attempt_id) WHERE attempt_id IS NOT NULL;

-- Unlike maintenance_reset_at this fence never asks a legacy writer to replay a reset.
CREATE TABLE content.study_card_fences (
  workspace_id UUID NOT NULL REFERENCES org.workspaces(workspace_id) ON DELETE CASCADE,
  card_id UUID PRIMARY KEY REFERENCES content.cards(card_id) ON DELETE CASCADE,
  fenced_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_study_card_fences_workspace ON content.study_card_fences(workspace_id);

ALTER TABLE content.study_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE content.study_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE content.study_card_fences ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON content.study_actions, content.study_cancellations, content.study_card_fences FROM backend_app;
REVOKE ALL ON SEQUENCE content.study_actions_action_sequence_seq,
  content.study_cancellations_cancellation_sequence_seq FROM backend_app;

GRANT SELECT ON content.study_actions, content.study_cancellations, content.study_card_fences TO backend_app;
GRANT INSERT (action_id, user_id, workspace_id, replica_id, card_id, kind, occurred_at, depends_on_operation_id,
  payload, previous_deferred_until, previous_deferral_operation_id, result_deferral_operation_id,
  result_revision, resulting_hot_change_id) ON content.study_actions TO backend_app;
GRANT INSERT (action_id, kind, workspace_id, private_user_id, replica_id, undo_operation_id,
  depends_on_operation_id, client_updated_at, result_revision, resulting_hot_change_id)
  ON content.study_cancellations TO backend_app;
GRANT INSERT, UPDATE (fenced_at) ON content.study_card_fences TO backend_app;

CREATE POLICY study_actions_personal ON content.study_actions TO backend_app
  USING (user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id))
  WITH CHECK (
    user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id)
    AND EXISTS (SELECT 1 FROM sync.workspace_replicas r
      WHERE (r.workspace_id, r.replica_id) = (study_actions.workspace_id, study_actions.replica_id))
    AND EXISTS (SELECT 1 FROM content.cards c
      WHERE (c.workspace_id, c.card_id) = (study_actions.workspace_id, study_actions.card_id))
    AND (kind <> 'review_rating' OR EXISTS (
      SELECT 1 FROM content.review_events e WHERE e.review_event_id = study_actions.action_id
        AND e.reviewed_by_user_id = security.current_user_id()
        AND (e.workspace_id, e.replica_id, e.card_id, e.reviewed_at_client, e.rating) =
          (study_actions.workspace_id, study_actions.replica_id, study_actions.card_id,
           study_actions.occurred_at, (study_actions.payload->>'rating')::int)))
    AND (kind <> 'practice_rating' OR EXISTS (
      SELECT 1 FROM content.practice_answers a WHERE a.attempt_id = study_actions.action_id
        AND (a.workspace_id, a.replica_id, a.card_id, a.answered_at_client, a.rating) =
          (study_actions.workspace_id, study_actions.replica_id, study_actions.card_id,
           study_actions.occurred_at, (study_actions.payload->>'rating')::int)))
  );

CREATE POLICY study_cancellations_visible ON content.study_cancellations TO backend_app
  USING (security.current_workspace_access_allowed(workspace_id)
    AND (private_user_id IS NULL OR private_user_id = security.current_user_id()))
  WITH CHECK (
    security.current_workspace_access_allowed(workspace_id)
    AND (private_user_id IS NULL OR private_user_id = security.current_user_id())
    AND EXISTS (SELECT 1 FROM sync.workspace_replicas r
      WHERE (r.workspace_id, r.replica_id) = (study_cancellations.workspace_id, study_cancellations.replica_id))
    AND EXISTS (SELECT 1 FROM content.study_actions a
      WHERE (a.workspace_id, a.action_id, a.kind) =
        (study_cancellations.workspace_id, study_cancellations.action_id, study_cancellations.kind)
        AND a.user_id = security.current_user_id() AND a.invalidated_at IS NULL)
  );

CREATE POLICY study_card_fences_workspace ON content.study_card_fences TO backend_app
  USING (security.current_workspace_access_allowed(workspace_id))
  WITH CHECK (security.current_workspace_access_allowed(workspace_id) AND EXISTS (
    SELECT 1 FROM content.cards c WHERE (c.workspace_id, c.card_id) =
      (study_card_fences.workspace_id, study_card_fences.card_id)));

-- Keep cancelled, expired and invalidated slots inside the limit.
CREATE VIEW content.study_action_stack WITH (security_invoker = true) AS
  WITH recent AS MATERIALIZED (
    SELECT a.* FROM content.study_actions a
    WHERE a.user_id = security.current_user_id() AND a.workspace_id = security.current_workspace_id()
    ORDER BY action_sequence DESC LIMIT 20
  ), numbered AS (
    SELECT recent.*, row_number() OVER (ORDER BY action_sequence DESC) AS position FROM recent
  )
  SELECT n.* FROM numbered n
  WHERE n.invalidated_at IS NULL AND n.occurred_at > statement_timestamp() - interval '24 hours'
    AND NOT EXISTS (SELECT 1 FROM content.study_cancellations c WHERE c.action_id = n.action_id);

-- Cross-owner writes can retire competing restores without reading private history.
CREATE FUNCTION content.invalidate_study_actions(target_workspace UUID, target_card UUID, reason TEXT)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF security.current_workspace_access_allowed(target_workspace) IS NOT TRUE THEN
    RAISE EXCEPTION 'No access to study workspace %', target_workspace USING ERRCODE = '42501';
  END IF;
  IF reason IS NULL OR reason NOT IN ('inactive', 'reset', 'external_review', 'other_reviewer', 'external_hold') THEN
    RAISE EXCEPTION 'Invalid study invalidation reason %', reason USING ERRCODE = '22023';
  END IF;
  UPDATE content.study_actions SET invalidated_at = statement_timestamp(), invalidation_reason = reason
    WHERE workspace_id = target_workspace AND card_id = target_card AND invalidated_at IS NULL
      AND occurred_at > statement_timestamp() - interval '24 hours'
      AND (reason IN ('inactive', 'reset') OR (kind IN ('review_rating', 'review_later') AND (
        reason = 'external_review'
        OR (reason = 'other_reviewer' AND user_id <> security.current_user_id())
        OR (reason = 'external_hold' AND user_id = security.current_user_id())
      )));
END;
$$;

REVOKE ALL ON FUNCTION content.invalidate_study_actions(UUID, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION content.invalidate_study_actions(UUID, UUID, TEXT) TO backend_app;

CREATE VIEW content.effective_review_events WITH (security_invoker = true) AS
  SELECT e.* FROM content.review_events e WHERE NOT EXISTS (
    SELECT 1 FROM content.study_cancellations c WHERE c.review_event_id = e.review_event_id);
CREATE VIEW content.effective_practice_answers WITH (security_invoker = true) AS
  SELECT a.* FROM content.practice_answers a WHERE NOT EXISTS (
    SELECT 1 FROM content.study_cancellations c WHERE c.attempt_id = a.attempt_id);

REVOKE ALL ON content.study_action_stack, content.effective_review_events, content.effective_practice_answers FROM backend_app;
GRANT SELECT ON content.study_action_stack, content.effective_review_events, content.effective_practice_answers TO backend_app;

-- Privileged transfer and rebuild code needs all workspaces, including former memberships.
CREATE VIEW progress.effective_study_answers WITH (security_invoker = true) AS
  SELECT reviewed_by_user_id AS user_id, reviewed_local_date AS local_date, reviewed_at_client AS answered_at,
         review_event_id AS id, reviewed_time_zone AS time_zone, reviewed_time_zone_source AS time_zone_source,
         false AS practice FROM content.effective_review_events WHERE reviewed_local_date IS NOT NULL
  UNION ALL
  SELECT user_id, local_date, answered_at_client, attempt_id, time_zone, 'client', true
  FROM content.effective_practice_answers;

CREATE FUNCTION progress.current_study_day(target_date DATE)
RETURNS TABLE (review_count INTEGER, practice_count INTEGER, first_reviewed_at_client TIMESTAMPTZ,
  last_reviewed_at_client TIMESTAMPTZ, time_zone TEXT, time_zone_source TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT count(*) FILTER (WHERE NOT practice)::int, count(*) FILTER (WHERE practice)::int,
         min(answered_at), max(answered_at),
         (array_agg(a.time_zone ORDER BY answered_at, practice, id))[1],
         (array_agg(a.time_zone_source ORDER BY answered_at, practice, id))[1]
    FROM progress.effective_study_answers a
    WHERE a.user_id = security.current_user_id() AND a.local_date = target_date
    GROUP BY a.local_date;
$$;
REVOKE ALL ON FUNCTION progress.current_study_day(DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION progress.current_study_day(DATE) TO backend_app;

GRANT DELETE ON TABLE progress.user_active_review_days TO backend_app;
CREATE POLICY user_active_review_days_self_delete_empty ON progress.user_active_review_days
  FOR DELETE TO backend_app
  USING (reviewed_by_user_id = security.current_user_id()
    AND NOT EXISTS (SELECT 1 FROM progress.current_study_day(local_date)));
