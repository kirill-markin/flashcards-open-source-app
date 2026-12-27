-- Schemas touched/read explicitly: store_analytics.
CREATE TABLE store_analytics.apple_ads_reports (
  ad_account_id bigint NOT NULL,
  app_id bigint NOT NULL,
  report_date date NOT NULL,
  report_kind text NOT NULL CHECK (report_kind IN ('campaigns','adgroups','ads','keywords','searchterms','low_volume')),
  campaign_id bigint,
  metadata jsonb NOT NULL,
  metrics jsonb NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((report_kind = 'low_volume') = (campaign_id IS NULL))
);
COMMENT ON TABLE store_analytics.apple_ads_reports IS
  'Apple Ads Platform API. Separate overlapping breakdowns. Only campaigns measures total spend. Low volume dates are Sundays.';
CREATE INDEX apple_ads_window ON store_analytics.apple_ads_reports (ad_account_id, app_id, report_kind, report_date);
CREATE TABLE store_analytics.apple_ads_imports (
  ad_account_id bigint NOT NULL,
  app_id bigint NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  report_kind text NOT NULL CHECK (report_kind IN ('daily','low_volume')),
  date_from date NOT NULL,
  date_to date NOT NULL,
  row_count integer NOT NULL,
  ad_group_settings jsonb CHECK (jsonb_typeof(ad_group_settings) = 'array'),
  CHECK ((report_kind = 'daily') = (ad_group_settings IS NOT NULL)),
  PRIMARY KEY (ad_account_id, app_id, report_kind, imported_at)
);
COMMENT ON TABLE store_analytics.apple_ads_imports IS
  'Completed replacements, including successful empty windows. Check freshness separately for daily and weekly data.';
COMMENT ON COLUMN store_analytics.apple_ads_imports.ad_group_settings IS
  'One Search Match observation per reported ad group at observedAt. No setting is inferred for earlier delivery.';
GRANT SELECT, INSERT, DELETE ON store_analytics.apple_ads_reports TO backend_app;
GRANT SELECT, INSERT ON store_analytics.apple_ads_imports TO backend_app;
GRANT SELECT ON store_analytics.apple_ads_reports, store_analytics.apple_ads_imports TO reporting_readonly;
