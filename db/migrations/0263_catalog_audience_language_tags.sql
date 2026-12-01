-- Schemas touched/read explicitly: catalog, pg_catalog.

ALTER TABLE catalog.packages
  ADD COLUMN audience_language_tags TEXT[],
  ADD CONSTRAINT packages_audience_language_tags_nonempty CHECK (
    cardinality(audience_language_tags) > 0
    AND array_ndims(audience_language_tags) = 1
    AND array_position(audience_language_tags, NULL) IS NULL
  );
