-- Schemas touched/read explicitly: org, security.

CREATE TABLE org.mobile_app_promo_claims (
  user_id TEXT PRIMARY KEY REFERENCES org.user_settings(user_id) ON DELETE CASCADE,
  claim_id UUID NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE org.mobile_app_promo_claims ENABLE ROW LEVEL SECURITY;

CREATE POLICY mobile_app_promo_claims_self ON org.mobile_app_promo_claims TO backend_app
  USING (user_id = security.current_user_id());

GRANT SELECT, INSERT, DELETE ON org.mobile_app_promo_claims TO backend_app;
GRANT UPDATE (claim_id, claimed_at) ON org.mobile_app_promo_claims TO backend_app;
