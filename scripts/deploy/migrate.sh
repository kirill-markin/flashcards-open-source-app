#!/usr/bin/env bash
# Apply SQL migrations and views to Postgres.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

run_psql() {
  if [[ -n "${MIGRATION_DATABASE_URL:-}" ]]; then
    psql "$MIGRATION_DATABASE_URL" "$@"
  else
    psql "$@"
  fi
}

if [[ -z "${MIGRATION_DATABASE_URL:-}" && -z "${PGHOST:-}" ]]; then
  echo "ERROR: Set MIGRATION_DATABASE_URL or PGHOST/PGUSER/PGPASSWORD/PGDATABASE" >&2
  exit 1
fi

run_psql --single-transaction -v ON_ERROR_STOP=1 -q -f - <<'SQL'
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The public self-hosting preview used these filenames before the main merge.
INSERT INTO schema_migrations (filename, applied_at)
SELECT renamed.current_filename, applied.applied_at
FROM (VALUES
  ('0255_standalone_local_identity.sql', '0261_standalone_local_identity.sql'),
  ('0256_standalone_scheduled_job_runs.sql', '0262_standalone_scheduled_job_runs.sql')
) AS renamed(preview_filename, current_filename)
JOIN schema_migrations AS applied ON applied.filename = renamed.preview_filename
ON CONFLICT (filename) DO NOTHING;
SQL

echo "Running migrations..."
for f in "$ROOT_DIR"/db/migrations/*.sql; do
  BASENAME=$(basename "$f")
  ALREADY=$(echo "SELECT 1 FROM schema_migrations WHERE filename = :'fname'" | run_psql -v "fname=$BASENAME" -tA)
  if [[ "$ALREADY" == "1" ]]; then
    echo "  Skipping $BASENAME (already applied)"
    continue
  fi
  echo "  Applying $BASENAME"
  # --single-transaction: several migrations rely on being run as one
  # transaction per file — e.g. db/migrations/0035_sync_installations_and_
  # workspace_replicas.sql's `ON COMMIT DROP` scratch temp tables (dropped
  # before the next statement can use them without this), and org.workspaces'
  # fk_workspaces_fsrs_last_modified_replica, which is DEFERRABLE INITIALLY
  # DEFERRED specifically so a circular insert order across two tables can
  # be checked once at commit instead of per statement. Without this flag,
  # psql autocommits each statement individually and both patterns break on
  # a from-scratch migrate run. The schema_migrations record is written in the
  # same transaction, so an interrupted run never leaves a migration applied
  # but unrecorded, or recorded but unapplied.
  echo "INSERT INTO schema_migrations (filename) VALUES (:'fname')" |
    run_psql --single-transaction -v ON_ERROR_STOP=1 -v "fname=$BASENAME" -f "$f" -f -
done

echo "Applying views..."
for f in "$ROOT_DIR"/db/views/*.sql; do
  echo "  Applying $(basename "$f")"
  run_psql -v ON_ERROR_STOP=1 -f "$f"
done

apply_role_password() {
  local role_name="$1"
  local password_variable="$2"
  if [[ -z "${!password_variable:-}" ]]; then return; fi
  MIGRATION_ROLE_PASSWORD="${!password_variable}" run_psql -v ON_ERROR_STOP=1 -v "role_name=$role_name" -f - <<'SQL'
\getenv role_pass MIGRATION_ROLE_PASSWORD
SELECT format('ALTER ROLE %I WITH PASSWORD %L', :'role_name', :'role_pass')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role_name')
\gexec
SQL
}

apply_role_password backend_app BACKEND_DB_PASSWORD
apply_role_password auth_app AUTH_DB_PASSWORD
apply_role_password reporting_readonly REPORTING_DB_PASSWORD

if [[ ${ADMIN_EMAILS+x} ]]; then
  run_psql --single-transaction -v ON_ERROR_STOP=1 -v "admin_emails=$ADMIN_EMAILS" -f - <<'SQL'
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(hashtextextended('auth.admin_users.bootstrap', 0));
SELECT clock_timestamp() AS reconciled_at \gset

CREATE TEMP TABLE desired_bootstrap_admins (
  email TEXT PRIMARY KEY
) ON COMMIT DROP;

INSERT INTO desired_bootstrap_admins (email)
SELECT DISTINCT lower(normalized.email)
FROM regexp_split_to_table(:'admin_emails', ',') AS raw_email
CROSS JOIN LATERAL (
  SELECT regexp_replace(raw_email, '^[[:space:]]+|[[:space:]]+$', '', 'g') AS email
) AS normalized
WHERE normalized.email <> '';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM desired_bootstrap_admins
    WHERE position('@' IN email) = 0
  ) THEN
    RAISE EXCEPTION 'ADMIN_EMAILS contains one or more invalid email values';
  END IF;
END
$$;

INSERT INTO auth.admin_users (email, granted_at, granted_by, revoked_at, note, source)
SELECT email, :'reconciled_at', 'bootstrap:ADMIN_EMAILS', NULL, NULL, 'bootstrap'
FROM desired_bootstrap_admins
ON CONFLICT (email) DO UPDATE
SET granted_at = EXCLUDED.granted_at,
    granted_by = EXCLUDED.granted_by,
    revoked_at = NULL,
    note = NULL,
    source = 'bootstrap'
WHERE auth.admin_users.source = 'bootstrap'
  AND auth.admin_users.revoked_at IS NOT NULL;

UPDATE auth.admin_users
SET revoked_at = :'reconciled_at'
WHERE source = 'bootstrap'
  AND revoked_at IS NULL
  AND email NOT IN (
    SELECT email
    FROM desired_bootstrap_admins
  );
SQL
fi

echo "Migrations complete."
