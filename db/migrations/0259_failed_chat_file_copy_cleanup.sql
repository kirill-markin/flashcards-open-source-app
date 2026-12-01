-- Schemas touched/read explicitly: ai, pg_catalog.

SET LOCAL lock_timeout = '30s';

ALTER TABLE ai.chat_file_deletions
  ADD COLUMN eligible_at TIMESTAMPTZ;

-- An older cleanup invocation can still be running when failed-copy writers start.
ALTER POLICY chat_file_deletions_backend_select ON ai.chat_file_deletions
  USING (eligible_at IS NULL OR eligible_at <= statement_timestamp());

ALTER POLICY chat_file_deletions_backend_delete ON ai.chat_file_deletions
  USING (eligible_at IS NULL OR eligible_at <= statement_timestamp());

CREATE FUNCTION ai.enqueue_failed_chat_file_copies(copy_keys TEXT[])
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  -- A lost CopyObject response can leave a request running on S3, even after an SDK retry
  -- returns. Give the copy time to finish before the scheduled worker acknowledges the key.
  INSERT INTO ai.chat_file_deletions (s3_key, eligible_at)
  SELECT candidate.s3_key, statement_timestamp() + INTERVAL '15 minutes'
  FROM unnest(copy_keys) AS candidate(s3_key)
  WHERE candidate.s3_key ~ '^chat-files/sessions/[a-f0-9-]{36}/[a-f0-9-]{36}$'
    AND NOT EXISTS (
      SELECT 1 FROM ai.chat_files AS stored WHERE stored.s3_key = candidate.s3_key
    )
  ON CONFLICT (s3_key) DO NOTHING;
$$;

REVOKE ALL ON FUNCTION ai.enqueue_failed_chat_file_copies(TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai.enqueue_failed_chat_file_copies(TEXT[]) TO backend_app;
