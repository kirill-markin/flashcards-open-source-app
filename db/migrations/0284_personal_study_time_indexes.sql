-- Schemas touched/read explicitly: content.
CREATE INDEX idx_review_events_workspace_reviewer_client_time
  ON content.review_events (workspace_id, reviewed_by_user_id, reviewed_at_client);

CREATE INDEX idx_practice_answers_workspace_user_client_time
  ON content.practice_answers (workspace_id, user_id, answered_at_client);
