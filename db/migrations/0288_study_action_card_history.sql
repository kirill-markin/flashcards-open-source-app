-- Schemas touched/read explicitly: content.

SET LOCAL lock_timeout = '5s';

-- Demo cleanup must also find invalidated actions outside the partial restore index.
CREATE INDEX idx_study_actions_card_history ON content.study_actions(workspace_id, card_id);
