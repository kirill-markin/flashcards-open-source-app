-- Schemas touched/read explicitly: content.

SET LOCAL lock_timeout = '5s';

-- The card delete cascade probes by card_id alone, so the workspace-first index would have to search across workspaces.
CREATE INDEX idx_review_events_card_id ON content.review_events(card_id);
