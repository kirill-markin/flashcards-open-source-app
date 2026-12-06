-- Schemas touched/read explicitly: ai, pg_catalog.
-- Callers lock the session and run before asserting the lease. Once asserted, the dispatch row stays locked
-- through the run update, so the recovery sweep skips it.
CREATE FUNCTION ai.assert_chat_run_dispatch_lease(
  p_run_id UUID, p_session_id UUID, p_user_id TEXT, p_workspace_id UUID,
  p_lease_token UUID, p_lease_owner TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  held ai.chat_run_dispatches%ROWTYPE;
BEGIN
  IF p_run_id IS NULL OR p_session_id IS NULL OR p_user_id IS NULL OR p_workspace_id IS NULL
    OR p_lease_token IS NULL OR p_lease_owner IS NULL
  THEN
    RAISE EXCEPTION 'every dispatch lease fence field is required' USING ERRCODE = '22023';
  END IF;

  SELECT dispatches.* INTO held
  FROM ai.chat_run_dispatches AS dispatches
  WHERE dispatches.run_id = p_run_id
  FOR UPDATE;

  -- clock_timestamp: a holder that waited on the lock (or on earlier work in its transaction) past its
  -- expiry has lost the lease, whatever time the transaction started.
  RETURN FOUND
    AND held.state = 'leased'
    AND held.lease_token = p_lease_token
    AND held.lease_owner = p_lease_owner
    AND held.lease_expires_at > clock_timestamp()
    AND held.session_id = p_session_id
    AND held.user_id = p_user_id
    AND held.workspace_id = p_workspace_id
    AND EXISTS (
      SELECT 1 FROM ai.chat_runs AS runs
      WHERE runs.run_id = p_run_id
        AND runs.session_id = p_session_id
        AND runs.request_id = held.chat_request_id
    );
END;
$$;

REVOKE ALL ON FUNCTION ai.assert_chat_run_dispatch_lease(UUID, UUID, TEXT, UUID, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai.assert_chat_run_dispatch_lease(UUID, UUID, TEXT, UUID, UUID, TEXT) TO backend_app;
