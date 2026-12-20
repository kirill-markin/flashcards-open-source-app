-- Schemas touched/read explicitly: content, progress, security, community, analytics, org, sync, pg_catalog.

SET LOCAL lock_timeout = '5s';

-- Normal answer increments lock this same row with ON CONFLICT. Take the lock
-- before opening the snapshot for current_study_day, including across workspaces.
CREATE FUNCTION progress.refresh_current_study_day(target_date DATE)
RETURNS VOID LANGUAGE plpgsql VOLATILE STRICT SET search_path = pg_catalog AS $$
DECLARE
  owner_id TEXT := security.current_user_id();
BEGIN
  PERFORM 1 FROM progress.user_active_review_days
    WHERE reviewed_by_user_id = owner_id AND local_date = target_date FOR UPDATE;

  INSERT INTO progress.user_active_review_days (
    reviewed_by_user_id, local_date, review_count, practice_count,
    first_reviewed_at_client, last_reviewed_at_client, time_zone, time_zone_source
  )
  SELECT owner_id, target_date, d.review_count, d.practice_count,
    d.first_reviewed_at_client, d.last_reviewed_at_client, d.time_zone, d.time_zone_source
  FROM progress.current_study_day(target_date) AS d
  ON CONFLICT (reviewed_by_user_id, local_date) DO UPDATE SET
    review_count = EXCLUDED.review_count,
    practice_count = EXCLUDED.practice_count,
    first_reviewed_at_client = EXCLUDED.first_reviewed_at_client,
    last_reviewed_at_client = EXCLUDED.last_reviewed_at_client,
    time_zone = EXCLUDED.time_zone,
    time_zone_source = EXCLUDED.time_zone_source,
    updated_at = now();

  IF NOT FOUND THEN
    DELETE FROM progress.user_active_review_days
      WHERE reviewed_by_user_id = owner_id AND local_date = target_date;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION progress.refresh_current_study_day(DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION progress.refresh_current_study_day(DATE) TO backend_app;

CREATE FUNCTION progress.refresh_cancelled_answer_day()
RETURNS TRIGGER LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
DECLARE
  answer_date DATE;
BEGIN
  IF NEW.kind = 'review_rating' THEN
    SELECT reviewed_local_date INTO answer_date FROM content.review_events
      WHERE review_event_id = NEW.review_event_id AND workspace_id = NEW.workspace_id
        AND reviewed_by_user_id = security.current_user_id();
  ELSE
    SELECT local_date INTO answer_date FROM content.practice_answers
      WHERE attempt_id = NEW.attempt_id AND workspace_id = NEW.workspace_id
        AND user_id = security.current_user_id();
  END IF;
  IF answer_date IS NULL THEN
    RAISE EXCEPTION 'No personal answer date for % action % in workspace % for user %',
      NEW.kind, NEW.action_id, NEW.workspace_id, security.current_user_id();
  END IF;
  PERFORM progress.refresh_current_study_day(answer_date);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION progress.refresh_cancelled_answer_day() FROM PUBLIC;
CREATE TRIGGER refresh_cancelled_answer_day AFTER INSERT ON content.study_cancellations
  FOR EACH ROW WHEN (NEW.kind IN ('review_rating', 'practice_rating'))
  EXECUTE FUNCTION progress.refresh_cancelled_answer_day();

-- Reporting has full Review access but only three Practice columns. Expose
-- the Practice projection through the owner without granting any more columns.
GRANT SELECT (review_event_id) ON content.study_cancellations TO reporting_readonly;
CREATE POLICY study_cancellations_reporting_reviews ON content.study_cancellations
  FOR SELECT TO reporting_readonly USING (review_event_id IS NOT NULL);
GRANT SELECT ON content.effective_review_events TO reporting_readonly;

CREATE VIEW analytics.effective_practice_answers AS
  SELECT a.attempt_id, a.user_id, a.time_zone FROM content.practice_answers AS a
  WHERE NOT EXISTS (SELECT 1 FROM content.study_cancellations c WHERE c.attempt_id = a.attempt_id);
REVOKE ALL ON analytics.effective_practice_answers FROM PUBLIC, backend_app;
GRANT SELECT ON analytics.effective_practice_answers TO reporting_readonly;

-- Delivery can follow Undo. Keep the exclusion with the anonymizable event
-- even when erasure removes the original answer and its cancellation.
CREATE TABLE analytics.cancelled_study_events (event_id UUID PRIMARY KEY);
REVOKE ALL ON analytics.cancelled_study_events FROM PUBLIC, backend_app;
GRANT SELECT ON analytics.cancelled_study_events TO reporting_readonly;

CREATE FUNCTION analytics.record_cancelled_study_event()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO analytics.cancelled_study_events (event_id)
  VALUES (analytics.derive_server_event_id(
    CASE NEW.kind WHEN 'review_rating' THEN 'review_answered' ELSE 'practice_answered' END,
    ARRAY[NEW.action_id::text]
  ))
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION analytics.record_cancelled_study_event() FROM PUBLIC;
CREATE TRIGGER record_cancelled_study_event AFTER INSERT ON content.study_cancellations
  FOR EACH ROW WHEN (NEW.kind IN ('review_rating', 'practice_rating'))
  EXECUTE FUNCTION analytics.record_cancelled_study_event();

CREATE OR REPLACE FUNCTION community.refresh_leaderboard_snapshot(
  p_metric_version           TEXT,
  p_window_key               TEXT,
  p_window_lower_bound_hours INTEGER,
  p_as_of_server_hour        TIMESTAMPTZ,
  p_generated_at             TIMESTAMPTZ
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_snapshot_id UUID;
BEGIN
  INSERT INTO community.leaderboard_snapshots AS snapshots (
    snapshot_id,
    metric_version,
    window_key,
    generated_at,
    as_of_server_hour
  )
  VALUES (
    gen_random_uuid(),
    p_metric_version,
    p_window_key,
    p_generated_at,
    p_as_of_server_hour
  )
  ON CONFLICT (metric_version, window_key, as_of_server_hour)
  DO UPDATE SET generated_at = EXCLUDED.generated_at
  RETURNING snapshots.snapshot_id INTO v_snapshot_id;

  DELETE FROM community.leaderboard_snapshot_entries
  WHERE snapshot_id = v_snapshot_id;

  WITH real_countable_facts AS (
    SELECT facts.public_profile_id, facts.reviewed_at_client
    FROM community.public_review_activity_facts AS facts
    INNER JOIN content.effective_review_events AS review_events
      ON review_events.review_event_id = facts.review_event_id
    INNER JOIN sync.workspace_replicas AS workspace_replicas
      ON workspace_replicas.replica_id = review_events.replica_id
    LEFT JOIN org.user_settings AS fact_user_settings
      ON fact_user_settings.user_id = facts.reviewed_by_user_id
    WHERE facts.metric_version = p_metric_version
      AND facts.is_countable = TRUE
      AND facts.reviewed_at_client <= p_as_of_server_hour
      AND workspace_replicas.actor_kind = 'client_installation'
      AND workspace_replicas.platform IN ('web', 'android', 'ios')
      AND (
        fact_user_settings.email IS NULL
        OR (
          LOWER(btrim(fact_user_settings.email)) NOT LIKE '%@example.com'
          AND LOWER(btrim(fact_user_settings.email)) NOT LIKE '%+test%'
        )
      )
  ),
  all_time_participants AS (
    SELECT DISTINCT real_countable_facts.public_profile_id
    FROM real_countable_facts
  )
  INSERT INTO community.leaderboard_snapshot_entries (
    snapshot_id,
    public_profile_id,
    qualified_review_count,
    base_sort_position
  )
  SELECT
    v_snapshot_id,
    eligible.public_profile_id,
    eligible.qualified_review_count,
    (ROW_NUMBER() OVER (
      ORDER BY eligible.qualified_review_count DESC, eligible.public_profile_id ASC
    ))::int AS base_sort_position
  FROM (
    SELECT
      profiles.public_profile_id AS public_profile_id,
      COUNT(window_facts.public_profile_id)::int AS qualified_review_count
    FROM community.public_profiles AS profiles
    INNER JOIN org.user_settings AS user_settings
      ON user_settings.user_id = profiles.user_id
    INNER JOIN all_time_participants
      ON all_time_participants.public_profile_id = profiles.public_profile_id
    LEFT JOIN real_countable_facts AS window_facts
      ON window_facts.public_profile_id = profiles.public_profile_id
      AND (
        p_window_lower_bound_hours IS NULL
        OR window_facts.reviewed_at_client > p_as_of_server_hour - (p_window_lower_bound_hours * interval '1 hour')
      )
    WHERE profiles.leaderboard_participation_enabled = TRUE
      AND (
        user_settings.email IS NULL
        OR (
          LOWER(btrim(user_settings.email)) NOT LIKE '%@example.com'
          AND LOWER(btrim(user_settings.email)) NOT LIKE '%+test%'
        )
      )
    GROUP BY profiles.public_profile_id
  ) AS eligible;

  RETURN v_snapshot_id;
END;
$$;

CREATE OR REPLACE FUNCTION community.read_current_user_latest_leaderboard_review(
  p_metric_version TEXT
)
RETURNS TIMESTAMPTZ
LANGUAGE SQL
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT MAX(facts.reviewed_at_client)
  FROM community.public_review_activity_facts AS facts
  INNER JOIN content.effective_review_events AS review_events
    ON review_events.review_event_id = facts.review_event_id
  INNER JOIN sync.workspace_replicas AS workspace_replicas
    ON workspace_replicas.replica_id = review_events.replica_id
  LEFT JOIN org.user_settings AS fact_user_settings
    ON fact_user_settings.user_id = facts.reviewed_by_user_id
  WHERE facts.reviewed_by_user_id = security.current_user_id()
    AND facts.metric_version = p_metric_version
    AND facts.is_countable = TRUE
    AND workspace_replicas.actor_kind = 'client_installation'
    AND workspace_replicas.platform IN ('web', 'android', 'ios')
    AND (
      fact_user_settings.email IS NULL
      OR (
        LOWER(btrim(fact_user_settings.email)) NOT LIKE '%@example.com'
        AND LOWER(btrim(fact_user_settings.email)) NOT LIKE '%+test%'
      )
    );
$$;

CREATE OR REPLACE FUNCTION content.current_user_has_mobile_review_event()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM content.effective_review_events AS review_events
    INNER JOIN sync.workspace_replicas AS workspace_replicas
      ON workspace_replicas.workspace_id = review_events.workspace_id
      AND workspace_replicas.replica_id = review_events.replica_id
    WHERE review_events.reviewed_by_user_id = security.current_user_id()
      AND workspace_replicas.actor_kind = 'client_installation'
      AND workspace_replicas.platform IN ('ios', 'android')
  );
$$;
