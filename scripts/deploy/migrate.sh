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

# 1 makes a set *_DB_PASSWORD whose role does not exist an error instead of a skip.
REQUIRE_RUNTIME_ROLES="${MIGRATE_REQUIRE_RUNTIME_ROLES:-0}"
if [[ "$REQUIRE_RUNTIME_ROLES" != "0" && "$REQUIRE_RUNTIME_ROLES" != "1" ]]; then
  echo "ERROR: MIGRATE_REQUIRE_RUNTIME_ROLES must be 0 or 1" >&2
  exit 1
fi

# Refuses, before any write, a database carrying the fork's earlier standalone history: its local
# identity schema (OTP challenges plus auth.local_refresh_tokens/local_session_families) is not the
# canonical auth.local_sessions schema of 0261, and its dispatch/multipart files ran as 0255/0256/0258
# before they became 0267-0269. No in-place upgrade exists; nothing is converted, renamed or dropped.
read -r -d '' LEGACY_FORK_GUARD <<'SQL' || true
DO $legacy_guard$
DECLARE
  found TEXT[] := ARRAY[]::TEXT[];
  ledger TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL THEN
    EXECUTE 'SELECT coalesce(array_agg(filename::TEXT), ARRAY[]::TEXT[]) FROM public.schema_migrations'
      INTO ledger;
  END IF;
  found := found || ARRAY(
    SELECT 'schema_migrations row ' || legacy_file
    FROM unnest(ARRAY[
      '0254_standalone_local_identity.sql',
      '0255_chat_run_standalone_dispatch.sql',
      '0256_multipart_completed_parts_manifests.sql',
      '0257_standalone_local_session_families.sql',
      '0258_chat_run_dispatch_lease_fence.sql',
      '0259_card_image_jobs.sql'
    ]) AS legacy_file
    WHERE legacy_file = ANY (ledger)
    ORDER BY legacy_file
  );
  found := found || ARRAY(
    SELECT 'table ' || legacy_table
    FROM unnest(ARRAY['auth.local_refresh_tokens', 'auth.local_session_families']) AS legacy_table
    WHERE pg_catalog.to_regclass(legacy_table) IS NOT NULL
    ORDER BY legacy_table
  );
  IF pg_catalog.to_regclass('auth.local_identities') IS NOT NULL
    AND NOT ('0261_standalone_local_identity.sql' = ANY (ledger)
      OR '0255_standalone_local_identity.sql' = ANY (ledger)) THEN
    found := found || 'table auth.local_identities without a 0261_standalone_local_identity.sql row'::TEXT;
  END IF;
  IF pg_catalog.to_regclass('ai.chat_run_dispatches') IS NOT NULL
    AND NOT '0267_chat_run_standalone_dispatch.sql' = ANY (ledger) THEN
    found := found || 'table ai.chat_run_dispatches without a 0267_chat_run_standalone_dispatch.sql row'::TEXT;
  END IF;
  IF pg_catalog.to_regclass('content.media_multipart_completed_parts_manifests') IS NOT NULL
    AND NOT '0268_multipart_completed_parts_manifests.sql' = ANY (ledger) THEN
    found := found || 'table content.media_multipart_completed_parts_manifests without a 0268_multipart_completed_parts_manifests.sql row'::TEXT;
  END IF;
  IF pg_catalog.to_regclass('ai.card_image_jobs') IS NOT NULL
    AND NOT ('0277_card_image_jobs.sql' = ANY (ledger)
      OR '0271_card_image_jobs.sql' = ANY (ledger)) THEN
    found := found || 'table ai.card_image_jobs without a 0277_card_image_jobs.sql row'::TEXT;
  END IF;
  IF cardinality(found) > 0 THEN
    RAISE EXCEPTION 'database has a previously deployed fork standalone identity/dispatch history; refusing to migrate'
      USING DETAIL = 'Found: ' || array_to_string(found, '; ') || '. This run made no changes.',
        HINT = 'In-place upgrade from the fork identity schema (0254/0257) to the canonical one (0261) is not supported. Keep this deployment pinned to its previous release; do not edit schema_migrations or drop tables to get past this check.';
  END IF;
END
$legacy_guard$;
SQL

# Runs the SQL on stdin as one transaction that stops at the first error, after taking a
# transaction-scoped advisory lock that every step of this script shares (concurrent runs against
# one database execute their steps one at a time; a killed client's lock ends with its session) and
# re-checking the legacy guard under that lock. --read-committed pins the isolation level first.
run_locked_psql() {
  local isolation=""
  if [[ "${1:-}" == "--read-committed" ]]; then
    isolation="SET TRANSACTION ISOLATION LEVEL READ COMMITTED;"
    shift
  fi
  { [[ -n "$isolation" ]] && echo "$isolation"
    echo "SELECT pg_advisory_xact_lock(7400271203853146) AS migrate_lock \\gset"
    echo "$LEGACY_FORK_GUARD"
    cat; } \
    | run_psql --single-transaction -v ON_ERROR_STOP=1 "$@" -f -
}

run_locked_psql -q <<'SQL'
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Preserve the ledger for the self-hosting previews that applied the same SQL.
INSERT INTO schema_migrations (filename, applied_at)
SELECT renamed.current_filename, applied.applied_at
FROM (VALUES
  ('0255_standalone_local_identity.sql', '0261_standalone_local_identity.sql'),
  ('0256_standalone_scheduled_job_runs.sql', '0262_standalone_scheduled_job_runs.sql'),
  ('0271_card_image_jobs.sql', '0277_card_image_jobs.sql')
) AS renamed(preview_filename, current_filename)
JOIN schema_migrations AS applied ON applied.filename = renamed.preview_filename
ON CONFLICT (filename) DO NOTHING;
SQL

echo "Running migrations..."
for f in "$ROOT_DIR"/db/migrations/*.sql; do
  BASENAME=$(basename "$f")
  ALREADY=$(echo "SELECT 1 FROM schema_migrations WHERE filename = :'fname'" | run_psql -v ON_ERROR_STOP=1 -v "fname=$BASENAME" -tA)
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
  # a from-scratch migrate run.
  # The file and its schema_migrations row commit together, so an interrupted run leaves neither;
  # the re-check under the lock skips a file that a concurrent run applied after the check above.
  # \i resolves the bare file name against the subshell's directory: an interpolated path would not
  # survive whitespace.
  (cd "$(dirname "$f")" && run_locked_psql -v "fname=$BASENAME" <<'SQL'
SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE filename = :'fname') AS already_applied \gset
\if :already_applied
\echo '  Skipping' :'fname' '(applied by a concurrent run)'
\else
\i :fname
INSERT INTO schema_migrations (filename) VALUES (:'fname');
\endif
SQL
  )
done

echo "Applying views..."
for f in "$ROOT_DIR"/db/views/*.sql; do
  echo "  Applying $(basename "$f")"
  (cd "$(dirname "$f")" && run_locked_psql -v "fname=$(basename "$f")" <<'SQL'
\i :fname
SQL
  )
done

# The password reaches psql only through MIGRATE_ROLE_PASSWORD in that call's environment and is read
# with \getenv (psql 15+; an older psql rejects the command and the step fails), so it is not in any
# process's command line. :'role_pass' and %L quote it as a literal.
configure_role_password() {
  MIGRATE_ROLE_PASSWORD="$2" run_locked_psql -v "role_name=$1" -v "role_required=$REQUIRE_RUNTIME_ROLES" <<'SQL'
\getenv role_pass MIGRATE_ROLE_PASSWORD
\if :{?role_pass}
\else
DO $$
BEGIN
  RAISE EXCEPTION 'runtime role password was not passed to psql';
END
$$;
\endif
SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role_name') AS role_exists \gset
\if :role_exists
SELECT format('ALTER ROLE %I WITH PASSWORD %L', :'role_name', :'role_pass') \gexec
\elif :role_required
SELECT set_config('migrate.missing_role', :'role_name', true) AS missing_role \gset
DO $$
BEGIN
  RAISE EXCEPTION 'runtime role % does not exist', current_setting('migrate.missing_role');
END
$$;
\endif
SQL
}

apply_role_password() {
  local role_name="$1"
  local password_variable="$2"
  if [[ -z "${!password_variable:-}" ]]; then return; fi
  configure_role_password "$role_name" "${!password_variable}"
}

apply_role_password backend_app BACKEND_DB_PASSWORD
apply_role_password auth_app AUTH_DB_PASSWORD
apply_role_password reporting_readonly REPORTING_DB_PASSWORD

if [[ ${ADMIN_EMAILS+x} ]]; then
  run_locked_psql --read-committed -v "admin_emails=$ADMIN_EMAILS" <<'SQL'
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
