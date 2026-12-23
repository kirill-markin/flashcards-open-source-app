-- Schemas touched/read explicitly: org, sync.
-- NULL displays On but still accepts a device's previous Off.
ALTER TABLE org.user_settings
  ADD COLUMN ai_chat_suggestions_enabled BOOLEAN,
  ADD COLUMN ai_chat_suggestions_revision UUID,
  ADD CONSTRAINT suggestions_answer_has_revision CHECK (
    (ai_chat_suggestions_enabled IS NULL) = (ai_chat_suggestions_revision IS NULL)
  );

-- New installations cannot own a pre-migration choice. Serialize the snapshot with
-- replica writes as well as claims, including those from still-running older clients.
ALTER TABLE sync.installations ADD COLUMN legacy_suggestions_eligible BOOLEAN NOT NULL DEFAULT FALSE;
LOCK TABLE sync.workspace_replicas IN SHARE ROW EXCLUSIVE MODE;

UPDATE sync.installations AS i
SET legacy_suggestions_eligible = TRUE
WHERE EXISTS (
  SELECT 1 FROM sync.workspace_replicas AS r
  WHERE r.installation_id = i.installation_id AND r.user_id = i.user_id
) AND NOT EXISTS (
  SELECT 1 FROM sync.workspace_replicas AS r
  WHERE r.installation_id = i.installation_id AND r.user_id <> i.user_id
);

CREATE FUNCTION sync.invalidate_reassigned_suggestions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.legacy_suggestions_eligible := FALSE;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invalidate_reassigned_suggestions
BEFORE UPDATE OF user_id ON sync.installations
FOR EACH ROW WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id AND OLD.legacy_suggestions_eligible)
EXECUTE FUNCTION sync.invalidate_reassigned_suggestions();

-- A replica can move independently during account transfers. Its new owner's
-- runtime scope cannot see an installation still belonging to the former owner.
CREATE FUNCTION sync.invalidate_shared_suggestions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE sync.installations
  SET legacy_suggestions_eligible = FALSE
  WHERE installation_id = NEW.installation_id AND user_id <> NEW.user_id AND legacy_suggestions_eligible;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION sync.invalidate_shared_suggestions() FROM PUBLIC;

CREATE TRIGGER invalidate_shared_suggestions
AFTER INSERT OR UPDATE OF installation_id, user_id ON sync.workspace_replicas
FOR EACH ROW WHEN (NEW.installation_id IS NOT NULL)
EXECUTE FUNCTION sync.invalidate_shared_suggestions();
