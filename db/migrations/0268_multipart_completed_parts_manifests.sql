-- Schemas touched/read explicitly: auth, content, pg_catalog, security.

SET LOCAL lock_timeout = '30s';

CREATE TABLE content.media_multipart_completed_parts_manifests (
  attempt_token UUID PRIMARY KEY
    REFERENCES content.media_blob_writer_attempts (attempt_token) ON DELETE CASCADE,
  media_upload_session_id UUID NOT NULL
    REFERENCES content.media_upload_sessions (media_upload_session_id) ON DELETE CASCADE,
  manifest TEXT NOT NULL
);

CREATE INDEX media_multipart_completed_parts_manifests_session
  ON content.media_multipart_completed_parts_manifests (media_upload_session_id);

CREATE FUNCTION content.media_multipart_completed_parts_manifest_valid_internal(
  p_part_count INTEGER,
  p_manifest TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  parsed JSONB;
  part JSONB;
  part_index INTEGER;
BEGIN
  IF p_part_count IS NULL
    OR p_part_count < 1
    OR p_part_count > 10000
    OR p_manifest IS NULL
    OR octet_length(p_manifest) NOT BETWEEN 2 AND 4000000
    OR p_manifest !~ '^[ -~]+$'
  THEN
    RETURN false;
  END IF;
  BEGIN
    parsed := p_manifest::JSONB;
  EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
    RETURN false;
  END;
  IF jsonb_typeof(parsed) IS DISTINCT FROM 'array'
    OR jsonb_array_length(parsed) <> p_part_count
  THEN
    RETURN false;
  END IF;
  FOR part_index IN 0 .. p_part_count - 1 LOOP
    part := parsed -> part_index;
    IF jsonb_typeof(part) IS DISTINCT FROM 'array'
      OR jsonb_array_length(part) <> 3
      OR jsonb_typeof(part -> 0) IS DISTINCT FROM 'number'
      OR (part ->> 0) IS DISTINCT FROM (part_index + 1)::TEXT
      OR jsonb_typeof(part -> 1) IS DISTINCT FROM 'string'
      OR char_length(part ->> 1) NOT BETWEEN 1 AND 256
      OR jsonb_typeof(part -> 2) IS DISTINCT FROM 'string'
      OR (part ->> 2) !~ '^[0-9a-f]{64}$'
    THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

CREATE FUNCTION content.reject_media_multipart_completed_parts_manifest_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'Multipart completed-parts manifests are immutable.'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER media_multipart_completed_parts_manifests_immutable
  BEFORE UPDATE ON content.media_multipart_completed_parts_manifests
  FOR EACH ROW
  EXECUTE FUNCTION content.reject_media_multipart_completed_parts_manifest_update();

CREATE FUNCTION content.record_media_multipart_completed_parts_manifest(
  p_attempt_token UUID,
  p_reservation_token UUID,
  p_manifest TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  attempt content.media_blob_writer_attempts%ROWTYPE;
  existing_manifest TEXT;
BEGIN
  SELECT attempts.*
  INTO attempt
  FROM content.media_blob_writer_attempts AS attempts
  WHERE attempts.attempt_token = p_attempt_token
    AND attempts.reservation_token = p_reservation_token
    AND attempts.writer_kind = 'multipart_completion'
    AND attempts.state = 'leased'
    AND attempts.workspace_id = security.current_workspace_id()
    AND auth.canonical_account_id(attempts.user_id) = security.current_user_id()
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A completed-parts manifest requires the owned multipart writer attempt.'
      USING ERRCODE = '42501';
  END IF;

  SELECT manifests.manifest
  INTO existing_manifest
  FROM content.media_multipart_completed_parts_manifests AS manifests
  WHERE manifests.attempt_token = p_attempt_token;
  IF FOUND THEN
    IF existing_manifest IS DISTINCT FROM p_manifest THEN
      RAISE EXCEPTION 'A replay cannot change the multipart completed-parts manifest.'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN;
  END IF;

  IF content.media_multipart_completed_parts_manifest_valid_internal(
       attempt.part_count,
       p_manifest
     ) IS DISTINCT FROM true
     OR encode(sha256(convert_to(p_manifest, 'UTF8')), 'hex')
       IS DISTINCT FROM attempt.completed_parts_fingerprint
  THEN
    RAISE EXCEPTION 'Multipart completed-parts manifest does not match the writer attempt.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  INSERT INTO content.media_multipart_completed_parts_manifests (
    attempt_token,
    media_upload_session_id,
    manifest
  ) VALUES (
    p_attempt_token,
    attempt.media_upload_session_id,
    p_manifest
  );
END;
$$;

CREATE FUNCTION content.read_media_multipart_completed_parts_manifest(
  p_attempt_token UUID,
  p_lease_token UUID
)
RETURNS TABLE (manifest TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT manifests.manifest
  FROM content.media_multipart_completed_parts_manifests AS manifests
  JOIN content.media_blob_writer_attempts AS attempts USING (attempt_token)
  WHERE manifests.attempt_token = p_attempt_token
    AND attempts.reconciliation_state = 'leased'
    AND attempts.reconciliation_lease_token = p_lease_token
    AND attempts.reconciliation_lease_expires_at > pg_catalog.clock_timestamp();
$$;

CREATE FUNCTION content.discard_terminal_media_multipart_completed_parts_manifest()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  DELETE FROM content.media_multipart_completed_parts_manifests AS manifests
  WHERE manifests.attempt_token = NEW.attempt_token;
  RETURN NEW;
END;
$$;

CREATE TRIGGER media_multipart_completed_parts_manifest_terminal
  AFTER UPDATE OF state, reconciliation_state ON content.media_blob_writer_attempts
  FOR EACH ROW
  WHEN (
    OLD.writer_kind = 'multipart_completion'
    AND (OLD.state = 'leased' OR OLD.reconciliation_state IN ('pending', 'leased'))
    AND NEW.state <> 'leased'
    AND NEW.reconciliation_state IS DISTINCT FROM 'pending'
    AND NEW.reconciliation_state IS DISTINCT FROM 'leased'
  )
  EXECUTE FUNCTION content.discard_terminal_media_multipart_completed_parts_manifest();

CREATE INDEX media_blob_writer_attempts_foreground_multipart_expiry
  ON content.media_blob_writer_attempts (lease_expires_at, attempt_token)
  WHERE writer_kind = 'multipart_completion'
    AND state = 'leased'
    AND reconciliation_state IS NULL;

CREATE TABLE content.media_multipart_foreground_reclaim_cursor (
  singleton BOOLEAN PRIMARY KEY CHECK (singleton),
  scan_started_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  attempt_token UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'
);

INSERT INTO content.media_multipart_foreground_reclaim_cursor (singleton) VALUES (true);

CREATE FUNCTION content.claim_expired_foreground_multipart_completion_reconciliation(
  p_lease_owner TEXT,
  p_lease_duration_ms INTEGER
)
RETURNS SETOF content.media_blob_writer_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  scan_limit CONSTANT INTEGER := 8;
  start_of_scan CONSTANT TIMESTAMPTZ := '-infinity';
  first_token CONSTANT UUID := '00000000-0000-0000-0000-000000000000';
  scan_cursor content.media_multipart_foreground_reclaim_cursor%ROWTYPE;
  candidate RECORD;
  candidates_scanned INTEGER := 0;
  canonical_owner TEXT;
  attempt content.media_blob_writer_attempts%ROWTYPE;
  claimed_at TIMESTAMPTZ;
  caller_lock_timeout TEXT;
  candidate_lock_timeout TEXT;
BEGIN
  IF p_lease_owner IS NULL
    OR p_lease_owner <> pg_catalog.btrim(p_lease_owner)
    OR p_lease_owner = ''
    OR pg_catalog.char_length(p_lease_owner) > 200
    OR p_lease_owner ~ '[[:cntrl:]]'
  THEN
    RAISE EXCEPTION 'p_lease_owner must be 1 to 200 trimmed characters'
      USING ERRCODE = '22023';
  END IF;
  IF p_lease_duration_ms IS NULL OR p_lease_duration_ms NOT BETWEEN 1 AND 3600000 THEN
    RAISE EXCEPTION 'p_lease_duration_ms must be between 1 and 3600000'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO scan_cursor
  FROM content.media_multipart_foreground_reclaim_cursor
  WHERE singleton
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  caller_lock_timeout := pg_catalog.current_setting('lock_timeout');
  SELECT LEAST(10, NULLIF(setting::INTEGER, 0))::TEXT
  INTO candidate_lock_timeout
  FROM pg_catalog.pg_settings
  WHERE name = 'lock_timeout';

  -- Finish each sweep before considering newer expirations so skipped writers get another turn.
  <<candidate_ranges>>
  FOR range_number IN 1 .. 2 LOOP
    scan_cursor.scan_started_at := COALESCE(scan_cursor.scan_started_at, pg_catalog.clock_timestamp());
    FOR candidate IN
      SELECT
        attempts.attempt_token,
        attempts.user_id,
        attempts.workspace_id,
        attempts.media_asset_id,
        attempts.lease_expires_at
      FROM content.media_blob_writer_attempts AS attempts
      WHERE attempts.writer_kind = 'multipart_completion'
        AND attempts.state = 'leased'
        AND attempts.reconciliation_state IS NULL
        AND attempts.lease_expires_at <= scan_cursor.scan_started_at
        AND (attempts.lease_expires_at, attempts.attempt_token)
          > (scan_cursor.lease_expires_at, scan_cursor.attempt_token)
      ORDER BY attempts.lease_expires_at, attempts.attempt_token
      LIMIT scan_limit
    LOOP
      candidates_scanned := candidates_scanned + 1;
      scan_cursor.lease_expires_at := candidate.lease_expires_at;
      scan_cursor.attempt_token := candidate.attempt_token;
      CONTINUE WHEN NOT EXISTS (
        SELECT 1
        FROM content.media_multipart_completed_parts_manifests AS manifests
        WHERE manifests.attempt_token = candidate.attempt_token
      );

      -- Roll back the candidate's locks on contention or a lost race, keeping the scan cursor.
      BEGIN
        canonical_owner := auth.canonical_account_id(candidate.user_id);
        IF NOT pg_catalog.pg_try_advisory_xact_lock(
          pg_catalog.hashtextextended(canonical_owner || ':' || candidate.workspace_id::TEXT, 0::BIGINT)
        ) THEN
          RAISE SQLSTATE 'P0M01';
        END IF;
        PERFORM pg_catalog.set_config('lock_timeout', candidate_lock_timeout, true);
        PERFORM auth.assert_account_write_scope(canonical_owner);
        IF auth.canonical_account_id(candidate.user_id) IS DISTINCT FROM canonical_owner THEN
          RAISE EXCEPTION 'Multipart reconciliation account scope changed; reload and retry'
            USING ERRCODE = 'P0A01';
        END IF;
        IF NOT pg_catalog.pg_try_advisory_xact_lock(
          pg_catalog.hashtextextended(
            'multipart-asset:' || candidate.workspace_id::TEXT || ':' || candidate.media_asset_id::TEXT,
            4::BIGINT
          )
        ) THEN
          RAISE SQLSTATE 'P0M01';
        END IF;

        SELECT attempts.*
        INTO attempt
        FROM content.media_blob_writer_attempts AS attempts
        JOIN content.media_multipart_completed_parts_manifests AS manifests USING (attempt_token)
        WHERE attempts.attempt_token = candidate.attempt_token
          AND attempts.user_id = candidate.user_id
          AND attempts.workspace_id = candidate.workspace_id
          AND attempts.media_asset_id = candidate.media_asset_id
          AND attempts.writer_kind = 'multipart_completion'
          AND attempts.state = 'leased'
          AND attempts.reconciliation_state IS NULL
          AND attempts.lease_expires_at <= scan_cursor.scan_started_at;
        IF NOT FOUND THEN
          RAISE SQLSTATE 'P0M01';
        END IF;

        IF content.handoff_media_upload_session_completion_attempt_after_access_revocation(
          attempt.attempt_token,
          attempt.reservation_token,
          ROW(
            attempt.user_id,
            attempt.workspace_id,
            attempt.media_upload_session_id,
            attempt.media_asset_id,
            attempt.replica_id,
            attempt.last_operation_id,
            attempt.sha256,
            attempt.staging_storage_key,
            attempt.blob_storage_key,
            attempt.s3_upload_id,
            attempt.mime_type,
            attempt.size_bytes,
            attempt.part_size_bytes,
            attempt.part_count,
            attempt.source_url,
            attempt.asset_created_at,
            attempt.client_updated_at,
            attempt.session_expires_at,
            attempt.normalization_version,
            attempt.completed_parts_fingerprint
          )::content.multipart_media_blob_writer_attempt_payload
        ) IS DISTINCT FROM 'handed_off' THEN
          RAISE SQLSTATE 'P0M01';
        END IF;

        claimed_at := pg_catalog.clock_timestamp();
        RETURN QUERY
        UPDATE content.media_blob_writer_attempts AS attempts
        SET
          reconciliation_state = 'leased',
          reconciliation_lease_token = pg_catalog.gen_random_uuid(),
          reconciliation_lease_owner = p_lease_owner,
          reconciliation_lease_expires_at =
            claimed_at + (p_lease_duration_ms * interval '1 millisecond'),
          reconciliation_updated_at = claimed_at
        WHERE attempts.attempt_token = attempt.attempt_token
          AND attempts.reconciliation_state = 'pending'
        RETURNING attempts.*;
        PERFORM pg_catalog.set_config('lock_timeout', caller_lock_timeout, true);
        EXIT candidate_ranges;
      EXCEPTION WHEN SQLSTATE 'P0M01' OR lock_not_available THEN
        NULL;
      END;
    END LOOP;

    EXIT WHEN candidates_scanned = scan_limit;
    IF scan_cursor.lease_expires_at = start_of_scan THEN
      scan_cursor.scan_started_at := NULL;
      EXIT;
    END IF;
    scan_cursor.scan_started_at := NULL;
    scan_cursor.lease_expires_at := start_of_scan;
    scan_cursor.attempt_token := first_token;
    -- An empty tail can wrap immediately. A partial slice has already made its attempts.
    EXIT WHEN candidates_scanned > 0;
  END LOOP candidate_ranges;

  UPDATE content.media_multipart_foreground_reclaim_cursor AS cursor_state
  SET
    scan_started_at = scan_cursor.scan_started_at,
    lease_expires_at = scan_cursor.lease_expires_at,
    attempt_token = scan_cursor.attempt_token
  WHERE cursor_state.singleton
    AND (
      cursor_state.scan_started_at,
      cursor_state.lease_expires_at,
      cursor_state.attempt_token
    ) IS DISTINCT FROM (
      scan_cursor.scan_started_at,
      scan_cursor.lease_expires_at,
      scan_cursor.attempt_token
    );
END;
$$;

REVOKE ALL ON TABLE content.media_multipart_foreground_reclaim_cursor
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;
REVOKE ALL ON FUNCTION
  content.claim_expired_foreground_multipart_completion_reconciliation(TEXT, INTEGER)
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;
GRANT EXECUTE ON FUNCTION
  content.claim_expired_foreground_multipart_completion_reconciliation(TEXT, INTEGER)
  TO backend_app;

REVOKE ALL ON TABLE content.media_multipart_completed_parts_manifests
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;
REVOKE ALL ON FUNCTION
  content.media_multipart_completed_parts_manifest_valid_internal(INTEGER, TEXT)
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;
REVOKE ALL ON FUNCTION
  content.reject_media_multipart_completed_parts_manifest_update()
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;
REVOKE ALL ON FUNCTION
  content.record_media_multipart_completed_parts_manifest(UUID, UUID, TEXT)
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;
REVOKE ALL ON FUNCTION
  content.read_media_multipart_completed_parts_manifest(UUID, UUID)
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;
REVOKE ALL ON FUNCTION
  content.discard_terminal_media_multipart_completed_parts_manifest()
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;

GRANT EXECUTE ON FUNCTION
  content.record_media_multipart_completed_parts_manifest(UUID, UUID, TEXT)
  TO backend_app;
GRANT EXECUTE ON FUNCTION
  content.read_media_multipart_completed_parts_manifest(UUID, UUID)
  TO backend_app;
