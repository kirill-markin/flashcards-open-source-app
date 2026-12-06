#!/usr/bin/env bash
# The one supported way to run Docker Compose for a standalone instance. It derives the project
# name, environment file, Docker endpoint and Compose files from the instance directory, so status,
# logs, updates, backup and restore always address the same project and volumes; compose-lib.sh
# holds the binding and refusal rules.
#
#   bash sourc/infra/selfhost/compose.sh /opt/docker/containers/nibomo ps
#   bash sourc/infra/selfhost/compose.sh /opt/docker/containers/nibomo up -d --build
#
# AI: openai adds the worker profile, user-key runs in the backend, and none disables AI.
# NIBOMO_AI_PROXY_BASE_URL (with `openai`) adds compose.ai-proxy.yml: backend/worker lose egress and reach
# the proxy only through ai-relay, the one container on NIBOMO_AI_PROXY_NETWORK.
# Development mailbox: NIBOMO_DEV_MAILBOX=true adds compose.devmail.yml, refused for projects nibomo and nibomo-selfhost.
# AI off: `up` first removes this project's worker left from an earlier AI setting (compose-lib.sh).
# Network subnets: NIBOMO_COMPOSE_NETWORK_FILE=<overlay> (shell, optional) is added last.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
# shellcheck source=project-safety.sh
. "${SCRIPT_DIR}/project-safety.sh"

if [[ "${1:-}" == --checkout ]]; then
  shift
  # shellcheck source=checkout-lib.sh
  . "${SCRIPT_DIR}/checkout-lib.sh"
  nb_scrub_checkout_env
  nb_resolve_checkout_docker
  operation="${1:-}"
  case "$operation" in
    ps | logs) nb_checkout_compose "$@"; exit ;;
    up | down | discard-restore) ;;
    *) printf 'usage: compose.sh --checkout <up|down|ps|logs|discard-restore>\n' >&2; exit 2 ;;
  esac
  nb_lock_project nb_checkout_docker "$NB_CHECKOUT_PROJECT" "$operation"
  nb_guard_restore nb_checkout_docker "$NB_CHECKOUT_PROJECT" "$NB_CHECKOUT_DIR" "$operation"
  nb_check_checkout_binding nb_checkout_docker "$NB_CHECKOUT_DIR" "$NB_CHECKOUT_PROJECT"
  case "$operation" in
    up)
      [[ $# == 1 ]] || exit 2
      sh "${SCRIPT_DIR}/setup.sh" --check
      NB_CHECKOUT_PROFILES="$(sh "${SCRIPT_DIR}/setup.sh" --profiles)"
      if [[ -z "$NB_CHECKOUT_PROFILES" ]]; then
        NB_CHECKOUT_PROFILES=ai nb_checkout_compose rm --stop --force worker
      fi
      nb_checkout_compose up --build --wait --wait-timeout 180 ;;
    down)
      [[ $# == 1 || ( $# == 2 && "$2" == -v ) ]] || exit 2
      nb_checkout_compose "$@" ;;
    discard-restore)
      [[ $# == 1 ]] || exit 2
      nb_discard_restore nb_checkout_docker nb_checkout_compose "$NB_CHECKOUT_DIR" "$NB_CHECKOUT_PROJECT" ;;
  esac
  exit
fi

# shellcheck source=compose-lib.sh
. "${SCRIPT_DIR}/compose-lib.sh"
INSTANCE_DIR="${1:?usage: compose.sh <absolute-instance-dir> <docker compose arguments or discard-restore>}"
shift
operation="${1:-}"
case "$operation" in
  attach | build | config | cp | create | discard-restore | down | events | exec | images | kill | logs | \
  pause | port | ps | pull | restart | rm | run | scale | start | stats | stop | top | unpause | up | wait | watch) ;;
  *) nb_die "put a supported Compose command immediately after the instance directory" ;;
esac
for option in "${@:2}"; do
  case "$option" in
    --file | --file=* | --project-name | --project-name=* | --project-directory | --project-directory=* | \
    --env-file | --env-file=* | --profile | --profile=* | --compatibility | --compatibility=*)
      nb_die "Compose project and configuration come from the instance directory" ;;
    -f)
      [[ "$operation" == logs || "$operation" == rm ]] \
        || nb_die "Compose project and configuration come from the instance directory" ;;
    -p)
      [[ "$operation" == run ]] \
        || nb_die "Compose project and configuration come from the instance directory" ;;
    -[!-]*)
      [[ "${option#-}" != *[fp]* ]] \
        || nb_die "use separate Compose options; project and configuration come from the instance directory" ;;
  esac
done
nb_check_shell_env
nb_resolve_instance "$INSTANCE_DIR"
case "$operation" in
  config | events | images | logs | port | ps | stats | top | wait) ;;
  *) nb_lock_project nb_docker "$NB_PROJECT" "$operation" ;;
esac
nb_guard_restore nb_docker "$NB_PROJECT" "$NB_INSTANCE_DIR" "$operation"
nb_check_binding
case "$operation" in
  discard-restore)
    [[ $# == 1 ]] || nb_die "usage: compose.sh <absolute-instance-dir> discard-restore"
    nb_discard_restore nb_docker nb_compose "$NB_INSTANCE_DIR" "$NB_PROJECT" ;;
  up) nb_instance_up "$@" ;;
  *) nb_compose "$@" ;;
esac
