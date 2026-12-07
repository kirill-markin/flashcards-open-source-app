-- Schemas touched/read explicitly: analytics, pg_catalog.

CREATE FUNCTION analytics.chart_annotation_targets_are_distinct(keys TEXT[]) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT count(DISTINCT target_key) = cardinality(keys) FROM unnest(keys) AS targets(target_key);
$$;

REVOKE EXECUTE ON FUNCTION analytics.chart_annotation_targets_are_distinct(TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.chart_annotation_targets_are_distinct(TEXT[]) TO backend_app;

CREATE TABLE analytics.chart_annotations (
  annotation_id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  at TIMESTAMPTZ(3) NOT NULL CHECK (
    at >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND at < TIMESTAMPTZ '10000-01-01 00:00:00+00'
  ),
  short_text TEXT NOT NULL CHECK (char_length(short_text) <= 120 AND short_text ~ '[^[:space:]]'),
  long_text TEXT NOT NULL CHECK (char_length(long_text) <= 2000 AND long_text ~ '[^[:space:]]'),
  source_url TEXT CHECK (
    char_length(source_url) <= 2048 AND source_url ~* '^https?://[^/?#[:space:][:cntrl:]]+[^[:space:][:cntrl:]]*$'
  ),
  target_keys TEXT[] NOT NULL CONSTRAINT chart_annotations_target_keys_valid CHECK (
    cardinality(target_keys) > 0 AND array_ndims(target_keys) = 1 AND array_lower(target_keys, 1) = 1
    AND target_keys <@ ARRAY[
      'web-engaged', 'app-store', 'google-play', 'who-paid-us', 'new-and-returning', 'catalog-installs',
      'social-connections', 'browser-checks', 'home-screen-widgets'
    ]::TEXT[]
    AND analytics.chart_annotation_targets_are_distinct(target_keys)
  ),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT statement_timestamp(),
  created_by TEXT NOT NULL CHECK (created_by ~ '[^[:space:]]'),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT statement_timestamp(),
  updated_by TEXT NOT NULL CHECK (updated_by ~ '[^[:space:]]')
);

CREATE INDEX chart_annotations_at_id_idx ON analytics.chart_annotations (at, annotation_id);

ALTER TABLE analytics.chart_annotations ENABLE ROW LEVEL SECURITY;

GRANT SELECT, DELETE ON TABLE analytics.chart_annotations TO backend_app;
GRANT INSERT (annotation_id, at, short_text, long_text, source_url, target_keys, created_by, updated_by)
  ON TABLE analytics.chart_annotations TO backend_app;
GRANT UPDATE (at, short_text, long_text, source_url, target_keys, updated_at, updated_by)
  ON TABLE analytics.chart_annotations TO backend_app;

CREATE POLICY chart_annotations_backend ON analytics.chart_annotations
  FOR ALL TO backend_app USING (true) WITH CHECK (true);

GRANT SELECT (annotation_id, at, short_text, long_text, source_url, target_keys, created_at, created_by, updated_at, updated_by)
  ON TABLE analytics.chart_annotations TO reporting_readonly;

CREATE POLICY chart_annotations_reporting_readonly ON analytics.chart_annotations
  FOR SELECT TO reporting_readonly USING (true);
