-- Schemas touched/read explicitly: org, sync, security, pg_catalog.

SET LOCAL lock_timeout = '30s';

CREATE TABLE org.card_addition_onboarding (
  user_id TEXT PRIMARY KEY REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  reset_at TIMESTAMPTZ,
  last_added_at TIMESTAMPTZ
);

CREATE FUNCTION org.initialize_card_addition_onboarding()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO org.card_addition_onboarding (user_id) VALUES (NEW.user_id);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION org.initialize_card_addition_onboarding() FROM PUBLIC;

CREATE TRIGGER user_settings_initialize_card_addition_onboarding
  AFTER INSERT ON org.user_settings
  FOR EACH ROW EXECUTE FUNCTION org.initialize_card_addition_onboarding();

INSERT INTO org.card_addition_onboarding (user_id, completed)
SELECT user_id, TRUE FROM org.user_settings;

ALTER TABLE org.card_addition_onboarding ENABLE ROW LEVEL SECURITY;

CREATE POLICY card_addition_onboarding_self ON org.card_addition_onboarding TO backend_app
  USING (user_id = security.current_user_id());

GRANT SELECT, UPDATE (completed, reset_at, last_added_at) ON org.card_addition_onboarding TO backend_app;

CREATE TABLE sync.workspace_package_import_receipts (
  workspace_id UUID NOT NULL REFERENCES org.workspaces(workspace_id) ON DELETE CASCADE,
  -- Preserve account cleanup without taking a key-share lock on the profile during claim.
  user_id TEXT NOT NULL REFERENCES org.card_addition_onboarding(user_id) ON DELETE CASCADE,
  operation_id_prefix TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  import_result JSONB,
  PRIMARY KEY (workspace_id, user_id, operation_id_prefix)
);

ALTER TABLE sync.workspace_package_import_receipts ENABLE ROW LEVEL SECURITY;

CREATE POLICY workspace_package_import_receipts_select
  ON sync.workspace_package_import_receipts FOR SELECT TO backend_app
  USING (user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id));

CREATE POLICY workspace_package_import_receipts_insert
  ON sync.workspace_package_import_receipts FOR INSERT TO backend_app
  WITH CHECK (user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id));

CREATE POLICY workspace_package_import_receipts_update
  ON sync.workspace_package_import_receipts FOR UPDATE TO backend_app
  USING (user_id = security.current_user_id() AND security.current_workspace_access_allowed(workspace_id));

GRANT SELECT, INSERT, UPDATE (import_result) ON sync.workspace_package_import_receipts TO backend_app;
