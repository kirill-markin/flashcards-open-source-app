-- Schemas touched/read explicitly: billing.
ALTER TABLE billing.stripe_checkout_attempts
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
    ) OR (checkout_mode = 'managed' AND product = 'premium' AND (environment, pricing_band, price_id) IN (
      ('production', 'full',       'price_1UrNN8E3K3xV54Nr6TU14bNh'),
      ('production', 'discounted', 'price_1UrNN9E3K3xV54NrxuLYQkvG'),
      ('sandbox',    'full',       'price_1UrNN6CVkVWAch1VLV6euUsc'),
      ('sandbox',    'discounted', 'price_1UrNN7CVkVWAch1VxqEH2hS6')
    )));
