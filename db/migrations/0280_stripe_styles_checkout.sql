-- Schemas touched/read explicitly: billing, pg_catalog.
ALTER TABLE billing.stripe_checkout_attempts
  ADD COLUMN product TEXT NOT NULL DEFAULT 'premium',
  DROP CONSTRAINT stripe_checkout_price_valid,
  ADD CONSTRAINT stripe_checkout_price_valid CHECK (
    (environment, product, pricing_band, price_id) IN (
      ('production', 'premium', 'full',       'price_1UMQUtE3K3xV54NrvU8rT8ef'),
      ('production', 'premium', 'discounted', 'price_1UWZpNE3K3xV54NrDlTNJoIl'),
      ('sandbox',    'premium', 'full',       'price_1UMQUDCVkVWAch1VJzr1hELW'),
      ('sandbox',    'premium', 'discounted', 'price_1UWZpMCVkVWAch1VvqKgvUc1'),
      ('production', 'styles',  'full',       'price_1Uo6dNE3K3xV54NrIBk8gp2o'),
      ('production', 'styles',  'discounted', 'price_1Uo6dOE3K3xV54NrNi4tJooE'),
      ('sandbox',    'styles',  'full',       'price_1Uo6dFCVkVWAch1V1OhXqKky'),
      ('sandbox',    'styles',  'discounted', 'price_1Uo6dGCVkVWAch1VLVYU7EQ1')
    )),
  ADD CONSTRAINT stripe_checkout_styles_terms CHECK (
    product <> 'styles' OR (checkout_mode = 'managed' AND trial_days = 0));

CREATE OR REPLACE FUNCTION billing.freeze_stripe_checkout_offer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.product = 'premium' AND NEW.price_id IS NULL AND NEW.checkout_mode = 'legacy' THEN
    NEW.price_id := CASE NEW.environment
      WHEN 'production' THEN 'price_1UMQUtE3K3xV54NrvU8rT8ef'
      WHEN 'sandbox' THEN 'price_1UMQUDCVkVWAch1VJzr1hELW' END;
  ELSIF TG_OP = 'UPDATE' AND
    ROW(NEW.environment, NEW.product, NEW.selected_country, NEW.pricing_band, NEW.price_id,
        NEW.checkout_mode, NEW.trial_days, NEW.locale, NEW.expires_at)
    IS DISTINCT FROM
    ROW(OLD.environment, OLD.product, OLD.selected_country, OLD.pricing_band, OLD.price_id,
        OLD.checkout_mode, OLD.trial_days, OLD.locale, OLD.expires_at) THEN
    RAISE EXCEPTION 'Checkout offer is frozen; expire and reserve another attempt' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
