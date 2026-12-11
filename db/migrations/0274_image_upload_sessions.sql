-- Schemas touched/read explicitly: content, org, security.

CREATE TABLE content.image_upload_sessions (
  session_id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES org.workspaces (workspace_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES org.user_settings (user_id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL CHECK (btrim(connection_id) <> ''),
  media_asset_id UUID NOT NULL UNIQUE,
  operation_id UUID NOT NULL UNIQUE,
  replica_id UUID NOT NULL,
  expected_mime_type TEXT NOT NULL CHECK (expected_mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  expected_size_bytes INTEGER NOT NULL CHECK (expected_size_bytes > 0),
  expected_sha256 TEXT NOT NULL CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > created_at),
  completed_at TIMESTAMPTZ,
  aborted_at TIMESTAMPTZ,
  stored_mime_type TEXT,
  stored_size_bytes INTEGER,
  CHECK (
    (completed_at IS NULL AND stored_mime_type IS NULL AND stored_size_bytes IS NULL)
    OR (
      completed_at IS NOT NULL AND aborted_at IS NULL
      AND stored_mime_type IS NOT NULL AND stored_size_bytes IS NOT NULL AND stored_size_bytes > 0
    )
  )
);

CREATE INDEX image_upload_sessions_workspace ON content.image_upload_sessions (workspace_id);
CREATE INDEX image_upload_sessions_user ON content.image_upload_sessions (user_id);

ALTER TABLE content.image_upload_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY image_upload_sessions_scoped_runtime ON content.image_upload_sessions TO backend_app
  USING (
    user_id = security.current_user_id()
    AND security.current_workspace_access_allowed(workspace_id)
  );

REVOKE ALL ON content.image_upload_sessions FROM PUBLIC, backend_app, auth_app, reporting_readonly;
GRANT SELECT, INSERT ON content.image_upload_sessions TO backend_app;
GRANT UPDATE (completed_at, aborted_at, stored_mime_type, stored_size_bytes)
  ON content.image_upload_sessions TO backend_app;
