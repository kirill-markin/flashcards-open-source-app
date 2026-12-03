#!/usr/bin/env bash
# TEST ONLY: MCP card image acceptance (mcp-card-images-acceptance.mjs: upload, attach/list/remove, one
# operator-funded SIMULATED image job through the worker and the backend's in-process media promotion) on a FRESH
# disposable Compose project of the canonical standalone topology with the synthetic provider
# (compose.ai-test.yml, ai-test-provider.mjs). It creates one fixture account, card and two media assets.
# It never stops, kills, removes or recreates by name any service, never runs `down`, removes no volume
# or image, and reaches no real AI provider or mail server; its only mutating docker call is one
# `up -d --wait --build` of a project that has no container, volume or network yet.
#
#   bash infra/selfhost/tests/mcp-card-images-instance.sh <absolute new instance dir> <test project>
#   bash infra/selfhost/mcp-card-images-acceptance.sh <absolute-test-instance-dir> --build [--subnet-pool=<private /24>]
#
# Compose files, in compose.sh's order and then the test overlays: compose.yml, compose.ai.yml (sealed
# personal keys), compose.gateway-bind.yml, compose.devmail.yml, compose.ai-test.yml,
# compose.card-images-test.yml (auth off `egress`), with `--profile ai` (the worker). Never
# compose.ai-proxy.yml or compose.ai-user-key.yml. No other Compose file is accepted;
# --subnet-pool (hosts whose default Docker address pools are exhausted) is the only network input: one
# aligned private IPv4 /24 that overlaps no existing Docker network; each rendered network gets the next
# /28 in sorted key order, written by this harness as a subnets-only overlay and re-rendered and checked
# before `up`. --build is required; images Compose names by default (<project>-<service>) and the
# provider's nibomo-selfhost-ai-test-provider:<tag> (a fresh test-<project>-<random> tag this run
# generates) must not exist yet, so no image already on the host is reused. Docker is pinned to the
# local Unix socket NIBOMO_DOCKER_HOST (default unix:///var/run/docker.sock), which must also be the
# active context's endpoint (asked of the CLI; no Docker config or credential file is read here).
#
# The instance .env (tests/mcp-card-images-instance.sh writes one) may hold only the keys below, each
# at most once as a plain KEY=value of [A-Za-z0-9_./:?=@,+-] (no quotes, $, spaces or #, so what is
# checked is exactly what Compose reads), and must pass `setup.sh --check <instance>`:
#   NIBOMO_COMPOSE_PROJECT  a test project (not nibomo, nibomo-selfhost or nibomo-selfhost-smoke) that does not exist yet
#   NIBOMO_INSTANCE_DIR/ID  this directory / setup.sh's id;  NIBOMO_DOCKER_HOST optional
#   NIBOMO_BASE_DOMAIN      <name>.localhost (Caddy's internal CA: no ACME request leaves the gateway)
#   NIBOMO_GATEWAY_BIND=127.0.0.1, NIBOMO_GATEWAY_HTTP_PORT / NIBOMO_GATEWAY_PORT: distinct ports 1024-65535
#   NIBOMO_DEV_MAILBOX=true, SMTP_URL=smtp://mailpit:1025/?requireTLS=false (the captured mailbox),
#   SMTP_FROM=<x>@<synthetic domain>, LOCAL_AUTH_ALLOWED_EMAILS empty, LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS
#   exactly one synthetic .internal/.home.arpa domain (auth refuses reserved email domains at
#   send-code), AUTH_IDENTITY_PROVIDER empty or local, ADMIN_EMAILS empty
#   NIBOMO_AI_PROVIDER=openai, NIBOMO_AI_PERSONAL_KEYS=sealed, NIBOMO_MCP_CARD_IMAGES_ENABLED=true and
#   OPENAI_API_KEY=sk-nibomo-test-operator-<uuid> (card image jobs are operator-funded only)
#   optional: OPENAI_MODEL, NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES, NIBOMO_CARD_IMAGE_{DAILY,MONTHLY}_GENERATION_LIMIT
# Anything else (OPENAI_BASE_URL, PUBLIC_SITE_BASE_URL, NIBOMO_AI_PROXY_*, NIBOMO_DEVMAIL_UI_PORT,
# COMPOSE_*, ...) is refused. The instance directory, .env, secrets/ and each secret must be real files,
# not symlinks, and no NIBOMO_/COMPOSE_/DOCKER_/AI_TEST_/CARD_IMAGES_TEST_ variable may be set in the
# calling environment; docker and node run with a scrubbed environment. Static checks run before any
# docker call; then read-only listings prove the project and its images are fresh and the rendered
# config (`compose config`, mcp-card-images-acceptance.mjs --check-rendered-config) has exactly the
# canonical services, every service but gateway and mailpit on internal project networks only, those
# two on `edge` with loopback ports only, secrets from this instance, read-only checkout script binds
# only, backend/worker pointed at the synthetic provider, and auth's mail pinned to mailpit, before
# `up`. The operator key is read only to check its form and hash it for the provider, never printed.
# Requires docker compose, sha256sum, od and node >= 22.2 on the host.
set -euo pipefail

refuse() { echo "REFUSED: $*" >&2; exit 2; }
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
INSTANCE_DIR="${1:?usage: mcp-card-images-acceptance.sh <absolute-test-instance-dir> --build [--subnet-pool=<private /24>]}"
shift
BUILD=()
SUBNET_POOL=""
for arg in "$@"; do
  case "$arg" in
    --build) BUILD=(--build) ;;
    --subnet-pool=*)
      SUBNET_POOL="${arg#--subnet-pool=}"
      [[ "$SUBNET_POOL" =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.0/24$ ]] || refuse "--subnet-pool must be an aligned IPv4 /24 (a.b.c.0/24)"
      ;;
    --fixture-compose=*) refuse "--fixture-compose is not supported: only the repository's project-owned networks are used" ;;
    *) refuse "unknown argument ${arg}" ;;
  esac
done
[[ ${#BUILD[@]} -eq 1 ]] || refuse "--build is required: the fresh test images must be built, never pulled or reused"

# Compose interpolation prefers the process environment over --env-file, and DOCKER_* can point the
# CLI at another daemon: refuse instead of silently overriding the checked .env.
for name in $(compgen -e); do
  [[ ! "$name" =~ ^(NIBOMO_|COMPOSE_|DOCKER_|AI_TEST_|CARD_IMAGES_TEST_) ]] \
    || refuse "${name} is set in the environment; unset it (the instance .env is the only input)"
done

[[ "$INSTANCE_DIR" == /* && "$INSTANCE_DIR" =~ ^[A-Za-z0-9/._-]+$ && "$INSTANCE_DIR" != *..* && "$INSTANCE_DIR" != *//* ]] \
  || refuse "instance directory must be an absolute path of letters, digits, / . _ -"
[[ -d "$INSTANCE_DIR" && ! -L "$INSTANCE_DIR" && "$(cd "$INSTANCE_DIR" && pwd -P)" == "$INSTANCE_DIR" ]] \
  || refuse "instance directory must be a real directory path with no symlink component"
ENV_FILE="${INSTANCE_DIR}/.env"
real_file() { [[ -f "$1" && ! -L "$1" ]] || refuse "${1} must be a regular file, not a symlink"; }
real_file "$ENV_FILE"
[[ -d "${INSTANCE_DIR}/secrets" && ! -L "${INSTANCE_DIR}/secrets" ]] || refuse "secrets/ must be a real directory, not a symlink"
for secret in "${INSTANCE_DIR}"/secrets/*; do
  [[ -e "$secret" || -L "$secret" ]] || continue
  real_file "$secret"
done
FILES=(compose.yml compose.ai.yml compose.gateway-bind.yml compose.devmail.yml compose.ai-test.yml compose.card-images-test.yml)
for file in "${FILES[@]}" setup.sh mcp-card-images-acceptance.mjs; do
  real_file "${SCRIPT_DIR}/${file}"
done

# One plain KEY=value per line from the allowlist, no duplicate key, and values Compose reads verbatim.
ALLOWED_KEYS='NIBOMO_COMPOSE_PROJECT|NIBOMO_INSTANCE_DIR|NIBOMO_INSTANCE_ID|NIBOMO_DOCKER_HOST|NIBOMO_BASE_DOMAIN'
ALLOWED_KEYS+='|NIBOMO_GATEWAY_BIND|NIBOMO_GATEWAY_HTTP_PORT|NIBOMO_GATEWAY_PORT|NIBOMO_DEV_MAILBOX|SMTP_URL|SMTP_FROM'
ALLOWED_KEYS+='|LOCAL_AUTH_ALLOWED_EMAILS|LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS|AUTH_IDENTITY_PROVIDER|ADMIN_EMAILS'
ALLOWED_KEYS+='|NIBOMO_AI_PROVIDER|NIBOMO_AI_PERSONAL_KEYS|NIBOMO_MCP_CARD_IMAGES_ENABLED|OPENAI_API_KEY|OPENAI_MODEL'
ALLOWED_KEYS+='|NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES|NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT|NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT'
! grep -qvE '^([A-Z][A-Z0-9_]*=[A-Za-z0-9_./:?=@,+-]*|#.*)?$' "$ENV_FILE" \
  || refuse ".env has a line that is not KEY=value (value of [A-Za-z0-9_./:?=@,+-] only), a comment or blank"
unknown="$(grep -E '^[A-Z]' "$ENV_FILE" | cut -d= -f1 | grep -vxE "$ALLOWED_KEYS" | head -n 1 || true)"
[[ -z "$unknown" ]] || refuse ".env sets ${unknown}, which this harness does not accept"
[[ -z "$(grep -E '^[A-Z]' "$ENV_FILE" | cut -d= -f1 | sort | uniq -d)" ]] || refuse ".env sets a key more than once"
get() { grep -E "^$1=" "$ENV_FILE" | cut -d= -f2- || true; }
synthetic_domain() { [[ ${#1} -le 253 && "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+(internal|home\.arpa)$ ]]; }
port_ok() { [[ "$1" =~ ^[1-9][0-9]{3,4}$ && "$1" -ge 1024 && "$1" -le 65535 ]]; }

PROJECT="$(get NIBOMO_COMPOSE_PROJECT)"
[[ "$PROJECT" =~ ^[a-z0-9][a-z0-9_-]{0,40}$ && "$PROJECT" != nibomo && "$PROJECT" != nibomo-selfhost && "$PROJECT" != nibomo-selfhost-smoke ]] \
  || refuse "NIBOMO_COMPOSE_PROJECT must be a test project (at most 41 characters), not nibomo, nibomo-selfhost or nibomo-selfhost-smoke"
DOCKER_ENDPOINT="$(get NIBOMO_DOCKER_HOST)"; DOCKER_ENDPOINT="${DOCKER_ENDPOINT:-unix:///var/run/docker.sock}"
SOCKET="${DOCKER_ENDPOINT#unix://}"
[[ "$DOCKER_ENDPOINT" == unix:///* && "$SOCKET" =~ ^/[A-Za-z0-9/._-]+$ && "$SOCKET" != *..* && "$SOCKET" != *//* ]] \
  || refuse "NIBOMO_DOCKER_HOST must be a local unix:///<path> socket"
[[ -S "$SOCKET" && ! -L "$SOCKET" ]] || refuse "the Docker endpoint ${SOCKET} is not a local Unix socket"
[[ "$(get NIBOMO_INSTANCE_DIR)" == "$INSTANCE_DIR" ]] || refuse "NIBOMO_INSTANCE_DIR does not match ${INSTANCE_DIR}"
[[ "$(get NIBOMO_DEV_MAILBOX)" == true ]] || refuse "NIBOMO_DEV_MAILBOX=true is required (disposable test instance)"
[[ "$(get NIBOMO_GATEWAY_BIND)" == 127.0.0.1 ]] || refuse "NIBOMO_GATEWAY_BIND=127.0.0.1 is required: the gateway must bind loopback only"
HTTP_PORT="$(get NIBOMO_GATEWAY_HTTP_PORT)"; HTTPS_PORT="$(get NIBOMO_GATEWAY_PORT)"
MAILBOX_PORT=18025 # compose.devmail.yml's default; NIBOMO_DEVMAIL_UI_PORT is not accepted
if ! { port_ok "$HTTP_PORT" && port_ok "$HTTPS_PORT" && [[ "$HTTP_PORT" != "$HTTPS_PORT" && "$HTTP_PORT" != "$MAILBOX_PORT" && "$HTTPS_PORT" != "$MAILBOX_PORT" ]]; }; then
  refuse "NIBOMO_GATEWAY_HTTP_PORT and NIBOMO_GATEWAY_PORT must be distinct ports 1024-65535 (not ${MAILBOX_PORT}, the mailbox)"
fi
BASE_DOMAIN="$(get NIBOMO_BASE_DOMAIN)"
[[ ${#BASE_DOMAIN} -le 200 && "$BASE_DOMAIN" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+localhost$ ]] \
  || refuse "NIBOMO_BASE_DOMAIN must be <name>.localhost (the gateway then uses its internal CA and requests no public certificate)"
# Sign-in mail: auth refuses reserved email domains at send-code, so the one allowlisted domain is a
# non-delegated special-use name (.internal / .home.arpa; same pattern as the .mjs SYNTHETIC_MAIL_DOMAIN),
# and every code goes to the overlay's mailpit (plaintext, no login, no other host).
EMAIL_DOMAIN="$(get LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS)"
synthetic_domain "$EMAIL_DOMAIN" \
  || refuse "LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS must be exactly one synthetic .internal or .home.arpa domain (auth refuses reserved .test/.example/... email domains)"
[[ -z "$(get LOCAL_AUTH_ALLOWED_EMAILS)" ]] || refuse "LOCAL_AUTH_ALLOWED_EMAILS must be empty: only the synthetic domain may sign in"
[[ "$(get SMTP_URL)" == "smtp://mailpit:1025/?requireTLS=false" ]] \
  || refuse "SMTP_URL must be exactly smtp://mailpit:1025/?requireTLS=false (the captured mailbox; no login, no other host)"
SMTP_FROM="$(get SMTP_FROM)"
if ! { [[ "$SMTP_FROM" =~ ^[a-z0-9._+-]+@(.+)$ ]] && synthetic_domain "${BASH_REMATCH[1]}"; }; then
  refuse "SMTP_FROM must be an address at a synthetic .internal or .home.arpa domain"
fi
[[ "$(get AUTH_IDENTITY_PROVIDER)" == "" || "$(get AUTH_IDENTITY_PROVIDER)" == local ]] || refuse "AUTH_IDENTITY_PROVIDER must be empty or local"
[[ -z "$(get ADMIN_EMAILS)" ]] || refuse "ADMIN_EMAILS must be empty: no address is granted admin"
[[ "$(get NIBOMO_MCP_CARD_IMAGES_ENABLED)" == true ]] || refuse "NIBOMO_MCP_CARD_IMAGES_ENABLED=true is required"
[[ "$(get NIBOMO_AI_PROVIDER)" == openai ]] || refuse "NIBOMO_AI_PROVIDER=openai is required: card image jobs are operator-funded only"
[[ "$(get NIBOMO_AI_PERSONAL_KEYS)" == sealed ]] || refuse "NIBOMO_AI_PERSONAL_KEYS=sealed is required with operator funding"
real_file "${INSTANCE_DIR}/secrets/chat_credential_key"
[[ -s "${INSTANCE_DIR}/secrets/chat_credential_key" ]] || refuse "secrets/chat_credential_key is empty (run setup.sh)"
# The key is read only to check it is synthetic and hash it for the provider; it is never printed.
OPERATOR_KEY="$(get OPENAI_API_KEY)"
[[ "$OPERATOR_KEY" =~ ^sk-nibomo-test-operator-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] \
  || refuse "OPENAI_API_KEY must be a synthetic sk-nibomo-test-operator-<uuid> key"
OPERATOR_KEY_SHA256="$(printf '%s' "$OPERATOR_KEY" | sha256sum | cut -d' ' -f1)"
unset OPERATOR_KEY

# A fresh tag for the explicitly named test image; Compose's default names cover the others.
IMAGE_TAG="test-${PROJECT}-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
[[ "$IMAGE_TAG" =~ ^test-${PROJECT}-[0-9a-f]{16}$ ]] || refuse "could not generate a fresh image tag"

base_env=(env -i "PATH=${PATH}" "HOME=${HOME:-/nonexistent}")
# The repository's own validator of the same .env (no Docker); its messages name settings, not values.
"${base_env[@]}" sh "${SCRIPT_DIR}/setup.sh" --check "$INSTANCE_DIR" >&2 || refuse "setup.sh --check ${INSTANCE_DIR} failed (see above)"

compose=(compose -p "$PROJECT" --env-file "$ENV_FILE")
for file in "${FILES[@]}"; do compose+=(-f "${SCRIPT_DIR}/${file}"); done
compose+=(--profile ai)
# Scrubbed environment for docker and the .mjs: only PATH/HOME, the pinned local endpoint, the fresh
# image tag and the two values compose.ai-test.yml interpolates (funding and the key's hash, never the key).
clean_env=("${base_env[@]}" "DOCKER_HOST=${DOCKER_ENDPOINT}" "NIBOMO_IMAGE_TAG=${IMAGE_TAG}" AI_TEST_FUNDING=operator
  "AI_TEST_OPERATOR_KEY_SHA256=${OPERATOR_KEY_SHA256}")
dk() { "${clean_env[@]}" docker "$@"; }
echo "project ${PROJECT}, image tag ${IMAGE_TAG}"

# The active context must be the same local socket (the CLI reports only its endpoint; a context that
# points at another daemon is refused instead of silently overridden by the pin above).
ACTIVE_ENDPOINT="$("${base_env[@]}" docker context inspect --format '{{.Endpoints.docker.Host}}')" \
  || refuse "could not inspect the active Docker context"
[[ "$ACTIVE_ENDPOINT" == "$DOCKER_ENDPOINT" ]] \
  || refuse "the active Docker context endpoint is not ${DOCKER_ENDPOINT}; switch to the local disposable daemon's context"

# Fresh project: no container, volume or network labelled with, or named after, the project. Listings
# are read-only; a failed listing refuses rather than passing as empty.
for kind in container volume network; do
  case "$kind" in
    container) listing="$(dk ps -a --format '{{.Names}}	{{.Label "com.docker.compose.project"}}')" || refuse "could not list containers" ;;
    *) listing="$(dk "$kind" ls --format '{{.Name}}	{{.Label "com.docker.compose.project"}}')" || refuse "could not list ${kind}s" ;;
  esac
  while IFS=$'\t' read -r name label; do
    [[ -z "$name" ]] && continue
    [[ "$label" != "$PROJECT" && "$name" != "${PROJECT}_"* && "$name" != "${PROJECT}-"* ]] \
      || refuse "project ${PROJECT} already has ${kind} ${name}: use a fresh NIBOMO_COMPOSE_PROJECT (this harness removes nothing)"
  done <<< "$listing"
done

# The rendered config (all files, the .env, the profile) must be the canonical confined topology; checked
# in memory, never printed (it holds environment values). Prints the exact app image names.
MJS="${SCRIPT_DIR}/mcp-card-images-acceptance.mjs"
check_render() { # [subnet plan JSON]
  dk "${compose[@]}" config --format json | "${clean_env[@]}" node "$MJS" --check-rendered-config "$PROJECT" "$IMAGE_TAG" "$EMAIL_DOMAIN" \
    "$INSTANCE_DIR" "$HTTP_PORT" "$HTTPS_PORT" "$@"
}
APP_IMAGES="$(check_render)" || refuse "the rendered Compose config is not the confined test topology (see above)"

if [[ -n "$SUBNET_POOL" ]]; then
  # Every existing Docker network's subnets (read-only), so the pool cannot collide with any of them.
  network_ids="$(dk network ls -q)" || refuse "could not list networks"
  existing=""
  if [[ -n "$network_ids" ]]; then
    # shellcheck disable=SC2086,SC2016  # word-split ids; a Go template, not shell
    existing="$(dk network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' $network_ids)" || refuse "could not inspect networks"
  fi
  # shellcheck disable=SC2086  # one argument per existing subnet
  PLAN="$(dk "${compose[@]}" config --format json | "${clean_env[@]}" node "$MJS" --plan-subnets "$SUBNET_POOL" $existing)" \
    || refuse "--subnet-pool ${SUBNET_POOL} is not usable (see above)"
  OVERLAY_DIR="$(mktemp -d)"
  OVERLAY="${OVERLAY_DIR}/subnets.yml"
  (umask 077 && "${clean_env[@]}" node "$MJS" --subnet-overlay "$PLAN" > "$OVERLAY") || refuse "could not write the subnet overlay"
  [[ -f "$OVERLAY" && ! -L "$OVERLAY" ]] || refuse "the subnet overlay must be a regular file"
  compose=("${compose[@]:0:${#compose[@]}-2}" -f "$OVERLAY" --profile ai) # last file, before the profile
  echo "subnets (overlay ${OVERLAY}): ${PLAN}"
  # Re-render with the overlay: still confined, and each network has exactly its planned subnet.
  APP_IMAGES="$(check_render "$PLAN")" || refuse "the rendered Compose config with the subnet overlay is not confined (see above)"
fi

# No app image of this run may exist yet (any tag of a default-named one), so --build produces every
# app image and nothing already on the host is reused.
[[ -n "$APP_IMAGES" ]] || refuse "the rendered config builds no app image"
while IFS= read -r image; do
  [[ "$image" =~ ^(nibomo-selfhost-[a-z0-9-]+:${IMAGE_TAG}|${PROJECT}-[a-z0-9-]+)$ ]] || refuse "unexpected app image ${image}"
  found="$(dk image ls --format '{{.Repository}}:{{.Tag}}' --filter "reference=${image}")" || refuse "could not list image ${image}"
  [[ -z "$found" ]] || refuse "app image ${image} already exists: use a fresh NIBOMO_COMPOSE_PROJECT (this harness removes nothing)"
done <<< "$APP_IMAGES"

dk "${compose[@]}" up -d --wait --wait-timeout 600 "${BUILD[@]}"

# After start: each running confined container is attached only to internal networks of this project;
# gateway and mailpit additionally only to <project>_edge.
for service in auth backend worker ai-test-provider postgres objectstore gateway mailpit; do
  container="$(dk "${compose[@]}" ps -q "$service")"
  [[ "$container" =~ ^[0-9a-f]{12,64}$ ]] || { echo "FAIL: no single ${service} container" >&2; exit 1; }
  # shellcheck disable=SC2016  # a Go template, not shell
  networks="$(dk inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$container")"
  for network in $networks; do
    [[ "$network" == "${PROJECT}_"* ]] || { echo "FAIL: ${service} is attached to ${network}, not a ${PROJECT} network" >&2; exit 1; }
    [[ "$network" == "${PROJECT}_edge" && ( "$service" == gateway || "$service" == mailpit ) ]] && continue
    [[ "$(dk network inspect -f '{{.Internal}}' "$network")" == true ]] \
      || { echo "FAIL: ${service} is attached to ${network}, which is not internal" >&2; exit 1; }
  done
  echo "${service} networks: ${networks}"
done

# Volumes: every volume labelled with the project is named <project>_<key>, and Postgres and RustFS
# mount exactly the project's own pgdata/objectdata (the RustFS oracle reads that volume).
volumes="$(dk volume ls --filter "label=com.docker.compose.project=${PROJECT}" --format '{{.Name}}	{{.Label "com.docker.compose.volume"}}')" \
  || { echo "FAIL: could not list project volumes" >&2; exit 1; }
while IFS=$'\t' read -r name key; do
  [[ -n "$name" ]] || continue
  [[ -n "$key" && "$name" == "${PROJECT}_${key}" ]] || { echo "FAIL: volume ${name} is labelled ${PROJECT} but not named ${PROJECT}_<key>" >&2; exit 1; }
done <<< "$volumes"
for pair in postgres:/var/lib/postgresql:pgdata objectstore:/data:objectdata; do
  IFS=: read -r service dest key <<< "$pair"
  container="$(dk "${compose[@]}" ps -q "$service")"
  # shellcheck disable=SC2016  # a Go template, not shell
  mount="$(dk inspect -f '{{range .Mounts}}{{if eq .Destination "'"$dest"'"}}{{.Type}} {{.Name}}{{end}}{{end}}' "$container")"
  [[ "$mount" == "volume ${PROJECT}_${key}" ]] || { echo "FAIL: ${service} ${dest} is not the project volume ${PROJECT}_${key}" >&2; exit 1; }
  echo "${service} ${dest}: volume ${PROJECT}_${key}"
done

compose_json="$(printf '"%s",' "${compose[@]}")"
exec "${clean_env[@]}" \
  CARD_IMAGES_TEST_COMPOSE="[${compose_json%,}]" \
  CARD_IMAGES_TEST_GATEWAY="https://127.0.0.1:${HTTPS_PORT}" \
  CARD_IMAGES_TEST_BASE_DOMAIN="$BASE_DOMAIN" \
  CARD_IMAGES_TEST_MAILBOX="http://127.0.0.1:${MAILBOX_PORT}" \
  CARD_IMAGES_TEST_EMAIL_DOMAIN="$EMAIL_DOMAIN" \
  CARD_IMAGES_TEST_OPERATOR_KEY_SHA256="$OPERATOR_KEY_SHA256" \
  node "$MJS"
