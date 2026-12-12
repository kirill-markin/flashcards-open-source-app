-- Schemas touched/read explicitly: support, org, security.

-- Reservations stay with the approving account when feedback history transfers.
CREATE TABLE support.feedback_prompt_claims (
  user_id TEXT PRIMARY KEY REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  feedback_prompt_event_id UUID NOT NULL UNIQUE,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp()
);

ALTER TABLE support.feedback_prompt_claims ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, DELETE ON TABLE support.feedback_prompt_claims TO backend_app;

CREATE POLICY feedback_prompt_claims_self ON support.feedback_prompt_claims
  FOR ALL TO backend_app
  USING (user_id = security.current_user_id())
  WITH CHECK (user_id = security.current_user_id());
