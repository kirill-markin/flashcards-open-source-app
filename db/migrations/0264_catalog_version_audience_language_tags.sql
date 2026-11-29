-- Schemas touched/read explicitly: catalog, pg_catalog.

-- Keep the package and version DDL in separate transactions to avoid a lock cycle with publishing.
-- Audience classification can be corrected on a specific version without changing its content.
ALTER TABLE catalog.package_versions
  ADD COLUMN audience_language_tags TEXT[],
  ADD CONSTRAINT package_versions_audience_language_tags_nonempty CHECK (
    cardinality(audience_language_tags) > 0
    AND array_ndims(audience_language_tags) = 1
    AND array_position(audience_language_tags, NULL) IS NULL
  );
