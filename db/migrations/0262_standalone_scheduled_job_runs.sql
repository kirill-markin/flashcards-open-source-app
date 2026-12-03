-- Schemas touched/read explicitly: standalone.

CREATE SCHEMA standalone;
REVOKE ALL ON SCHEMA standalone FROM PUBLIC;
GRANT USAGE ON SCHEMA standalone TO backend_app;

CREATE TABLE standalone.scheduled_job_runs (
  job_name TEXT PRIMARY KEY,
  scheduled_at TIMESTAMPTZ NOT NULL,
  active_until TIMESTAMPTZ
);
GRANT SELECT, INSERT, UPDATE ON standalone.scheduled_job_runs TO backend_app;
