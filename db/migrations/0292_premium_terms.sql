-- Schemas touched/read explicitly: billing.
ALTER TABLE billing.purchases ADD COLUMN premium_terms_at TIMESTAMPTZ
  CHECK (premium_terms_at IS NULL OR (kind = 'subscription' AND tier = 'premium'));

COMMENT ON COLUMN billing.purchases.premium_terms_at IS
  'When the current subscription terms were agreed, independent of renewal, observation and owner. '
  'For subscriptions already recorded before rollout, created_at also proves prior terms.';
