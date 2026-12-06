#!/usr/bin/env bash
# The one supported way to run Docker Compose for a standalone instance. It derives the project
# name, environment file, Docker endpoint and Compose files from the instance directory, so status,
# logs, updates, backup and restore always address the same project and volumes; compose-lib.sh
# holds the binding and refusal rules.
#
#   bash sourc/infra/selfhost/compose.sh /opt/docker/containers/nibomo ps
#   bash sourc/infra/selfhost/compose.sh /opt/docker/containers/nibomo up -d --build
#
# AI: NIBOMO_AI_PROVIDER=openai adds the `ai` profile (worker) and requires OPENAI_API_KEY in the .env
# (NIBOMO_AI_PERSONAL_KEYS=sealed adds compose.ai.yml); user-key adds compose.ai.yml + compose.ai-user-key.yml;
# `none` (default) leaves chat unavailable with a clear error.
# NIBOMO_AI_PROXY_BASE_URL (with `openai`) adds compose.ai-proxy.yml: backend/worker lose egress and reach
# the proxy only through ai-relay, the one container on NIBOMO_AI_PROXY_NETWORK.
# Development mailbox: NIBOMO_DEV_MAILBOX=true adds compose.devmail.yml, refused for projects nibomo and nibomo-selfhost.
# AI off: `up` first removes this project's worker left from an earlier AI setting (compose-lib.sh).
# Network subnets: NIBOMO_COMPOSE_NETWORK_FILE=<overlay> (shell, optional) is added last.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=compose-lib.sh
. "${SCRIPT_DIR}/compose-lib.sh"

INSTANCE_DIR="${1:?usage: compose.sh <absolute-instance-dir> <docker compose arguments...>}"
shift
nb_check_shell_env
nb_resolve_instance "$INSTANCE_DIR"
if [[ -e "${NB_INSTANCE_DIR}/.restore-incomplete" || -L "${NB_INSTANCE_DIR}/.restore-incomplete" ]]; then
  case "${1:-}" in
    config | down | events | exec | images | kill | logs | port | ps | rm | stop | top) ;;
    *)
      nb_die "restore is incomplete for ${NB_INSTANCE_DIR}. Inspect with ps or logs. To discard the partial restore, run down --volumes before retrying in a fresh instance directory."
      ;;
  esac
fi
nb_check_binding
if [[ "${1:-}" == up ]]; then nb_remove_inactive_worker; fi
nb_compose "$@"
