-- Schemas touched/read explicitly: ai, security.

SET LOCAL lock_timeout = '30s';

CREATE TABLE ai.chat_sql_batch_receipts (
  session_id UUID NOT NULL REFERENCES ai.chat_sessions(session_id) ON DELETE CASCADE,
  batch_key TEXT NOT NULL CHECK (batch_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  sql_fingerprint TEXT NOT NULL CHECK (sql_fingerprint ~ '^[0-9a-f]{64}$'),
  affected_counts INTEGER[] NOT NULL CHECK (
    cardinality(affected_counts) BETWEEN 1 AND 50
    AND array_position(affected_counts, NULL) IS NULL
    AND 0 <= ALL (affected_counts)
    AND 100 >= ALL (affected_counts)
  ),
  PRIMARY KEY (session_id, batch_key)
);

REVOKE ALL ON ai.chat_sql_batch_receipts FROM backend_app;
GRANT SELECT, INSERT ON ai.chat_sql_batch_receipts TO backend_app;

ALTER TABLE ai.chat_sql_batch_receipts ENABLE ROW LEVEL SECURITY;

CREATE POLICY chat_sql_batch_receipts_scoped_runtime ON ai.chat_sql_batch_receipts
  TO backend_app
  USING (
    EXISTS (
      SELECT 1 FROM ai.chat_sessions AS session
      WHERE session.session_id = chat_sql_batch_receipts.session_id
        AND session.user_id = security.current_user_id()
        AND session.workspace_id = security.current_workspace_id()
    )
  );
