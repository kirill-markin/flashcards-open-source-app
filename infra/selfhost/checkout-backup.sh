#!/usr/bin/env bash
set -euo pipefail
umask 077

SELFHOST_DIR="$(cd "$(dirname "$0")" && pwd -P)"
# shellcheck source=backup-common.sh
. "${SELFHOST_DIR}/backup-common.sh"
# shellcheck source=checkout-lib.sh
. "${SELFHOST_DIR}/checkout-lib.sh"

[[ $# == 1 && -d "$1" ]] || die "usage: checkout-backup.sh <existing-backup-parent-dir>"
nb_scrub_checkout_env
nb_resolve_checkout_docker
project="$NB_CHECKOUT_PROJECT"
nb_lock_project nb_checkout_docker "$project" backup
nb_guard_restore nb_checkout_docker "$project" "$SELFHOST_DIR" backup
nb_check_checkout_binding nb_checkout_docker "$SELFHOST_DIR" "$project"
[[ -f "${SELFHOST_DIR}/.env" && -d "${SELFHOST_DIR}/secrets" ]] || die "checkout .env or secrets/ is missing"
running="$(backup_running_services nb_checkout_docker "$project")"
postgres=""
writers=()
while IFS='|' read -r id service; do
  [[ -n "$id" ]] || continue
  if [[ "$service" == postgres ]]; then
    [[ -z "$postgres" ]] || die "more than one postgres container is running"
    postgres="$id"
  else
    writers+=("$id")
  fi
done <<<"$running"
[[ -n "$postgres" ]] || die "service postgres of project ${project} is not running"
objectdata="${project}_objectdata"
nb_checkout_docker volume inspect "$objectdata" >/dev/null
pg_image="$(nb_checkout_docker inspect -f '{{.Image}}' "$postgres")"

backup_dir="$(mktemp -d "$1/nibomo-backup.XXXXXXXX")"
printf 'Backup directory: %s\n' "$backup_dir"
if [[ -n "${writers[0]:-}" ]]; then nb_checkout_docker stop "${writers[@]}"; fi
running="$(backup_running_services nb_checkout_docker "$project")"
[[ "$running" == "${postgres}|postgres" ]] || die "unexpected running containers in project ${project} after quiescing"
object_users="$(nb_checkout_docker ps -q --filter "volume=${objectdata}")"
[[ -z "$object_users" ]] || die "a running container still mounts ${objectdata}"
[[ "$(pg_query nb_checkout_compose "$PG_CLIENTS_SQL")" == 0 ]] \
  || die "another PostgreSQL client is connected"
pg_query nb_checkout_compose "$VERIFY_SQL" > "$backup_dir/verify-counts.txt"
nb_checkout_docker exec "$postgres" pg_dump -U flashcards_owner -d flashcards -Fc > "$backup_dir/flashcards.dump"
nb_checkout_docker exec "$postgres" pg_dumpall -U flashcards_owner --roles-only --no-role-passwords > "$backup_dir/roles.sql"
pg_query nb_checkout_compose "$VERIFY_SQL" | cmp -s "$backup_dir/verify-counts.txt" - \
  || die "row counts changed during the dump or could not be verified"
[[ "$(pg_query nb_checkout_compose "$PG_CLIENTS_SQL")" == 0 ]] \
  || die "another PostgreSQL client connected during the dump"
nb_checkout_docker run --rm --network none -v "${objectdata}:/data:ro" --entrypoint sh "$pg_image" \
  -c "$OBJECT_SUMS_SCRIPT" > "$backup_dir/objectstore.files.sha256"
nb_checkout_docker run --rm --network none -v "${objectdata}:/data:ro" --entrypoint tar "$pg_image" \
  --numeric-owner --hard-dereference -C /data -czf - . > "$backup_dir/objectdata.tar.gz"
tar -C "$SELFHOST_DIR" -czf "$backup_dir/config.tar.gz" .env secrets
git -C "$SELFHOST_DIR" rev-parse HEAD > "$backup_dir/revision"
validate_tar_members "$backup_dir/config.tar.gz" instance
validate_tar_members "$backup_dir/objectdata.tar.gz" objectstore
files=("${CHECKOUT_ARCHIVE_FILES[@]}" "${CHECKOUT_BOUNDARY_FILES[@]}")
(cd "$backup_dir" && sha256sum "${files[@]}" > .SHA256SUMS && mv .SHA256SUMS SHA256SUMS)
printf 'Backup complete: %s\n' "$backup_dir"
