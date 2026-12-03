-- Migration status: Current / additive.
-- Schemas touched/read explicitly: ai, content, org, sync, security, pg_catalog.
-- Durable asynchronous card image generation for surfaces without a chat run (MCP, the Agent API):
-- ai.card_image_jobs is one admitted request, ai.card_image_job_items one card side to generate for.
-- The queue stores no image, asset or blob: an item only names the content.generated_media_promotion_jobs
-- row (0089) that its generation enqueued, so "attached" is read from that job, never copied here.
--
-- Paid-call fence. An item's operation identity is (item_id, generation). The worker records the provider
-- start in ai.start_card_image_job_item_provider under its live lease immediately before the one provider
-- request of that generation, and the same call enforces the job's hard caps. A generation whose start is
-- recorded is never requested again: a restarted worker replays the same identity, which can only find
-- the staged bytes or stop as outcome_unknown. generation rises only when the worker has proof the
-- previous one was not generated, or when the owner retries explicitly
-- (apps/backend/src/aiTools/cardImageJobs/retryPolicy.ts).
--
-- Privileges. The runtime role may insert and read its own jobs under row level security; every state
-- change goes through the SECURITY DEFINER functions below. Schema ai hands backend_app full DML on new
-- tables by default (0032), so each table is revoked first and granted narrowly.

CREATE TABLE ai.card_image_jobs (
  job_id                    UUID        PRIMARY KEY,
  workspace_id              UUID        NOT NULL REFERENCES org.workspaces(workspace_id) ON DELETE CASCADE,
  user_id                   TEXT        NOT NULL,
  actor_scope               TEXT        NOT NULL,
  idempotency_key           TEXT        NOT NULL,
  request_hash              TEXT        NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  replica_id                UUID        NOT NULL,
  provider                  TEXT        NOT NULL CHECK (provider IN ('openai')),
  user_supplied_key         BOOLEAN     NOT NULL,
  only_missing_images       BOOLEAN     NOT NULL,
  concurrency               INTEGER     NOT NULL CHECK (concurrency BETWEEN 1 AND 8),
  max_attempts              INTEGER     NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  item_count                INTEGER     NOT NULL CHECK (item_count BETWEEN 1 AND 1000),
  max_images                INTEGER     CHECK (max_images IS NULL OR max_images BETWEEN 1 AND 100000),
  max_cost_usd_micros       BIGINT      CHECK (max_cost_usd_micros IS NULL OR max_cost_usd_micros > 0),
  per_image_cost_usd_micros BIGINT      CHECK (per_image_cost_usd_micros IS NULL OR per_image_cost_usd_micros >= 0),
  provider_calls_started    INTEGER     NOT NULL DEFAULT 0 CHECK (provider_calls_started >= 0),
  cancel_requested_at       TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT card_image_jobs_job_workspace_unique UNIQUE (job_id, workspace_id),
  -- One key names one request for one actor: the same key with another request hash is a conflict.
  CONSTRAINT card_image_jobs_idempotency_unique
    UNIQUE (workspace_id, user_id, actor_scope, idempotency_key),
  CONSTRAINT card_image_jobs_replica_workspace_fk
    FOREIGN KEY (workspace_id, replica_id) REFERENCES sync.workspace_replicas(workspace_id, replica_id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT card_image_jobs_actor_text_safe CHECK (
    user_id = btrim(user_id) AND user_id <> '' AND user_id !~ '[[:cntrl:]]'
    AND actor_scope = btrim(actor_scope) AND char_length(actor_scope) BETWEEN 1 AND 200
    AND actor_scope !~ '[[:cntrl:]]'
    AND idempotency_key = btrim(idempotency_key) AND char_length(idempotency_key) BETWEEN 1 AND 200
    AND idempotency_key !~ '[[:cntrl:]]'
  ),
  -- A money cap without a known per-image price cannot be enforced, so it cannot be stored.
  CONSTRAINT card_image_jobs_cost_cap_priced
    CHECK (max_cost_usd_micros IS NULL OR per_image_cost_usd_micros IS NOT NULL)
);

CREATE INDEX idx_card_image_jobs_owner_created
  ON ai.card_image_jobs(workspace_id, user_id, created_at DESC, job_id);

CREATE TABLE ai.card_image_job_items (
  item_id                     UUID        PRIMARY KEY,
  job_id                      UUID        NOT NULL,
  workspace_id                UUID        NOT NULL,
  ordinal                     INTEGER     NOT NULL CHECK (ordinal BETWEEN 0 AND 999),
  card_id                     UUID        NOT NULL,
  target_side                 TEXT        NOT NULL CHECK (target_side IN ('front', 'back')),
  image_prompt                TEXT        NOT NULL CHECK (btrim(image_prompt) <> '' AND char_length(image_prompt) <= 32000),
  alt_text                    TEXT        NOT NULL,
  state                       TEXT        NOT NULL DEFAULT 'pending' CHECK (
    state IN ('pending', 'leased', 'promotion_pending', 'skipped', 'failed', 'outcome_unknown', 'cancelled')
  ),
  generation                  INTEGER     NOT NULL DEFAULT 1 CHECK (generation >= 1),
  attempt_count               INTEGER     NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  retry_count                 INTEGER     NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_attempt_at             TIMESTAMPTZ DEFAULT statement_timestamp(),
  lease_token                 UUID,
  lease_owner                 TEXT,
  lease_expires_at            TIMESTAMPTZ,
  provider_started_generation INTEGER,
  provider_started_at         TIMESTAMPTZ,
  provider_call_count         INTEGER     NOT NULL DEFAULT 0 CHECK (provider_call_count >= 0),
  paid_image_count            INTEGER     NOT NULL DEFAULT 0 CHECK (paid_image_count >= 0),
  usage_recorded_generation   INTEGER,
  usage_input_tokens          BIGINT      CHECK (usage_input_tokens IS NULL OR usage_input_tokens >= 0),
  usage_output_tokens         BIGINT      CHECK (usage_output_tokens IS NULL OR usage_output_tokens >= 0),
  provider_request_id         TEXT,
  promotion_job_id            UUID,
  media_asset_id              UUID,
  last_error_code             TEXT,
  last_error_message          TEXT,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  finished_at                 TIMESTAMPTZ,
  CONSTRAINT card_image_job_items_job_fk
    FOREIGN KEY (job_id, workspace_id) REFERENCES ai.card_image_jobs(job_id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT card_image_job_items_card_workspace_fk
    FOREIGN KEY (workspace_id, card_id) REFERENCES content.cards(workspace_id, card_id) ON DELETE CASCADE,
  CONSTRAINT card_image_job_items_ordinal_unique UNIQUE (job_id, ordinal),
  CONSTRAINT card_image_job_items_card_side_unique UNIQUE (job_id, card_id, target_side),
  CONSTRAINT card_image_job_items_alt_text_safe CHECK (
    alt_text = btrim(alt_text) AND char_length(alt_text) BETWEEN 1 AND 2000 AND alt_text !~ '[[:cntrl:]]'
  ),
  CONSTRAINT card_image_job_items_provider_start_known CHECK (
    (provider_started_generation IS NULL AND provider_started_at IS NULL)
    OR (provider_started_generation BETWEEN 1 AND generation AND provider_started_at IS NOT NULL)
  ),
  CONSTRAINT card_image_job_items_error_safe CHECK (
    (last_error_code IS NULL AND last_error_message IS NULL)
    OR (
      last_error_code IS NOT NULL AND last_error_message IS NOT NULL
      AND last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'
      AND last_error_message = btrim(last_error_message)
      AND char_length(last_error_message) BETWEEN 1 AND 500
      AND last_error_message !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT card_image_job_items_state_shape CHECK (
    (
      state = 'pending' AND next_attempt_at IS NOT NULL
      AND lease_token IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
      AND promotion_job_id IS NULL AND media_asset_id IS NULL AND finished_at IS NULL
    ) OR (
      state = 'leased'
      AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_owner IS NOT NULL
      AND lease_owner = btrim(lease_owner) AND char_length(lease_owner) BETWEEN 1 AND 200
      AND lease_owner !~ '[[:cntrl:]]'
      AND promotion_job_id IS NULL AND media_asset_id IS NULL AND finished_at IS NULL
    ) OR (
      state = 'promotion_pending' AND next_attempt_at IS NULL
      AND lease_token IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
      AND promotion_job_id IS NOT NULL AND media_asset_id IS NOT NULL
      AND last_error_code IS NULL AND finished_at IS NOT NULL
    ) OR (
      state IN ('skipped', 'failed', 'outcome_unknown') AND next_attempt_at IS NULL
      AND lease_token IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
      AND promotion_job_id IS NULL AND media_asset_id IS NULL
      AND last_error_code IS NOT NULL AND finished_at IS NOT NULL
    ) OR (
      state = 'cancelled' AND next_attempt_at IS NULL
      AND lease_token IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
      AND promotion_job_id IS NULL AND media_asset_id IS NULL AND finished_at IS NOT NULL
    )
  )
);

CREATE INDEX idx_card_image_job_items_due
  ON ai.card_image_job_items(next_attempt_at, created_at, item_id) WHERE state = 'pending';
CREATE INDEX idx_card_image_job_items_leased
  ON ai.card_image_job_items(lease_expires_at, item_id) WHERE state = 'leased';
CREATE INDEX idx_card_image_job_items_workspace_active
  ON ai.card_image_job_items(workspace_id) WHERE state IN ('pending', 'leased');

-- One row per provider, shared by every worker process: the claim serializes on it, so the in-flight
-- bound, the start pacing and the rate-limit backoff hold across workers.
CREATE TABLE ai.card_image_provider_throttles (
  provider                TEXT        PRIMARY KEY CHECK (provider IN ('openai')),
  next_start_at           TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  backoff_until           TIMESTAMPTZ,
  consecutive_rate_limits INTEGER     NOT NULL DEFAULT 0 CHECK (consecutive_rate_limits >= 0),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp()
);

ALTER TABLE ai.card_image_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.card_image_job_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.card_image_provider_throttles ENABLE ROW LEVEL SECURITY;

-- A job is its requester's: another member of the same workspace neither reads nor controls it.
CREATE POLICY card_image_jobs_owner_select_runtime
  ON ai.card_image_jobs FOR SELECT TO backend_app
  USING (user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id));
CREATE POLICY card_image_jobs_owner_insert_runtime
  ON ai.card_image_jobs FOR INSERT TO backend_app
  WITH CHECK (user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id));

CREATE POLICY card_image_job_items_owner_select_runtime
  ON ai.card_image_job_items FOR SELECT TO backend_app
  USING (
    security.current_workspace_access_allowed(workspace_id)
    AND EXISTS (
      SELECT 1 FROM ai.card_image_jobs AS jobs
      WHERE jobs.job_id = card_image_job_items.job_id
        AND jobs.workspace_id = card_image_job_items.workspace_id
        AND jobs.user_id = security.current_user_id()
    )
  );
CREATE POLICY card_image_job_items_owner_insert_runtime
  ON ai.card_image_job_items FOR INSERT TO backend_app
  WITH CHECK (
    security.current_workspace_access_allowed(workspace_id)
    AND EXISTS (
      SELECT 1 FROM ai.card_image_jobs AS jobs
      WHERE jobs.job_id = card_image_job_items.job_id
        AND jobs.workspace_id = card_image_job_items.workspace_id
        AND jobs.user_id = security.current_user_id()
    )
  );

REVOKE ALL ON ai.card_image_jobs FROM PUBLIC, backend_app, auth_app, reporting_readonly;
REVOKE ALL ON ai.card_image_job_items FROM PUBLIC, backend_app, auth_app, reporting_readonly;
REVOKE ALL ON ai.card_image_provider_throttles FROM PUBLIC, backend_app, auth_app, reporting_readonly;
GRANT SELECT ON ai.card_image_jobs TO backend_app;
GRANT INSERT (
  job_id, workspace_id, user_id, actor_scope, idempotency_key, request_hash, replica_id, provider,
  user_supplied_key, only_missing_images, concurrency, max_attempts, item_count, max_images,
  max_cost_usd_micros, per_image_cost_usd_micros
) ON ai.card_image_jobs TO backend_app;
GRANT SELECT ON ai.card_image_job_items TO backend_app;
GRANT INSERT (item_id, job_id, workspace_id, ordinal, card_id, target_side, image_prompt, alt_text)
  ON ai.card_image_job_items TO backend_app;

-- The queue reads whether an item's promotion job was applied or failed instead of storing a copy.
-- The existing workspace-scoped SELECT policy on that table (0089) still decides which rows are visible.
GRANT SELECT (state, last_error_code) ON content.generated_media_promotion_jobs TO backend_app;

-- Leases due items for one provider, at most p_limit and never past the provider's shared in-flight
-- bound, its start pacing or its rate-limit backoff. A job never holds more leases than its own
-- concurrency, and the least loaded job is served first. An expired lease is claimable again whatever
-- its attempt count: the worker decides from the returned row whether anything may still be paid.
CREATE FUNCTION ai.claim_card_image_job_items(
  p_lease_owner TEXT, p_lease_duration_ms INTEGER, p_limit INTEGER,
  p_provider TEXT, p_provider_max_in_flight INTEGER, p_provider_min_start_interval_ms INTEGER)
RETURNS TABLE (
  item_id UUID, job_id UUID, workspace_id UUID, user_id TEXT, replica_id UUID, provider TEXT,
  user_supplied_key BOOLEAN, only_missing_images BOOLEAN, max_attempts INTEGER, cancel_requested BOOLEAN,
  ordinal INTEGER, card_id UUID, target_side TEXT, image_prompt TEXT, alt_text TEXT,
  generation INTEGER, attempt_count INTEGER, provider_started_generation INTEGER,
  lease_token UUID, lease_expires_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  throttle ai.card_image_provider_throttles%ROWTYPE;
  now_at TIMESTAMPTZ;
  in_flight INTEGER;
  allowed INTEGER;
  claimed INTEGER;
BEGIN
  IF p_lease_owner IS NULL OR p_lease_owner IS DISTINCT FROM btrim(p_lease_owner)
    OR char_length(p_lease_owner) NOT BETWEEN 1 AND 200 OR p_lease_owner ~ '[[:cntrl:]]'
  THEN
    RAISE EXCEPTION 'p_lease_owner must be 1 to 200 trimmed characters' USING ERRCODE = '22023';
  END IF;
  IF p_lease_duration_ms IS NULL OR p_lease_duration_ms NOT BETWEEN 1000 AND 900000 THEN
    RAISE EXCEPTION 'p_lease_duration_ms must be between 1000 and 900000' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'p_limit must be between 1 and 64' USING ERRCODE = '22023';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('openai') THEN
    RAISE EXCEPTION 'p_provider is not a known card image provider' USING ERRCODE = '22023';
  END IF;
  IF p_provider_max_in_flight IS NULL OR p_provider_max_in_flight NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'p_provider_max_in_flight must be between 1 and 64' USING ERRCODE = '22023';
  END IF;
  IF p_provider_min_start_interval_ms IS NULL OR p_provider_min_start_interval_ms NOT BETWEEN 0 AND 600000 THEN
    RAISE EXCEPTION 'p_provider_min_start_interval_ms must be between 0 and 600000' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ai.card_image_provider_throttles (provider) VALUES (p_provider) ON CONFLICT DO NOTHING;
  SELECT throttles.* INTO throttle
  FROM ai.card_image_provider_throttles AS throttles
  WHERE throttles.provider = p_provider
  FOR UPDATE;

  -- clock_timestamp: a claimer that waited on the throttle row decides from the time it got it.
  now_at := clock_timestamp();
  IF throttle.backoff_until IS NOT NULL AND throttle.backoff_until > now_at THEN
    RETURN;
  END IF;
  IF throttle.next_start_at > now_at THEN
    RETURN;
  END IF;

  SELECT count(*)::integer INTO in_flight
  FROM ai.card_image_job_items AS items
  JOIN ai.card_image_jobs AS jobs ON jobs.job_id = items.job_id
  WHERE items.state = 'leased' AND items.lease_expires_at > now_at AND jobs.provider = p_provider;
  allowed := LEAST(p_limit, p_provider_max_in_flight - in_flight);
  IF allowed <= 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH job_load AS (
    SELECT items.job_id, count(*)::integer AS leased
    FROM ai.card_image_job_items AS items
    WHERE items.state = 'leased' AND items.lease_expires_at > now_at
    GROUP BY items.job_id
  ), candidates AS (
    SELECT items.item_id,
      COALESCE(job_load.leased, 0) AS job_leased,
      jobs.concurrency AS job_concurrency,
      row_number() OVER (PARTITION BY items.job_id ORDER BY items.ordinal)::integer AS job_position,
      CASE WHEN items.state = 'leased' THEN items.lease_expires_at ELSE items.next_attempt_at END AS due_at,
      items.created_at AS item_created_at
    FROM ai.card_image_job_items AS items
    JOIN ai.card_image_jobs AS jobs ON jobs.job_id = items.job_id
    LEFT JOIN job_load ON job_load.job_id = items.job_id
    WHERE jobs.provider = p_provider
      AND (
        (items.state = 'pending' AND items.next_attempt_at <= now_at)
        OR (items.state = 'leased' AND items.lease_expires_at <= now_at)
      )
  ), claimable AS (
    SELECT items.item_id
    FROM candidates
    JOIN ai.card_image_job_items AS items ON items.item_id = candidates.item_id
    WHERE candidates.job_leased + candidates.job_position <= candidates.job_concurrency
    ORDER BY candidates.job_leased + candidates.job_position, candidates.due_at,
      candidates.item_created_at, candidates.item_id
    LIMIT allowed
    FOR UPDATE OF items SKIP LOCKED
  )
  UPDATE ai.card_image_job_items AS items
  SET state = 'leased',
      attempt_count = items.attempt_count + 1,
      lease_token = gen_random_uuid(),
      lease_owner = p_lease_owner,
      lease_expires_at = now_at + (p_lease_duration_ms * interval '1 millisecond'),
      updated_at = now_at
  FROM claimable, ai.card_image_jobs AS jobs
  WHERE items.item_id = claimable.item_id AND jobs.job_id = items.job_id
  RETURNING items.item_id, items.job_id, items.workspace_id, jobs.user_id, jobs.replica_id, jobs.provider,
    jobs.user_supplied_key, jobs.only_missing_images, jobs.max_attempts,
    jobs.cancel_requested_at IS NOT NULL,
    items.ordinal, items.card_id, items.target_side, items.image_prompt, items.alt_text,
    items.generation, items.attempt_count, items.provider_started_generation,
    items.lease_token, items.lease_expires_at;

  GET DIAGNOSTICS claimed = ROW_COUNT;
  IF claimed > 0 AND p_provider_min_start_interval_ms > 0 THEN
    UPDATE ai.card_image_provider_throttles AS throttles
    SET next_start_at = now_at + (claimed * p_provider_min_start_interval_ms * interval '1 millisecond'),
        updated_at = now_at
    WHERE throttles.provider = p_provider;
  END IF;
END;
$$;

-- Locks the item and reports whether the caller is still its exact, unexpired holder for this generation.
-- The placement transaction calls it first, so the lease cannot be taken over before that write commits.
CREATE FUNCTION ai.assert_card_image_job_item_lease(p_item_id UUID, p_lease_token UUID, p_generation INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  held ai.card_image_job_items%ROWTYPE;
BEGIN
  SELECT items.* INTO held FROM ai.card_image_job_items AS items WHERE items.item_id = p_item_id FOR UPDATE;
  RETURN FOUND
    AND held.state = 'leased'
    AND held.lease_token = p_lease_token
    AND held.generation = p_generation
    AND held.lease_expires_at > clock_timestamp();
END;
$$;

-- The paid-call fence. 'started' is returned at most once per generation and only to the live lease
-- holder of a job that is not cancelled and still inside its hard caps; every other answer means the
-- provider must not be requested.
CREATE FUNCTION ai.start_card_image_job_item_provider(p_item_id UUID, p_lease_token UUID, p_generation INTEGER)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  held ai.card_image_job_items%ROWTYPE;
  job ai.card_image_jobs%ROWTYPE;
  now_at TIMESTAMPTZ;
BEGIN
  SELECT items.* INTO held FROM ai.card_image_job_items AS items WHERE items.item_id = p_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'lease_lost';
  END IF;
  SELECT jobs.* INTO job FROM ai.card_image_jobs AS jobs WHERE jobs.job_id = held.job_id FOR UPDATE;
  now_at := clock_timestamp();
  IF held.state <> 'leased' OR held.lease_token IS DISTINCT FROM p_lease_token
    OR held.generation <> p_generation OR held.lease_expires_at <= now_at
  THEN
    RETURN 'lease_lost';
  END IF;
  IF held.provider_started_generation = held.generation THEN
    RETURN 'already_started';
  END IF;
  IF job.cancel_requested_at IS NOT NULL THEN
    RETURN 'cancel_requested';
  END IF;
  IF job.max_images IS NOT NULL AND job.provider_calls_started >= job.max_images THEN
    RETURN 'cost_cap_reached';
  END IF;
  IF job.max_cost_usd_micros IS NOT NULL
    AND (job.provider_calls_started + 1)::bigint * job.per_image_cost_usd_micros > job.max_cost_usd_micros
  THEN
    RETURN 'cost_cap_reached';
  END IF;

  UPDATE ai.card_image_jobs AS jobs
  SET provider_calls_started = jobs.provider_calls_started + 1, updated_at = now_at
  WHERE jobs.job_id = job.job_id;
  UPDATE ai.card_image_job_items AS items
  SET provider_started_generation = items.generation,
      provider_started_at = now_at,
      provider_call_count = items.provider_call_count + 1,
      updated_at = now_at
  WHERE items.item_id = p_item_id;
  RETURN 'started';
END;
$$;

-- What the provider reported for the generation it answered. Bound to the generation instead of the
-- lease, so a holder whose lease ran out during a slow answer still records what was paid, once.
CREATE FUNCTION ai.record_card_image_job_item_usage(
  p_item_id UUID, p_generation INTEGER, p_provider_request_id TEXT,
  p_input_tokens BIGINT, p_output_tokens BIGINT)
RETURNS BOOLEAN
LANGUAGE SQL
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH recorded AS (
    UPDATE ai.card_image_job_items AS items
    SET paid_image_count = items.paid_image_count + 1,
        usage_recorded_generation = p_generation,
        usage_input_tokens = CASE WHEN p_input_tokens IS NULL THEN items.usage_input_tokens
          ELSE COALESCE(items.usage_input_tokens, 0) + p_input_tokens END,
        usage_output_tokens = CASE WHEN p_output_tokens IS NULL THEN items.usage_output_tokens
          ELSE COALESCE(items.usage_output_tokens, 0) + p_output_tokens END,
        provider_request_id = left(p_provider_request_id, 200),
        updated_at = clock_timestamp()
    WHERE items.item_id = p_item_id
      AND items.generation = p_generation
      AND items.provider_started_generation = p_generation
      AND items.usage_recorded_generation IS DISTINCT FROM p_generation
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM recorded);
$$;

-- Ends one lease. The token alone identifies the claim, so a holder that finished just after its lease
-- ran out, and was not yet taken over, still settles instead of forcing a recovery pass.
--   promotion_pending - the generation is staged and its promotion job enqueued (p_promotion_job_id);
--   retry             - back to pending at p_next_attempt_at; p_next_generation starts a new identity,
--                       which the caller may ask for only when the current one was provably not generated;
--   skipped, failed, outcome_unknown, cancelled - terminal for the worker.
CREATE FUNCTION ai.settle_card_image_job_item(
  p_item_id UUID, p_lease_token UUID, p_outcome TEXT, p_error_code TEXT, p_error_message TEXT,
  p_promotion_job_id UUID, p_media_asset_id UUID, p_next_attempt_at TIMESTAMPTZ, p_next_generation BOOLEAN)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  now_at TIMESTAMPTZ := clock_timestamp();
  settled INTEGER;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN (
    'promotion_pending', 'retry', 'skipped', 'failed', 'outcome_unknown', 'cancelled'
  ) THEN
    RAISE EXCEPTION 'p_outcome is not a card image job item outcome' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'promotion_pending' AND (p_promotion_job_id IS NULL OR p_media_asset_id IS NULL) THEN
    RAISE EXCEPTION 'a promotion_pending item names its promotion job and media asset' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'retry' AND (p_next_attempt_at IS NULL OR p_next_generation IS NULL) THEN
    RAISE EXCEPTION 'a retried item names its next attempt time and identity' USING ERRCODE = '22023';
  END IF;
  IF p_outcome IN ('skipped', 'failed', 'outcome_unknown') AND p_error_code IS NULL THEN
    RAISE EXCEPTION 'a skipped, failed or outcome_unknown item carries its reason' USING ERRCODE = '22023';
  END IF;

  UPDATE ai.card_image_job_items AS items
  SET state = CASE WHEN p_outcome = 'retry' THEN 'pending' ELSE p_outcome END,
      generation = items.generation
        + CASE WHEN p_outcome = 'retry' AND p_next_generation THEN 1 ELSE 0 END,
      next_attempt_at = CASE WHEN p_outcome = 'retry' THEN GREATEST(p_next_attempt_at, now_at) END,
      lease_token = NULL,
      lease_owner = NULL,
      lease_expires_at = NULL,
      promotion_job_id = CASE WHEN p_outcome = 'promotion_pending' THEN p_promotion_job_id END,
      media_asset_id = CASE WHEN p_outcome = 'promotion_pending' THEN p_media_asset_id END,
      last_error_code = CASE WHEN p_outcome = 'promotion_pending' THEN NULL ELSE p_error_code END,
      last_error_message = CASE WHEN p_outcome = 'promotion_pending' THEN NULL ELSE p_error_message END,
      finished_at = CASE WHEN p_outcome = 'retry' THEN NULL ELSE now_at END,
      updated_at = now_at
  WHERE items.item_id = p_item_id AND items.state = 'leased' AND items.lease_token = p_lease_token;
  GET DIAGNOSTICS settled = ROW_COUNT;
  RETURN settled = 1;
END;
$$;

-- A provider rate limit closes the shared gate for every worker. The delay doubles with each
-- consecutive rate limit and is bounded, so one refusal cannot park the provider for long.
CREATE FUNCTION ai.note_card_image_provider_rate_limited(p_provider TEXT, p_delay_ms INTEGER)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  gate TIMESTAMPTZ;
BEGIN
  IF p_provider IS NULL OR p_provider NOT IN ('openai') THEN
    RAISE EXCEPTION 'p_provider is not a known card image provider' USING ERRCODE = '22023';
  END IF;
  IF p_delay_ms IS NULL OR p_delay_ms NOT BETWEEN 1 AND 900000 THEN
    RAISE EXCEPTION 'p_delay_ms must be between 1 and 900000' USING ERRCODE = '22023';
  END IF;
  INSERT INTO ai.card_image_provider_throttles (provider) VALUES (p_provider) ON CONFLICT DO NOTHING;
  UPDATE ai.card_image_provider_throttles AS throttles
  SET backoff_until = GREATEST(
        COALESCE(throttles.backoff_until, '-infinity'::timestamptz),
        clock_timestamp() + LEAST(
          p_delay_ms::double precision * power(2, LEAST(throttles.consecutive_rate_limits, 10)),
          900000
        ) * interval '1 millisecond'
      ),
      consecutive_rate_limits = throttles.consecutive_rate_limits + 1,
      updated_at = clock_timestamp()
  WHERE throttles.provider = p_provider
  RETURNING throttles.backoff_until INTO gate;
  RETURN gate;
END;
$$;

CREATE FUNCTION ai.note_card_image_provider_answered(p_provider TEXT)
RETURNS VOID
LANGUAGE SQL
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  UPDATE ai.card_image_provider_throttles AS throttles
  SET consecutive_rate_limits = 0, updated_at = clock_timestamp()
  WHERE throttles.provider = p_provider AND throttles.consecutive_rate_limits <> 0;
$$;

-- Owner controls. Both run inside the request's own scope and prove the caller owns the job; they are
-- SECURITY DEFINER only because the runtime role holds no UPDATE on either table.

-- Stops what has not been paid for: pending items become cancelled, and the paid-call fence refuses
-- every later start. An item already past that fence finishes, and nothing completed is touched.
CREATE FUNCTION ai.cancel_card_image_job(p_job_id UUID)
RETURNS TABLE (outcome TEXT, cancelled_items INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  job ai.card_image_jobs%ROWTYPE;
  now_at TIMESTAMPTZ;
BEGIN
  SELECT jobs.* INTO job
  FROM ai.card_image_jobs AS jobs
  WHERE jobs.job_id = p_job_id
    AND jobs.user_id = security.current_user_id()
    AND security.current_workspace_access_allowed(jobs.workspace_id)
  FOR UPDATE;
  IF NOT FOUND THEN
    outcome := 'not_found';
    cancelled_items := 0;
    RETURN NEXT;
    RETURN;
  END IF;
  now_at := clock_timestamp();
  UPDATE ai.card_image_jobs AS jobs
  SET cancel_requested_at = COALESCE(jobs.cancel_requested_at, now_at), updated_at = now_at
  WHERE jobs.job_id = p_job_id;
  UPDATE ai.card_image_job_items AS items
  SET state = 'cancelled', next_attempt_at = NULL, finished_at = now_at, updated_at = now_at
  WHERE items.job_id = p_job_id AND items.state = 'pending';
  GET DIAGNOSTICS cancelled_items = ROW_COUNT;
  outcome := CASE WHEN job.cancel_requested_at IS NULL THEN 'cancelled' ELSE 'already_cancelled' END;
  RETURN NEXT;
END;
$$;

-- Requeues only what failed: failed items, items whose promotion job failed, and, only when the owner
-- accepts that the provider may already have generated them, outcome_unknown items. Each gets a new
-- generation, which is a new paid request. Attached, skipped, cancelled and running items are untouched.
CREATE FUNCTION ai.retry_failed_card_image_job_items(p_job_id UUID, p_include_outcome_unknown BOOLEAN)
RETURNS TABLE (outcome TEXT, retried_items INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  job ai.card_image_jobs%ROWTYPE;
  now_at TIMESTAMPTZ;
BEGIN
  IF p_include_outcome_unknown IS NULL THEN
    RAISE EXCEPTION 'p_include_outcome_unknown is required' USING ERRCODE = '22023';
  END IF;
  SELECT jobs.* INTO job
  FROM ai.card_image_jobs AS jobs
  WHERE jobs.job_id = p_job_id
    AND jobs.user_id = security.current_user_id()
    AND security.current_workspace_access_allowed(jobs.workspace_id)
  FOR UPDATE;
  retried_items := 0;
  IF NOT FOUND THEN
    outcome := 'not_found';
    RETURN NEXT;
    RETURN;
  END IF;
  IF job.cancel_requested_at IS NOT NULL THEN
    outcome := 'job_cancelled';
    RETURN NEXT;
    RETURN;
  END IF;
  now_at := clock_timestamp();
  UPDATE ai.card_image_job_items AS items
  SET state = 'pending',
      generation = items.generation + 1,
      attempt_count = 0,
      retry_count = items.retry_count + 1,
      next_attempt_at = now_at,
      promotion_job_id = NULL,
      media_asset_id = NULL,
      last_error_code = NULL,
      last_error_message = NULL,
      finished_at = NULL,
      updated_at = now_at
  WHERE items.job_id = p_job_id
    AND (
      items.state = 'failed'
      OR (p_include_outcome_unknown AND items.state = 'outcome_unknown')
      OR (
        items.state = 'promotion_pending'
        AND EXISTS (
          SELECT 1 FROM content.generated_media_promotion_jobs AS promotions
          WHERE promotions.job_id = items.promotion_job_id AND promotions.state = 'failed'
        )
      )
    );
  GET DIAGNOSTICS retried_items = ROW_COUNT;
  outcome := 'retried';
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION ai.claim_card_image_job_items(TEXT, INTEGER, INTEGER, TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai.assert_card_image_job_item_lease(UUID, UUID, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai.start_card_image_job_item_provider(UUID, UUID, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai.record_card_image_job_item_usage(UUID, INTEGER, TEXT, BIGINT, BIGINT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai.settle_card_image_job_item(UUID, UUID, TEXT, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai.note_card_image_provider_rate_limited(TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai.note_card_image_provider_answered(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai.cancel_card_image_job(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai.retry_failed_card_image_job_items(UUID, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai.claim_card_image_job_items(TEXT, INTEGER, INTEGER, TEXT, INTEGER, INTEGER) TO backend_app;
GRANT EXECUTE ON FUNCTION ai.assert_card_image_job_item_lease(UUID, UUID, INTEGER) TO backend_app;
GRANT EXECUTE ON FUNCTION ai.start_card_image_job_item_provider(UUID, UUID, INTEGER) TO backend_app;
GRANT EXECUTE ON FUNCTION ai.record_card_image_job_item_usage(UUID, INTEGER, TEXT, BIGINT, BIGINT) TO backend_app;
GRANT EXECUTE ON FUNCTION ai.settle_card_image_job_item(UUID, UUID, TEXT, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ, BOOLEAN) TO backend_app;
GRANT EXECUTE ON FUNCTION ai.note_card_image_provider_rate_limited(TEXT, INTEGER) TO backend_app;
GRANT EXECUTE ON FUNCTION ai.note_card_image_provider_answered(TEXT) TO backend_app;
GRANT EXECUTE ON FUNCTION ai.cancel_card_image_job(UUID) TO backend_app;
GRANT EXECUTE ON FUNCTION ai.retry_failed_card_image_job_items(UUID, BOOLEAN) TO backend_app;
