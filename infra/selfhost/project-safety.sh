# shellcheck shell=bash

nb_check_checkout_binding() (
  docker_cmd=$1 checkout_dir=$2 project=$3
  owners=$("$docker_cmd" ps -a --filter "label=com.docker.compose.project=$project" \
    --format '{{.ID}}|{{.Label "com.docker.compose.project.environment_file"}}') || return
  while IFS='|' read -r id env_files; do
    [[ -n "$id" ]] || continue
    first=${env_files%%,*} second=${env_files#*,}
    if [[ "$env_files" == *,* && "$second" != *,* && "$first" == /* && "$second" == /* ]] &&
      first_real=$(realpath "$first") && second_real=$(realpath "$second") &&
      [[ "$first_real" == "$(realpath "$checkout_dir/env.example")" &&
         "$second_real" == "$(realpath "$checkout_dir/.env")" ]]; then
      continue
    fi
    printf 'ERROR: project %s container %s was created with env file %s, which does not belong to this checkout. Use the checkout or instance that created it.\n' \
      "$project" "$id" "${env_files:-<missing>}" >&2
    return 2
  done <<<"$owners"
)

# Docker serializes creation by volume name and preserves the first creator's labels.
nb_lock_project() {
  local docker_cmd="$1" project="$2" operation="$3" token owner name="${2}_operator-lock"
  token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n') || return
  [[ "$token" =~ ^[0-9a-f]{32}$ ]] || return 2
  if ! "$docker_cmd" volume create --driver local --label "com.nibomo.lock.token=$token" \
    --label "com.nibomo.lock.operation=$operation" "$name" >/dev/null ||
    ! owner=$(nb_project_lock_token "$docker_cmd" "$name"); then
    nb_project_lock_help "$name"
    return 2
  fi
  if [[ "$owner" != "$token" ]]; then
    printf 'ERROR: another operation holds the lock for project %s.\n' "$project" >&2
    nb_project_lock_help "$name"
    return 2
  fi
  NB_LOCK_DOCKER="$docker_cmd" NB_LOCK_NAME="$name" NB_LOCK_TOKEN="$token" NB_LOCK_INTERRUPTED=0
  trap 'nb_finish_project_lock "$?"' EXIT
  trap 'NB_LOCK_INTERRUPTED=1; exit 130' INT
  trap 'NB_LOCK_INTERRUPTED=1; exit 143' TERM
  trap 'NB_LOCK_INTERRUPTED=1; exit 129' HUP
}

nb_project_lock_token() {
  "$1" volume inspect -f '{{index .Labels "com.nibomo.lock.token"}}' "$2"
}

nb_project_lock_help() {
  printf 'ERROR: inspect volume %s on the same Docker endpoint. If an operation was interrupted, follow the operator-lock cleanup steps in backup-and-upgrade.md.\n' "$1" >&2
}

nb_finish_project_lock() {
  local status="$1" owner
  trap - EXIT
  if [[ "$NB_LOCK_INTERRUPTED" == 1 ]] ||
    ! owner=$(nb_project_lock_token "$NB_LOCK_DOCKER" "$NB_LOCK_NAME") ||
    [[ "$owner" != "$NB_LOCK_TOKEN" ]] ||
    ! "$NB_LOCK_DOCKER" volume rm "$NB_LOCK_NAME" >/dev/null; then
    nb_project_lock_help "$NB_LOCK_NAME"
    if [[ "$status" == 0 ]]; then status=2; fi
  fi
  exit "$status"
}

# Compose removes containers and networks on down. Keep the guard independently of both.
nb_restore_gate() {
  printf '%s_restore-incomplete\n' "$1"
}

nb_restore_gate_exists() (
  volumes=$("$1" volume ls -q) || return 2
  grep -qxF "$(nb_restore_gate "$2")" <<<"$volumes"
)

nb_restore_gate_owner() {
  "$1" volume inspect -f '{{index .Labels "com.nibomo.restore.config"}}' "$(nb_restore_gate "$2")"
}

nb_incomplete_restore() {
  printf 'ERROR: restore is incomplete for %s. Keep the stack offline. See backup-and-upgrade.md for how to discard a partial restore and retry.\n' "$1" >&2
  return 2
}

nb_guard_restore() (
  docker_cmd=$1 project=$2 config_dir=$3
  case "$4" in
    config | events | exec | images | logs | port | ps | stats | top | wait) return 0 ;;
    discard-restore | down | kill | rm | stop) ;;
    *)
      if [[ -e "$config_dir/.restore-incomplete" || -L "$config_dir/.restore-incomplete" ]]; then
        nb_incomplete_restore "$config_dir"
        return $?
      fi ;;
  esac
  if nb_restore_gate_exists "$docker_cmd" "$project"; then
    case "$4" in
      discard-restore | down | kill | rm | stop)
        owner=$(nb_restore_gate_owner "$docker_cmd" "$project") || return
        here=$(cd "$config_dir" && pwd -P) || return
        if [[ "$owner" == "$here" ]]; then return 0; fi ;;
    esac
    nb_incomplete_restore "project $project"
  else
    status=$?
    if [[ "$status" -ne 1 ]]; then return "$status"; fi
  fi
)

nb_create_restore_gate() {
  local docker_cmd="$1" project="$2" config_dir="$3" here status
  if nb_restore_gate_exists "$docker_cmd" "$project"; then
    nb_incomplete_restore "project $project"
    return 2
  else
    status=$?
    if [[ "$status" -ne 1 ]]; then return "$status"; fi
  fi
  here=$(cd "$config_dir" && pwd -P) || return
  "$docker_cmd" volume create --label "com.nibomo.restore.config=$here" "$(nb_restore_gate "$project")" >/dev/null || return
  nb_require_restore_owner "$docker_cmd" "$project" "$config_dir"
}

nb_require_restore_owner() {
  local docker_cmd="$1" project="$2" config_dir="$3" owner here
  if ! owner=$(nb_restore_gate_owner "$docker_cmd" "$project"); then
    printf 'ERROR: could not read the restore guard for project %s on this endpoint.\n' "$project" >&2
    return 2
  fi
  here=$(cd "$config_dir" && pwd -P) || return
  if [[ "$owner" != "$here" ]]; then
    printf 'ERROR: project %s restore guard belongs to %s. Use the checkout or instance that created it.\n' "$project" "$owner" >&2
    return 2
  fi
}

nb_remove_restore_gate() {
  local docker_cmd="$1" project="$2" config_dir="$3" volumes gate
  gate=$(nb_restore_gate "$project")
  rm -f "${config_dir}/.restore-incomplete" || return
  "$docker_cmd" volume rm "$gate" >/dev/null || return
  volumes=$("$docker_cmd" volume ls -q) || return
  if grep -qxF "$gate" <<<"$volumes"; then
    printf 'ERROR: restore guard %s still exists on this endpoint.\n' "$gate" >&2
    return 2
  fi
}

nb_discard_restore() {
  local docker_cmd="$1" compose="$2" config_dir="$3" project="$4" volumes volume
  nb_require_restore_owner "$docker_cmd" "$project" "$config_dir" || return
  "$compose" down --volumes || return
  volumes=$("$docker_cmd" volume ls -q) || return
  for volume in pgdata objectdata; do
    if grep -qxF "${project}_${volume}" <<<"$volumes"; then
      printf 'ERROR: volume %s_%s still exists. Resolve the Docker error and retry discard-restore.\n' "$project" "$volume" >&2
      return 2
    fi
  done
  nb_remove_restore_gate "$docker_cmd" "$project" "$config_dir"
}
