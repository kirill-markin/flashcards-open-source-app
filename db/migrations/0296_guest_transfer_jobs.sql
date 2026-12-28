-- Schemas touched/read explicitly: auth, org.

CREATE TABLE auth.guest_transfer_jobs (
  job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  guest_user_id TEXT NOT NULL UNIQUE REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  guest_session_id UUID NOT NULL REFERENCES auth.guest_sessions(session_id) ON DELETE CASCADE,
  guest_secret_hash TEXT NOT NULL CHECK (guest_secret_hash ~ '^[0-9a-f]{64}$'),
  guest_workspace_id UUID NOT NULL,
  target_subject TEXT NOT NULL,
  target_user_id TEXT NOT NULL REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  admission TEXT NOT NULL CHECK (admission IN ('native', 'browser')),
  existing_workspace_id UUID,
  new_workspace_name TEXT CHECK (octet_length(new_workspace_name) BETWEEN 1 AND 1024),
  supports_dropped_entities BOOLEAN NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt > 0),
  claimed BOOLEAN NOT NULL DEFAULT false,
  dispatch_after TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '1 hour',
  failure JSONB,
  CHECK (target_user_id <> guest_user_id),
  CHECK (existing_workspace_id IS NULL OR new_workspace_name IS NULL)
);

CREATE INDEX ON auth.guest_transfer_jobs(guest_session_id);
CREATE INDEX ON auth.guest_transfer_jobs(target_user_id);
CREATE INDEX ON auth.guest_transfer_jobs(expires_at);

REVOKE ALL ON auth.guest_transfer_jobs FROM PUBLIC, auth_app, reporting_readonly;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.guest_transfer_jobs TO backend_app;
