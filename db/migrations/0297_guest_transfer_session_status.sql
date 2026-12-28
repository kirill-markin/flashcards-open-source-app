-- Schemas touched/read explicitly: auth, org, pg_catalog.

-- Try the same subject and ordered account locks as principal_session_status.
-- A worker holds them through the merge. Only the read-only browser probe may
-- use a valid snapshot under contention; completion must wait for a later poll.
CREATE FUNCTION auth.guest_transfer_session_status(target_subject TEXT, original_auth_time BIGINT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE original_account_id TEXT; account_id TEXT; item TEXT; locked BOOLEAN; target_hash TEXT;
BEGIN
  locked := pg_try_advisory_xact_lock(hashtextextended('auth.cognito_identity:' || target_subject, 2::BIGINT));
  IF locked THEN
    SELECT identities.user_id INTO original_account_id FROM auth.user_identities AS identities
    WHERE identities.provider_type = 'cognito' AND identities.provider_subject = target_subject;
    IF original_account_id IS NULL AND EXISTS (SELECT 1 FROM org.user_settings WHERE user_id = target_subject) THEN
      original_account_id := target_subject;
    END IF;
    IF original_account_id IS NOT NULL THEN
      account_id := auth.canonical_account_id(original_account_id);
      FOR item IN SELECT DISTINCT unnest(ARRAY[original_account_id, account_id]) ORDER BY 1 LOOP
        locked := pg_try_advisory_xact_lock(hashtextextended('auth.account:' || item, 2::BIGINT));
        EXIT WHEN NOT locked;
      END LOOP;
    END IF;
  END IF;
  IF locked THEN RETURN auth.principal_session_status(target_subject, original_auth_time); END IF;

  target_hash := encode(sha256(convert_to(target_subject, 'UTF8')), 'hex');
  RETURN CASE
    WHEN EXISTS (SELECT 1 FROM auth.deleted_subjects WHERE subject_sha256 = target_hash) THEN 'deleted'
    WHEN EXISTS (SELECT 1 FROM auth.apple_session_revocation_jobs
                 WHERE subject_sha256 = target_hash AND completed_at IS NULL) THEN 'pending'
    WHEN EXISTS (SELECT 1 FROM auth.principal_session_fences WHERE subject_sha256 = target_hash
                 AND (original_auth_time IS NULL OR original_auth_time < minimum_auth_time)) THEN 'revoked'
    ELSE 'busy'
  END;
END;
$$;
REVOKE ALL ON FUNCTION auth.guest_transfer_session_status(TEXT, BIGINT) FROM PUBLIC, auth_app, reporting_readonly;
GRANT EXECUTE ON FUNCTION auth.guest_transfer_session_status(TEXT, BIGINT) TO backend_app;
