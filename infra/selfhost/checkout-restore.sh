#!/usr/bin/env bash
set -euo pipefail
umask 077

SELFHOST_DIR="$(cd "$(dirname "$0")" && pwd -P)"
# shellcheck source=backup-common.sh
. "${SELFHOST_DIR}/backup-common.sh"
# shellcheck source=checkout-lib.sh
. "${SELFHOST_DIR}/checkout-lib.sh"

usage='usage: checkout-restore.sh <backup-dir> [--allow-unverified-legacy]'
[[ $# == 1 || ( $# == 2 && "$2" == --allow-unverified-legacy ) ]] || die "$usage"
backup_dir="$(cd "$1" && pwd -P)"
for file in "${CHECKOUT_ARCHIVE_FILES[@]}"; do
  [[ -f "$backup_dir/$file" && ! -L "$backup_dir/$file" && -s "$backup_dir/$file" ]] \
    || die "expected a nonempty regular file at $backup_dir/$file"
done
verified=true
if [[ -e "$backup_dir/SHA256SUMS" || -L "$backup_dir/SHA256SUMS" ]]; then
  for file in SHA256SUMS "${CHECKOUT_BOUNDARY_FILES[@]}"; do
    [[ -f "$backup_dir/$file" && ! -L "$backup_dir/$file" ]] || die "expected a regular file at $backup_dir/$file"
  done
  snapshot_restore_backup "$backup_dir" SHA256SUMS "${CHECKOUT_ARCHIVE_FILES[@]}" "${CHECKOUT_BOUNDARY_FILES[@]}"
  backup_dir="$NB_RESTORE_BACKUP"
  verify_backup_checksums "$backup_dir" "${CHECKOUT_ARCHIVE_FILES[@]}" "${CHECKOUT_BOUNDARY_FILES[@]}"
  validate_tar_members "$backup_dir/objectdata.tar.gz" objectstore
else
  for file in .SHA256SUMS "${CHECKOUT_BOUNDARY_FILES[@]}"; do
    [[ ! -e "$backup_dir/$file" && ! -L "$backup_dir/$file" ]] \
      || die "incomplete backup: missing SHA256SUMS but found $file"
  done
  [[ "${2:-}" == --allow-unverified-legacy ]] \
    || die "SHA256SUMS is missing. For a trusted historical backup, see --allow-unverified-legacy in backup-and-upgrade.md."
  verified=false
  snapshot_restore_backup "$backup_dir" "${CHECKOUT_ARCHIVE_FILES[@]}"
  backup_dir="$NB_RESTORE_BACKUP"
  validate_tar_members "$backup_dir/objectdata.tar.gz" legacy-objectstore
fi
validate_tar_members "$backup_dir/config.tar.gz" instance

nb_scrub_checkout_env
nb_resolve_checkout_docker
project="$NB_CHECKOUT_PROJECT"
nb_lock_project nb_checkout_docker "$project" restore
trap 'finish_restore "$?" true' EXIT
nb_guard_restore nb_checkout_docker "$project" "$SELFHOST_DIR" restore
require_empty_project nb_checkout_docker "$project" database app storage edge egress ai
for file in .env secrets; do
  [[ ! -e "$SELFHOST_DIR/$file" && ! -L "$SELFHOST_DIR/$file" ]] \
    || die "checkout restore requires a fresh checkout without $SELFHOST_DIR/$file"
done
: > "$SELFHOST_DIR/.restore-incomplete"
tar -C "$SELFHOST_DIR" --no-same-owner -xzpf "$backup_dir/config.tar.gz"
sh "$SELFHOST_DIR/setup.sh" --check
nb_create_restore_gate nb_checkout_docker "$project" "$SELFHOST_DIR"
nb_checkout_compose create postgres objectstore
nb_checkout_compose start --wait --wait-timeout 180 postgres
sed '/^CREATE ROLE flashcards_owner;$/d' "$backup_dir/roles.sql" |
  pg_exec nb_checkout_compose psql -h 127.0.0.1 -U flashcards_owner -d postgres -v ON_ERROR_STOP=1
pg_exec nb_checkout_compose pg_restore -h 127.0.0.1 -U flashcards_owner -d postgres \
  --clean --if-exists --create --exit-on-error < "$backup_dir/flashcards.dump"
objectdata="${project}_objectdata"
nb_checkout_docker volume inspect "$objectdata" >/dev/null
postgres="$(nb_checkout_compose ps -q postgres)"
[[ "$postgres" =~ ^[0-9a-f]+$ ]] || die "expected exactly one running postgres container"
pg_image="$(nb_checkout_docker inspect -f '{{.Image}}' "$postgres")"
nb_checkout_docker run --rm -i --network none -v "${objectdata}:/data" --entrypoint tar "$pg_image" \
  --numeric-owner -C /data -xzpf - < "$backup_dir/objectdata.tar.gz"
if [[ "$verified" == true ]]; then
  nb_checkout_docker run --rm --network none -v "${objectdata}:/data:ro" --entrypoint sh "$pg_image" \
    -c "$OBJECT_SUMS_SCRIPT" | cmp -s "$backup_dir/objectstore.files.sha256" - \
    || die "restored object-store files differ from the backup or could not be verified"
  pg_query nb_checkout_compose "$VERIFY_SQL" | cmp -s "$backup_dir/verify-counts.txt" - \
    || die "restored row counts differ from the backup or could not be verified"
  printf 'Restored rows and object files match the backup.\n'
fi
complete_restore nb_checkout_docker nb_checkout_compose "$SELFHOST_DIR" "$project"
printf 'Restore complete. Only PostgreSQL is running.\n'
