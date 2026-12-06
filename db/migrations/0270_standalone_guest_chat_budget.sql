-- Schemas touched/read explicitly: ai, auth, org, security, pg_catalog, pg_temp.

SET LOCAL lock_timeout = '30s';

CREATE TABLE ai.standalone_guest_chat_daily_usage (
  usage_day DATE PRIMARY KEY,
  used_messages INTEGER NOT NULL CHECK (used_messages >= 0)
);

CREATE TABLE ai.standalone_guest_chat_monthly_usage (
  user_id TEXT NOT NULL REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  usage_month DATE NOT NULL,
  used_messages INTEGER NOT NULL CHECK (used_messages > 0),
  PRIMARY KEY (user_id, usage_month)
);

ALTER TABLE ai.standalone_guest_chat_daily_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.standalone_guest_chat_monthly_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ai.standalone_guest_chat_daily_usage, ai.standalone_guest_chat_monthly_usage
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;

CREATE FUNCTION ai.standalone_guest_chat_budget_owner(authenticated_session_id UUID) RETURNS TEXT
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE owner_id TEXT := security.current_user_id();
  guest auth.guest_sessions%ROWTYPE;
BEGIN
  IF owner_id IS NULL THEN
    RAISE EXCEPTION 'Standalone guest chat budget requires an authenticated user scope' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO guest FROM auth.guest_sessions WHERE session_id = authenticated_session_id;
  IF FOUND AND (guest.user_id <> owner_id OR NOT (
    (guest.purpose = 'browser_product' AND guest.platform IS NOT DISTINCT FROM 'web')
    OR (guest.purpose = 'legacy' AND guest.platform IS DISTINCT FROM 'web')
  )) THEN
    RAISE EXCEPTION 'Standalone guest chat budget requires a product credential for the scoped guest'
      USING ERRCODE = '42501';
  END IF;
  IF guest.session_id IS NULL OR guest.revoked_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM auth.user_identities AS identity
    WHERE identity.provider_type = 'cognito'
      AND (identity.user_id = owner_id OR identity.original_client_user_id = owner_id)
  ) THEN
    RAISE EXCEPTION 'Standalone guest credential is no longer active and unbound; retry with fresh authorization'
      USING ERRCODE = 'P0A01';
  END IF;
  PERFORM auth.assert_account_live(owner_id);
  RETURN owner_id;
END;
$$;
REVOKE ALL ON FUNCTION ai.standalone_guest_chat_budget_owner(UUID)
  FROM PUBLIC, backend_app, auth_app, reporting_readonly;

CREATE FUNCTION ai.read_standalone_guest_chat_budget(authenticated_session_id UUID)
RETURNS TABLE(monthly_used_messages INTEGER, daily_used_messages INTEGER, month_starts_at TIMESTAMPTZ,
  month_ends_at TIMESTAMPTZ, day_ends_at TIMESTAMPTZ)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE today DATE := (statement_timestamp() AT TIME ZONE 'UTC')::DATE;
  month_start DATE := date_trunc('month', today::TIMESTAMP)::DATE;
  owner_id TEXT := ai.standalone_guest_chat_budget_owner(authenticated_session_id);
BEGIN
  RETURN QUERY SELECT
    COALESCE((SELECT monthly.used_messages FROM ai.standalone_guest_chat_monthly_usage AS monthly
      WHERE monthly.user_id = owner_id AND monthly.usage_month = month_start), 0),
    COALESCE((SELECT daily.used_messages FROM ai.standalone_guest_chat_daily_usage AS daily
      WHERE daily.usage_day = today), 0),
    month_start::TIMESTAMP AT TIME ZONE 'UTC',
    (month_start + INTERVAL '1 month') AT TIME ZONE 'UTC',
    (today + 1)::TIMESTAMP AT TIME ZONE 'UTC';
END;
$$;
REVOKE ALL ON FUNCTION ai.read_standalone_guest_chat_budget(UUID) FROM PUBLIC, auth_app, reporting_readonly;
GRANT EXECUTE ON FUNCTION ai.read_standalone_guest_chat_budget(UUID) TO backend_app;

CREATE FUNCTION ai.reserve_standalone_guest_chat_message(
  authenticated_session_id UUID, guest_monthly_messages INTEGER, shared_daily_messages INTEGER
) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE today DATE;
  month_start DATE;
  daily_used INTEGER;
  owner_id TEXT := security.current_user_id();
BEGIN
  IF guest_monthly_messages IS NULL OR guest_monthly_messages < 1
    OR shared_daily_messages IS NULL OR shared_daily_messages < 1 THEN
    RAISE EXCEPTION 'Standalone guest chat budget limits must be positive integers' USING ERRCODE = '22023';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Standalone guest chat admission requires READ COMMITTED' USING ERRCODE = '22023';
  END IF;
  IF security.current_workspace_access_allowed(security.current_workspace_id()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Standalone guest chat admission requires an authorized workspace scope'
      USING ERRCODE = '42501';
  END IF;

  -- Binding takes the account lifecycle lock. Revocation can lock the guest session on its own.
  IF NOT pg_try_advisory_xact_lock_shared(hashtextextended('auth.account:' || owner_id, 2::BIGINT)) THEN
    RAISE EXCEPTION 'Guest identity lifecycle is changing; retry with fresh authorization' USING ERRCODE = 'P0A01';
  END IF;
  -- The monthly insert's profile foreign key must not wait while holding the shared daily lock.
  PERFORM 1 FROM org.user_settings WHERE user_id = owner_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Guest profile changed; retry with fresh authorization' USING ERRCODE = 'P0A01';
  END IF;
  PERFORM 1 FROM auth.guest_sessions WHERE session_id = authenticated_session_id AND user_id = owner_id FOR SHARE;
  PERFORM ai.standalone_guest_chat_budget_owner(authenticated_session_id);

  -- Retry a UTC rollover once, releasing the stale attempt's locks and writes.
  FOR attempt IN 1..2 LOOP
    BEGIN
      today := (clock_timestamp() AT TIME ZONE 'UTC')::DATE;
      month_start := date_trunc('month', today::TIMESTAMP)::DATE;

      INSERT INTO ai.standalone_guest_chat_daily_usage (usage_day, used_messages)
        VALUES (today, 0) ON CONFLICT (usage_day) DO NOTHING;
      SELECT used_messages INTO STRICT daily_used FROM ai.standalone_guest_chat_daily_usage
        WHERE usage_day = today FOR UPDATE;
      IF today <> (clock_timestamp() AT TIME ZONE 'UTC')::DATE THEN
        RAISE SQLSTATE 'P0A02';
      END IF;
      IF daily_used >= shared_daily_messages THEN
        IF EXISTS (
          SELECT 1 FROM ai.standalone_guest_chat_monthly_usage
          WHERE user_id = owner_id AND usage_month = month_start AND used_messages >= guest_monthly_messages
        ) THEN
          RETURN 'guest_monthly_limit';
        END IF;
        RETURN 'shared_daily_limit';
      END IF;

      INSERT INTO ai.standalone_guest_chat_monthly_usage AS monthly (user_id, usage_month, used_messages)
        VALUES (owner_id, month_start, 1)
        ON CONFLICT (user_id, usage_month) DO UPDATE SET used_messages = monthly.used_messages + 1
        WHERE monthly.used_messages < guest_monthly_messages;
      IF today <> (clock_timestamp() AT TIME ZONE 'UTC')::DATE THEN
        RAISE SQLSTATE 'P0A02';
      END IF;
      IF NOT FOUND THEN
        RETURN 'guest_monthly_limit';
      END IF;

      UPDATE ai.standalone_guest_chat_daily_usage SET used_messages = used_messages + 1 WHERE usage_day = today;
      RETURN 'reserved';
    EXCEPTION WHEN SQLSTATE 'P0A02' THEN
      CONTINUE;
    END;
  END LOOP;
  RAISE EXCEPTION 'UTC day changed twice during standalone guest chat admission; retry the transaction'
    USING ERRCODE = '40001';
END;
$$;
REVOKE ALL ON FUNCTION ai.reserve_standalone_guest_chat_message(UUID, INTEGER, INTEGER)
  FROM PUBLIC, auth_app, reporting_readonly;
GRANT EXECUTE ON FUNCTION ai.reserve_standalone_guest_chat_message(UUID, INTEGER, INTEGER) TO backend_app;
