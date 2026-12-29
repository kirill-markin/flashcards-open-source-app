-- Migration status: Current / additive.
-- Schemas touched/read explicitly: analytics, pg_catalog.

CREATE OR REPLACE FUNCTION analytics.derive_server_event_id(
  event_name TEXT,
  key_parts TEXT[]
)
RETURNS UUID
LANGUAGE SQL
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $$
  SELECT pg_catalog.left(
    pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          pg_catalog.array_to_string(
            ARRAY[
              'flashcards-open-source-app:product-analytics:server-derived-event-id:v1',
              event_name
            ] || key_parts,
            ':',
            ''
          ),
          'UTF8'
        )
      ),
      'hex'
    ),
    32
  )::uuid;
$$;
