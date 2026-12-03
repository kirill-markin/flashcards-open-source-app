-- Schemas touched/read explicitly: content, org, pg_catalog.

SET LOCAL lock_timeout = '30s';

ALTER TABLE content.cards
  ADD COLUMN status_lww jsonb;

COMMENT ON COLUMN content.cards.status_lww IS
  'Last explicitly written status version. NULL denotes an implicit or preexisting status without recorded authorship.';

-- The internal version is absent from the historical starter digest.
CREATE OR REPLACE FUNCTION org.workspace_starter_baseline(target_workspace_id UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('workspace',encode(sha256(convert_to((to_jsonb(w)-'starter_suppressed_at')::TEXT,'UTF8')),'hex'),
    'cards',encode(sha256(convert_to(COALESCE((SELECT jsonb_agg(
      CASE WHEN c.status = 'active' THEN to_jsonb(c) - ARRAY['status', 'status_lww']
        ELSE to_jsonb(c) - 'status_lww' END ORDER BY card_id
    ) FROM content.cards c WHERE c.workspace_id=w.workspace_id),'[]'::JSONB)::TEXT,'UTF8')),'hex'))
  FROM org.workspaces w WHERE w.workspace_id=target_workspace_id
    AND (SELECT count(*) FROM content.cards WHERE workspace_id=target_workspace_id) <= 1;
$$;
