-- Schemas touched/read explicitly: billing, pg_catalog.
ALTER TABLE billing.user_billing_state ADD COLUMN account_deleted_at TIMESTAMPTZ;
COMMENT ON COLUMN billing.user_billing_state.account_deleted_at IS
  'Erasure of a retained store handle can precede the first delivery of a verified purchase.';

ALTER TABLE billing.purchases
  ADD COLUMN one_time_buyer_id TEXT,
  ADD COLUMN one_time_buyer_deleted_at TIMESTAMPTZ CHECK (
    one_time_buyer_deleted_at IS NULL OR one_time_buyer_id IS NOT NULL
  ),
  ADD COLUMN one_time_evidence JSONB,
  ADD CONSTRAINT purchases_one_time_evidence_shape CHECK (
    (one_time_buyer_id IS NULL AND one_time_evidence IS NULL) OR (
      kind = 'one_time' AND tier = 'styles'
      AND (one_time_buyer_id IS NULL OR btrim(one_time_buyer_id) <> '')
      AND one_time_evidence IS NOT NULL AND jsonb_typeof(one_time_evidence) = 'object'
      AND one_time_evidence ?& ARRAY['productId', 'purchasedAt', 'price', 'revocation']
      AND one_time_evidence - ARRAY['productId', 'purchasedAt', 'price', 'revocation'] = '{}'::jsonb
      AND one_time_evidence ->> 'productId' ~ '^(styles_lifetime|prod_[A-Za-z0-9]{1,123})$'
      AND one_time_evidence ->> 'purchasedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
      AND CASE jsonb_typeof(one_time_evidence -> 'price')
        WHEN 'null' THEN true
        WHEN 'object' THEN
          (one_time_evidence -> 'price') - ARRAY['amountMicros', 'currency'] = '{}'::jsonb
          AND jsonb_typeof(one_time_evidence #> '{price,amountMicros}') = 'number'
          AND one_time_evidence #>> '{price,amountMicros}' ~ '^[0-9]{1,16}$'
          AND one_time_evidence #>> '{price,currency}' ~ '^[A-Z]{3}$'
        ELSE false
      END
      AND CASE jsonb_typeof(one_time_evidence -> 'revocation')
        WHEN 'null' THEN true
        WHEN 'object' THEN
          (one_time_evidence -> 'revocation') - ARRAY['occurredAt', 'receivedAt', 'reason', 'refund'] = '{}'::jsonb
          AND one_time_evidence #>> '{revocation,occurredAt}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
          AND one_time_evidence #>> '{revocation,receivedAt}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
          AND one_time_evidence #>> '{revocation,reason}' IN ('refund', 'chargeback', 'family_removal', 'unknown')
          AND CASE jsonb_typeof(one_time_evidence #> '{revocation,refund}')
            WHEN 'null' THEN true
            WHEN 'object' THEN
              (one_time_evidence #> '{revocation,refund}') - ARRAY['amountMicros', 'currency'] = '{}'::jsonb
              AND jsonb_typeof(one_time_evidence #> '{revocation,refund,amountMicros}') = 'number'
              AND one_time_evidence #>> '{revocation,refund,amountMicros}' ~ '^[0-9]{1,16}$'
              AND one_time_evidence #>> '{revocation,refund,currency}' ~ '^[A-Z]{3}$'
            ELSE false
          END
        ELSE false
      END
    ) IS TRUE
  );

COMMENT ON COLUMN billing.purchases.one_time_buyer_id IS
  'First confirmed buyer, independent of subsequent access transfers. Erasure replaces it with the analytics pseudonym.';
COMMENT ON COLUMN billing.purchases.one_time_buyer_deleted_at IS
  'Erasure of the original buyer survives a later Restore by a different access holder.';
COMMENT ON COLUMN billing.purchases.one_time_evidence IS
  'Verified sale and revocation facts retained across replays and delayed attribution. No identity or provider payload.';

GRANT SELECT (one_time_evidence) ON TABLE billing.purchases TO reporting_readonly;
