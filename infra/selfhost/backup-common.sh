# shellcheck shell=bash disable=SC2034,SC2016
# Shared by the self-host backup and restore procedures (sourced, not executed).
# shellcheck source=project-safety.sh
. "$(dirname "${BASH_SOURCE[0]}")/project-safety.sh"

# 2: objectstore.files.sha256, quiescence evidence and the exact file set below.
BACKUP_FORMAT=2
# Every file of a backup directory; restore refuses a directory with anything else.
BACKUP_FILES=(manifest.env roles.sql database.dump verify-counts.txt objectstore.tar objectstore.files.sha256 instance.tar)
CHECKOUT_ARCHIVE_FILES=(flashcards.dump roles.sql config.tar.gz objectdata.tar.gz revision)
CHECKOUT_BOUNDARY_FILES=(verify-counts.txt objectstore.files.sha256)

# Row counts compared after a restore; the owner is a superuser, so row-level security does not hide
# rows. Ordered output, one `name|value` per line.
VERIFY_SQL="
SELECT name, value FROM (
  SELECT 'public.schema_migrations' AS name, count(*)::text AS value FROM public.schema_migrations
  UNION ALL SELECT 'public.schema_migrations.latest', max(filename) FROM public.schema_migrations
  UNION ALL SELECT 'auth.user_identities', count(*)::text FROM auth.user_identities
  UNION ALL SELECT 'auth.local_identities', count(*)::text FROM auth.local_identities
  UNION ALL SELECT 'org.workspaces', count(*)::text FROM org.workspaces
  UNION ALL SELECT 'org.workspace_memberships', count(*)::text FROM org.workspace_memberships
  UNION ALL SELECT 'content.cards', count(*)::text FROM content.cards
  UNION ALL SELECT 'content.review_events', count(*)::text FROM content.review_events
  UNION ALL SELECT 'content.media_assets', count(*)::text FROM content.media_assets
  UNION ALL SELECT 'content.media_blobs', count(*)::text FROM content.media_blobs
  UNION ALL SELECT 'ai.chat_runs', count(*)::text FROM ai.chat_runs
) AS counts ORDER BY name;
"

# Client sessions other than the one asking; any of them is a writer this script does not control.
PG_CLIENTS_SQL="SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()"
PG_CLIENTS_DETAIL_SQL="SELECT coalesce(usename, '?') || ' app=' || coalesce(application_name, '') || ' addr=' || coalesce(client_addr::text, 'local') FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()"

# A freshly initialised cluster: no application schema, no table in public, no role but the bootstrap
# owner, no extra database. Output must be exactly 0|0|0|0.
FRESH_DB_SQL="SELECT
  (SELECT count(*) FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'public', 'pg_toast')
     AND nspname NOT LIKE 'pg\\_temp\\_%' AND nspname NOT LIKE 'pg\\_toast\\_temp\\_%') || '|' ||
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public') || '|' ||
  (SELECT count(*) FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' AND rolname <> 'flashcards_owner') || '|' ||
  (SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1', 'flashcards'))"

# Run inside a container with the volume at /data. Lists every regular file with its SHA-256 and
# refuses symlinks, devices and other special entries (restore never extracts them).
OBJECT_SUMS_SCRIPT='set -eu
cd /data
odd="$(find . -mindepth 1 ! -type f ! -type d | head -n 5)"
if [ -n "$odd" ]; then echo "unsupported non-regular entries in the object store volume:" >&2; echo "$odd" >&2; exit 3; fi
find . -type f -print0 | LC_ALL=C sort -z | xargs -0r sha256sum'

die() {
  echo "ERROR: $*" >&2
  exit 1
}

snapshot_restore_backup() {
  local source="$1" file
  shift
  NB_RESTORE_BACKUP="$(mktemp -d "${TMPDIR:-/tmp}/nibomo-restore.XXXXXXXX")"
  trap 'finish_restore "$?" false' EXIT
  for file in "$@"; do
    cp -P -- "$source/$file" "$NB_RESTORE_BACKUP/$file" \
      || die "could not copy $file into the private restore directory"
    [[ -f "$NB_RESTORE_BACKUP/$file" && ! -L "$NB_RESTORE_BACKUP/$file" ]] \
      || die "expected a regular file for $file"
  done
}

finish_restore() {
  local status="$1" locked="$2"
  trap - EXIT
  if ! rm -rf -- "$NB_RESTORE_BACKUP"; then
    printf 'ERROR: could not remove private restore files at %s.\n' "$NB_RESTORE_BACKUP" >&2
    [[ "$status" != 0 ]] || status=2
  fi
  if [[ "$locked" == true ]]; then nb_finish_project_lock "$status"; fi
  exit "$status"
}

require_safe_path() {
  nb_safe_abs_path "$1" || die "$1 must be an absolute path of letters, digits, / . _ - (no .., no //)"
}

# A directory only you (or root) can change.
require_private_dir() {
  [[ -d "$1" && ! -L "$1" ]] || die "$1 is not a directory (or is a symlink)"
  local owner mode
  owner="$(stat -c %u "$1")"
  mode="$(stat -c %a "$1")"
  [[ "$owner" == "$(id -u)" || "$owner" == 0 ]] || die "$1 is owned by uid ${owner}, not you or root"
  (((8#$mode & 8#022) == 0)) || die "$1 is group- or world-writable (mode ${mode})"
}

env_get() {
  if [[ "${1##*/}" == manifest.env ]]; then
    manifest_get "$@"
  else
    nb_env_get "$@"
  fi
}

# The backup manifest stores raw values, including lowercase keys.
manifest_get() {
  local file="$1" key="$2" matches
  matches="$(grep -cE "^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=" "$file" || true)"
  [[ "$matches" -le 1 ]] || nb_die "${key} appears ${matches} times in ${file}; keep exactly one"
  if [[ "$matches" == 1 ]]; then
    grep -qE "^${key}=" "$file" || nb_die "${key} in ${file} must be a plain ${key}=value line"
    grep -E "^${key}=" "$file" | cut -d= -f2-
  fi
}

D() { nb_docker "$@"; }
C() { nb_compose "$@"; }

backup_running_services() {
  local docker_cmd="$1" project="$2" inventory id service state oneoff
  inventory="$("$docker_cmd" ps -a --filter "label=com.docker.compose.project=${project}" \
    --format '{{.ID}}|{{.Label "com.docker.compose.service"}}|{{.State}}|{{.Label "com.docker.compose.oneoff"}}')" || return
  while IFS='|' read -r id service state oneoff; do
    [[ -n "$id" ]] || continue
    [[ "$service" =~ ^[a-z0-9][a-z0-9_.-]*$ ]] || die "container ${id} has an invalid service label"
    case "$state" in
      running | exited | created) ;;
      *) die "container ${id} (${service}) is ${state}; resolve it before a backup" ;;
    esac
    [[ "$state" == running ]] || continue
    case "$oneoff" in True | true) die "one-off container ${id} (${service}) is running; wait for it or stop it first" ;; esac
    case "$service" in
      migrate | objectstore-init) die "job ${service} is running; wait for it to finish" ;;
    esac
    printf '%s|%s\n' "$id" "$service"
  done <<<"$inventory"
}

# The one named volume Compose created for <project>/<volume>, named <project>_<volume>.
project_volume() {
  local names
  names="$(D volume ls -q --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.volume=$2")"
  [[ "$names" == "$1_$2" ]] || die "expected exactly one volume $1_$2 labelled for project $1, found: ${names:-none}"
  printf '%s' "$names"
}

# No secret ever appears in an argument: the password is read from the mounted secret file.
pg_exec() {
  local compose="$1"
  shift
  "$compose" exec -T postgres sh -c 'PGPASSWORD="$(cat /run/secrets/db_owner_password)" exec "$@"' sh "$@"
}
pg_query() { pg_exec "$1" psql -h 127.0.0.1 -U flashcards_owner -d flashcards -v ON_ERROR_STOP=1 -At -c "$2"; }

# The source may already have sent these requests to the provider.
settle_restored_chat_queue() {
  local compose="$1" instance_dir="$2" project="$3"
  local legacy restored_chat_runs backend_password
  [[ -f "${instance_dir}/.restore-incomplete" && ! -L "${instance_dir}/.restore-incomplete" ]] \
    || die "chat queue settlement requires an incomplete restore in ${instance_dir}"

  legacy="$(pg_query "$compose" "
    SELECT pg_catalog.to_regclass('ai.chat_runs') IS NULL
       AND pg_catalog.to_regclass('ai.chat_run_dispatches') IS NULL;
  ")" || die "could not check the restored chat schema in project ${project}"
  [[ "$legacy" != t ]] || return 0

  restored_chat_runs="$(pg_query "$compose" "
    SELECT json_build_object('runId', runs.run_id, 'userId', sessions.user_id, 'workspaceId', sessions.workspace_id)
    FROM ai.chat_runs AS runs
    JOIN ai.chat_sessions AS sessions USING (session_id)
    WHERE runs.status IN ('queued', 'running')
    ORDER BY runs.run_id;
  ")" || die "could not find unfinished chat runs in restored project ${project}"
  if [[ -n "$restored_chat_runs" ]]; then
    echo "Settling unfinished chat runs in restored project ${project}"
    backend_password="$(cat "${instance_dir}/secrets/db_backend_password")" \
      || die "could not read db_backend_password for restored project ${project}"
    [[ "$backend_password" =~ ^[0-9a-f]+$ ]] || die "restored db_backend_password must be nonempty hex"
    # The role dump omits passwords. psql hashes this password locally before sending it to Postgres.
    printf '%s\n' "$backend_password" "$backend_password" | pg_query "$compose" '\password backend_app' \
      || die "could not set backend_app password for restored project ${project}"
    unset backend_password
    printf '%s\n' "$restored_chat_runs" \
      | "$compose" run --rm --no-deps -T --build backend backend node dist/entrypoints/restore-chat-runs.js \
      || die "could not settle chat runs in restored project ${project}"
  fi

  # Before workers can lease again, remove the snapshot's dispatches (and dependent credentials).
  pg_query "$compose" "$(cat <<'SQL'
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ai.chat_runs WHERE status IN ('queued', 'running')) THEN
    RAISE EXCEPTION 'restored database still contains unfinished chat runs';
  END IF;
  IF pg_catalog.to_regclass('ai.chat_run_dispatches') IS NOT NULL THEN
    DELETE FROM ai.chat_run_dispatches;
    IF EXISTS (SELECT 1 FROM ai.chat_run_dispatches) THEN
      RAISE EXCEPTION 'restored database still contains chat dispatches';
    END IF;
  END IF;
END
$$;
SQL
  )" >/dev/null || die "could not verify and clear the restored chat queue in project ${project}"
}

complete_restore() {
  local docker_cmd="$1" compose="$2" config_dir="$3" project="$4"
  nb_require_restore_owner "$docker_cmd" "$project" "$config_dir" || return
  settle_restored_chat_queue "$compose" "$config_dir" "$project" || return
  nb_remove_restore_gate "$docker_cmd" "$project" "$config_dir"
}

verify_backup_checksums() {
  local dir="$1" listed
  shift
  listed="$(sed -E -e 's/^[0-9a-f]{64}  ([A-Za-z0-9._-]+)$/\1/' -e t -e 's/^/invalid:/' \
    "$dir/SHA256SUMS" | LC_ALL=C sort)" || return
  [[ "$listed" == "$(printf '%s\n' "$@" | LC_ALL=C sort)" ]] \
    || die "SHA256SUMS does not list exactly the backup files"
  (cd "$dir" && sha256sum -c SHA256SUMS >/dev/null) || die "checksum verification failed"
}

require_empty_project() {
  local docker_cmd="$1" project="$2" label="label=com.docker.compose.project=$2" found names name
  shift 2
  found="$("$docker_cmd" ps -aq --filter "$label")" || return
  [[ -z "$found" ]] || die "project ${project} already has containers"
  found="$("$docker_cmd" volume ls -q --filter "$label")" || return
  [[ -z "$found" ]] || die "project ${project} already has volumes"
  found="$("$docker_cmd" network ls -q --filter "$label")" || return
  [[ -z "$found" ]] || die "project ${project} already has networks"
  names="$("$docker_cmd" volume ls -q)" || return
  for name in pgdata objectdata; do
    if grep -qxF "${project}_${name}" <<<"$names"; then die "volume ${project}_${name} already exists"; fi
  done
  names="$("$docker_cmd" network ls --format '{{.Name}}')" || return
  for name do
    if grep -qxF "${project}_${name}" <<<"$names"; then die "network ${project}_${name} already exists"; fi
  done
}

latest_migration_in_counts() {
  grep -E '^public\.schema_migrations\.latest\|' "$1" | cut -d'|' -f2
}

# Historical checkout archives can contain hard links written by BusyBox tar. GNU tar extracts
# those beneath the destination; symlinks and special members are refused in every format.
validate_tar_members() {
  local archive="$1" mode="$2" listing verbose name types='^[-d]'
  if [[ "$mode" == legacy-objectstore ]]; then types='^[-dh]'; fi
  listing="$(tar -tf "$archive")" || die "cannot list ${archive}"
  verbose="$(tar -tvf "$archive")" || die "cannot list ${archive}"
  if grep -qvE "$types" <<<"$verbose"; then
    die "${archive} contains links, devices or other special members"
  fi
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    [[ "$name" != /* ]] || die "${archive} contains an absolute member ${name}"
    case "/${name}/" in */../*) die "${archive} contains a .. member ${name}" ;; esac
    if [[ "$mode" == instance ]]; then
      [[ "$name" =~ ^(\./)?(\.env|secrets/?|secrets/[A-Za-z0-9._-]+)$ ]] \
        || die "${archive} contains an unexpected member ${name}"
    fi
  done <<<"$listing"
}

# Test harness only: SELFHOST_TEST_MAX_WAIT (seconds) can shorten, never lengthen, every wait bound.
bounded() {
  local cap="${SELFHOST_TEST_MAX_WAIT:-}"
  if [[ "$cap" =~ ^[0-9]+$ && "$cap" -lt "$1" ]]; then printf '%s' "$cap"; else printf '%s' "$1"; fi
}

# Waits up to <seconds> until every container ID is in <state> (running: also healthy when it has a
# health check). Prints the containers that did not get there and fails.
wait_containers() {
  local want="$1" seconds
  seconds="$(bounded "$2")"
  shift 2
  local deadline=$((SECONDS + seconds)) pending id status
  while :; do
    pending=()
    for id in "$@"; do
      status="$(D inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id")" \
        || status="unknown/unknown"
      case "$want" in
        running) [[ "$status" == running/healthy || "$status" == running/none ]] || pending+=("${id}=${status}") ;;
        stopped) [[ "$status" != running/* && "$status" != restarting/* && "$status" != paused/* ]] || pending+=("${id}=${status}") ;;
      esac
    done
    [[ ${#pending[@]} -gt 0 ]] || return 0
    if ((SECONDS >= deadline)); then
      echo "ERROR: not ${want} after ${seconds}s: ${pending[*]}" >&2
      return 1
    fi
    sleep 1
  done
}
