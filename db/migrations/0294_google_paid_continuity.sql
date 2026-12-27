-- Schemas touched/read explicitly: billing.
ALTER TABLE billing.purchases
  ADD COLUMN google_deferred_base_plan_id TEXT
  CHECK (google_deferred_base_plan_id IS NULL OR
    (provider = 'google' AND kind = 'subscription' AND linked_from_purchase_id IS NOT NULL
      AND google_deferred_base_plan_id IN ('monthly', 'annual'))),
  ADD COLUMN google_resubscribed_after_expiry BOOLEAN NOT NULL DEFAULT false
  CHECK (NOT google_resubscribed_after_expiry OR (provider = 'google' AND kind = 'subscription')),
  ADD COLUMN google_paid_predecessor_order_id TEXT
  CHECK (google_paid_predecessor_order_id IS NULL OR
    (provider = 'google' AND environment = 'production' AND kind = 'subscription'
      AND linked_from_purchase_id IS NOT NULL AND NOT google_resubscribed_after_expiry
      AND google_paid_predecessor_order_id IS DISTINCT FROM google_last_paid_order_id));

COMMENT ON COLUMN billing.purchases.google_paid_predecessor_order_id IS
  'Verified paid continuity across a Play replacement. This order belongs to an earlier token.';
COMMENT ON COLUMN billing.purchases.google_last_paid_order_id IS
  'Latest verified paid production order on this token, retained across unpaid observations.';
