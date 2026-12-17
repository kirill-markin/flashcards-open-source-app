-- Schemas touched/read explicitly: content.

SET LOCAL lock_timeout = '5s';

GRANT SELECT (attempt_id, time_zone, user_id) ON TABLE content.practice_answers TO reporting_readonly;

CREATE POLICY practice_answers_reporting_readonly_select
  ON content.practice_answers
  FOR SELECT
  TO reporting_readonly
  USING (true);
