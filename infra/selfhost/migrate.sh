#!/bin/sh
set -eu

PGPASSWORD=$(cat /run/secrets/db_owner_password)
BACKEND_DB_PASSWORD=$(cat /run/secrets/db_backend_password)
AUTH_DB_PASSWORD=$(cat /run/secrets/db_auth_password)
REPORTING_DB_PASSWORD=$(cat /run/secrets/db_reporting_password)
: "${PGPASSWORD:?db_owner_password is empty}" "${BACKEND_DB_PASSWORD:?db_backend_password is empty}" \
  "${AUTH_DB_PASSWORD:?db_auth_password is empty}" "${REPORTING_DB_PASSWORD:?db_reporting_password is empty}"
export PGPASSWORD BACKEND_DB_PASSWORD AUTH_DB_PASSWORD REPORTING_DB_PASSWORD

bash /scripts/deploy/migrate.sh
touch /tmp/migrate-complete
