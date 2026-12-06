#!/usr/bin/env bash
# Synthetic AI acceptance on a disposable instance.
#   infra/selfhost/ai-acceptance.sh /absolute/fixture --build --allow-worker-stop
# Prepare it with setup.sh and configure a dedicated NIBOMO_COMPOSE_PROJECT, NIBOMO_DEV_MAILBOX=true,
# SMTP_URL=smtp://mailpit:1025/?requireTLS=false, a *.localhost base domain,
# NIBOMO_GATEWAY_BIND=127.0.0.1 and a domain in LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS.
# Run once with NIBOMO_AI_PROVIDER=openai and OPENAI_API_KEY=sk-nibomo-test-operator-<uuid> in .env,
# and once with NIBOMO_AI_PROVIDER=user-key and an empty or omitted OPENAI_API_KEY in another project.
# --allow-worker-stop also allows a backend restart in either mode.
# --fixture-compose is an alias for NIBOMO_COMPOSE_NETWORK_FILE (private subnet assignments only).
# Each run creates and removes its own fixture project, including its volumes.
# Requires Bash 4+, Docker Compose, sha256sum and Node.js 22+.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
# shellcheck source=compose-lib.sh
. "${SCRIPT_DIR}/compose-lib.sh"

INSTANCE_DIR="${1:?usage: ai-acceptance.sh <absolute-test-instance-dir> [--build] [--allow-worker-stop] [--card-images] [--fixture-compose=<absolute-file>]}"
shift
BUILD=()
ALLOW_WORKER_STOP=no
SCENARIO=ai-acceptance.mjs
for arg in "$@"; do
  case "$arg" in
    --build) BUILD=(--build) ;;
    --allow-worker-stop) ALLOW_WORKER_STOP=yes ;;
    --card-images) SCENARIO=mcp-card-images-acceptance.mjs ;;
    --fixture-compose=/*)
      [[ -z "${NIBOMO_COMPOSE_NETWORK_FILE:-}" ]] || nb_die "specify only one Compose network file"
      NIBOMO_COMPOSE_NETWORK_FILE="${arg#--fixture-compose=}"
      ;;
    *) nb_die "unknown argument ${arg}" ;;
  esac
done

nb_check_shell_env
nb_safe_abs_path "$INSTANCE_DIR" || nb_die "fixture directory must be an absolute instance path"
INSTANCE_DIR="${INSTANCE_DIR%/}"
[[ -f "${INSTANCE_DIR}/.env" && ! -L "${INSTANCE_DIR}/.env" ]] || nb_die "run setup.sh for the fixture first"
SOURCE_INSTANCE="$INSTANCE_DIR"
INSTANCE_DIR="$(cd "$INSTANCE_DIR" && pwd -P)"
nb_safe_abs_path "$INSTANCE_DIR" || nb_die "resolved fixture directory must be an absolute instance path"

umask 077
SNAPSHOT="$(mktemp -d /tmp/nibomo-ai-acceptance.XXXXXXXX)"
SNAPSHOT="$(cd "$SNAPSHOT" && pwd -P)"
STARTED=no
cleanup() {
  local status=$?
  if [[ "$STARTED" == yes ]]; then
    if ! "$BASH" "${SNAPSHOT}/down.sh" > "${SNAPSHOT}/down.log" 2>&1; then
      printf 'ERROR: teardown for %s failed. Private diagnostic log: %s\n' "$NB_PROJECT" "${SNAPSHOT}/down.log" >&2
      printf 'Retry cleanup with: %q %q > %q 2>&1\n' "$BASH" "${SNAPSHOT}/down.sh" "${SNAPSHOT}/down.log" >&2
      exit 1
    fi
  else
    rm -rf -- "$SNAPSHOT"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Compose applies its own environment settings even with -p and -f. Keep those knobs out of the
# private copy. Unquote simple literals so the shell selector and Compose read the same values.
awk -v source="$SOURCE_INSTANCE" -v instance="$SNAPSHOT" '
  /^[[:space:]]*(#|$)/ { print; next }
  !/^[A-Z][A-Z0-9_]*=/ || /^(COMPOSE_|DOCKER_)/ {
    print "unsupported fixture .env setting on line " NR > "/dev/stderr"
    exit 2
  }
  {
    equals = index($0, "=")
    key = substr($0, 1, equals - 1)
    value = substr($0, equals + 1)
    quote = substr(value, 1, 1)
    literal = substr(value, 2, length(value) - 2)
    if (length(value) >= 2 && (quote == "\"" || quote == sprintf("%c", 39)) &&
        substr(value, length(value), 1) == quote && literal ~ /^[A-Za-z0-9_.:\/?,=-]*$/)
      value = literal
    if (key == "NIBOMO_INSTANCE_DIR") {
      if (value != source) {
        print "NIBOMO_INSTANCE_DIR must match the fixture directory" > "/dev/stderr"
        exit 2
      }
      value = instance
    }
    print key "=" value
  }
' "${INSTANCE_DIR}/.env" > "${SNAPSHOT}/.env"
ln -s "${INSTANCE_DIR}/secrets" "${SNAPSHOT}/secrets"
if [[ -n "${NIBOMO_COMPOSE_NETWORK_FILE:-}" ]]; then
  nb_load_network_file "$NIBOMO_COMPOSE_NETWORK_FILE" "$INSTANCE_DIR"
  cp "$NIBOMO_COMPOSE_NETWORK_FILE" "${SNAPSHOT}/networks.yml"
  NIBOMO_COMPOSE_NETWORK_FILE="${SNAPSHOT}/networks.yml"
fi

nb_resolve_instance "$SNAPSHOT"
get() { nb_env_get "$NB_ENV_FILE" "$1"; }
[[ "$(get NIBOMO_DEV_MAILBOX)" == true ]] || nb_die "NIBOMO_DEV_MAILBOX=true is required"
[[ "$(get NIBOMO_GATEWAY_BIND)" == 127.0.0.1 ]] || nb_die "NIBOMO_GATEWAY_BIND=127.0.0.1 is required"
IDENTITY_PROVIDER="$(get AUTH_IDENTITY_PROVIDER)"
[[ -z "$IDENTITY_PROVIDER" || "$IDENTITY_PROVIDER" == local ]] || nb_die "local sign-in is required"
[[ "$(get SMTP_URL)" == 'smtp://mailpit:1025/?requireTLS=false' ]] || nb_die "configure SMTP_URL for the local Mailpit fixture"
[[ -z "$NB_AI_PROXY_BASE_URL" ]] || nb_die "NIBOMO_AI_PROXY_BASE_URL must be empty for the synthetic provider"
BASE_DOMAIN="$(get NIBOMO_BASE_DOMAIN)"
[[ "$BASE_DOMAIN" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+localhost$ ]] || nb_die "NIBOMO_BASE_DOMAIN must be under .localhost"
EMAIL_DOMAINS="$(get LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS)"
read -r EMAIL_DOMAIN <<< "${EMAIL_DOMAINS%%,*}"
[[ "$EMAIL_DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z0-9-]+$ ]] || nb_die "LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS must list a fixture domain"

OPERATOR_KEY="$(get OPENAI_API_KEY)"
PROFILE=()
WORKER=()
case "$(get NIBOMO_AI_PROVIDER)" in
  openai)
    [[ "$OPERATOR_KEY" =~ ^sk-nibomo-test-operator-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] \
      || nb_die "OPENAI_API_KEY must be a synthetic sk-nibomo-test-operator-<uuid> key"
    FUNDING=operator
    OPERATOR_KEY_SHA256="$(printf '%s' "$OPERATOR_KEY" | sha256sum | cut -d' ' -f1)"
    PROFILE=(--profile ai)
    WORKER=(worker)
    ;;
  user-key)
    [[ -z "$OPERATOR_KEY" ]] || nb_die "user-key funding requires an empty OPENAI_API_KEY"
    FUNDING=user-key
    OPERATOR_KEY_SHA256=none
    ;;
  *) nb_die "NIBOMO_AI_PROVIDER must be openai or user-key" ;;
esac

if [[ "$SCENARIO" == mcp-card-images-acceptance.mjs ]]; then
  [[ "$FUNDING" == operator ]] || nb_die "the image acceptance fixture needs a synthetic operator key"
  [[ "$(get NIBOMO_MCP_CARD_IMAGES_ENABLED)" == true ]] || nb_die "NIBOMO_MCP_CARD_IMAGES_ENABLED=true is required"
  [[ "$EMAIL_DOMAIN" == *.internal || "$EMAIL_DOMAIN" == *.home.arpa ]] || nb_die "use a synthetic sign-in domain"
fi

# Different invocations cannot use the same project's containers or volumes, even for one instance.
fixture_digest="$(printf '%s\0%s\0%s\0' "$INSTANCE_DIR" "$NB_PROJECT" "$SNAPSHOT" | sha256sum)"
NB_PROJECT="nibomo-ai-fixture-${fixture_digest:0:24}"
# Keep the production-selected overlays, and test BYOK without the shared worker. Compose resolves
# build contexts and bind mounts relative to the original project directory for all copied files.
IFS=, read -r -a source_files <<< "$NB_CONFIG_FILES"
NB_COMPOSE_ARGS=(-p "$NB_PROJECT" --env-file "$NB_ENV_FILE" --project-directory "$SCRIPT_DIR" "${PROFILE[@]}")
fixture_files=()
for file in "${source_files[@]}" "${SCRIPT_DIR}/compose.ai-test.yml"; do
  copy="${SNAPSHOT}/${file##*/}"
  [[ "$file" == "$copy" ]] || cp "$file" "$copy"
  fixture_files+=("$copy")
  NB_COMPOSE_ARGS+=(-f "$copy")
done
NB_CONFIG_FILES="$(IFS=,; printf '%s' "${fixture_files[*]}")"
chmod 0400 "$NB_ENV_FILE" "${fixture_files[@]}"
NB_COMPOSE_ENV+=("AI_TEST_FUNDING=$FUNDING" "AI_TEST_OPERATOR_KEY_SHA256=$OPERATOR_KEY_SHA256"
  "AI_TEST_INSTANCE_DIR=$INSTANCE_DIR" "NIBOMO_INSTANCE_DIR=$INSTANCE_DIR" "NIBOMO_COMPOSE_PROJECT=$NB_PROJECT"
  "NIBOMO_GATEWAY_BIND=127.0.0.1" "NIBOMO_BASE_DOMAIN=$BASE_DOMAIN" "OPENAI_API_KEY=$OPERATOR_KEY"
  "SMTP_URL=smtp://mailpit:1025/?requireTLS=false" "AUTH_IDENTITY_PROVIDER=local" "PUBLIC_SITE_BASE_URL=")
nb_check_binding
if [[ "$FUNDING" == user-key ]]; then
  workers="$(nb_docker ps -aq --filter "label=com.docker.compose.project=${NB_PROJECT}" \
    --filter "label=com.docker.compose.service=worker")"
  [[ -z "$workers" ]] || nb_die "user-key funding requires a fixture project with no worker container"
fi

# Check by rendered name even when an existing volume has no Compose labels at all.
# shellcheck disable=SC2016
volumes="$(nb_compose config --format json | node -e '
  const config = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const [project, instance, funding] = process.argv.slice(1);
  if (config.name !== project) throw new Error("expected the dedicated fixture project");
  for (const [service, model] of Object.entries(config.services)) {
    if (model.privileged || model.network_mode || model.pid || model.ipc || model.cap_add?.length
        || model.devices?.length || model.volumes?.some((mount) => mount.type === "bind"
          && (!mount.read_only || mount.source.endsWith(".sock")))) {
      throw new Error(`${service} has unexpected host access`);
    }
    if (model.ports?.length && !["gateway", "mailpit"].includes(service)) {
      throw new Error(`${service} must stay off published ports`);
    }
  }
  const callers = funding === "operator" ? ["backend", "worker"] : ["backend"];
  for (const service of ["auth", "ai-test-provider", ...callers]) {
    const model = config.services[service];
    if (!model || !Object.keys(model.networks ?? {}).length
        || Object.keys(model.networks).some((name) => !config.networks[name]?.internal
          || config.networks[name]?.external)) {
      throw new Error(`${service} must use private fixture networks`);
    }
    if (callers.includes(service) && model.environment.OPENAI_BASE_URL !== "http://ai-test-provider:8080/v1") {
      throw new Error(`${service} must use the synthetic AI provider`);
    }
  }
  for (const service of ["gateway", "mailpit"]) {
    const ports = config.services[service].ports;
    if (!ports?.length || ports.some((port) => port.host_ip !== "127.0.0.1")) {
      throw new Error(`${service} must publish only on IPv4 loopback`);
    }
  }
  for (const [key, volume] of Object.entries(config.volumes)) {
    if (volume.name !== `${config.name}_ai_fixture_${key}` || volume.external
        || volume.labels?.["com.nibomo.test.instance"] !== instance) {
      throw new Error(`expected a dedicated fixture volume for ${key}`);
    }
    console.log(`${key} ${volume.name}`);
  }
' "$NB_PROJECT" "$INSTANCE_DIR" "$FUNDING")"
[[ -n "$volumes" ]] || nb_die "fixture volumes are missing from the Compose model"
while read -r key name; do
  listing="$(nb_docker volume ls --filter "name=$name" --format '{{.Name}}')"
  if [[ $'\n'"${listing}"$'\n' == *$'\n'"${name}"$'\n'* ]]; then
    owner="$(nb_docker volume inspect -f '{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}} {{index .Labels "com.nibomo.test.instance"}}' "$name")"
    [[ "$owner" == "$NB_PROJECT $key $INSTANCE_DIR" ]] || nb_die "volume $name does not belong to this AI fixture"
  fi
done <<< "$volumes"

cp "${SCRIPT_DIR}/compose-lib.sh" "${SNAPSHOT}/compose-lib.sh"
# A retry must check the same binding and use the exact arguments and environment that launched it.
{
  printf "set -euo pipefail\n. %q\n" "${SNAPSHOT}/compose-lib.sh"
  declare -p PATH NB_DOCKER_HOST NB_PROJECT NB_ENV_FILE NB_CONFIG_FILES NB_COMPOSE_ARGS NB_COMPOSE_ENV NB_NETWORK_SUBNETS
  printf "nb_check_binding\nnb_compose down --volumes\nrm -rf -- %q\n" "$SNAPSHOT"
} > "${SNAPSHOT}/down.sh"
chmod 0400 "${SNAPSHOT}/compose-lib.sh" "${SNAPSHOT}/down.sh"

STARTED=yes
nb_compose up -d --wait --wait-timeout 300 "${BUILD[@]}"

for service in auth backend ai-test-provider "${WORKER[@]}"; do
  id="$(nb_compose ps -q "$service")"
  [[ -n "$id" ]] || nb_die "${service} container is missing"
  # shellcheck disable=SC2016
  networks="$(nb_docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$id")"
  [[ -n "$networks" ]] || nb_die "${service} has no fixture networks"
  for network in $networks; do
    case "$network" in
      "${NB_PROJECT}_ai" | "${NB_PROJECT}_app" | "${NB_PROJECT}_database" | "${NB_PROJECT}_storage")
        [[ "$(nb_docker network inspect -f '{{.Internal}}' "$network")" == true ]] \
          || nb_die "${service} is attached to a non-internal network" ;;
      *) nb_die "${service} is attached outside the private fixture networks" ;;
    esac
  done
done
if [[ "$FUNDING" == user-key ]]; then
  nb_compose exec -T backend sh -c 'test ! -s /run/secrets/openai_api_key' \
    || nb_die "user-key backend has a nonempty operator key secret"
fi

GATEWAY="$(nb_compose port gateway 443)"
MAILBOX="$(nb_compose port mailpit 8025)"
[[ "$GATEWAY" =~ ^127\.0\.0\.1:[0-9]+$ && "$MAILBOX" =~ ^127\.0\.0\.1:[0-9]+$ ]] \
  || nb_die "gateway and Mailpit must publish to IPv4 loopback"

AI_TEST_COMPOSE="$(printf '%s\n' "${NB_COMPOSE_ARGS[@]}")" \
AI_TEST_DOCKER_HOST="$NB_DOCKER_HOST" \
AI_TEST_COMPOSE_ENV="$(printf '%s\n' "${NB_COMPOSE_ENV[@]}")" \
AI_TEST_FUNDING="$FUNDING" \
AI_TEST_GATEWAY="https://$GATEWAY" \
AI_TEST_BASE_DOMAIN="$BASE_DOMAIN" \
AI_TEST_MAILBOX="http://$MAILBOX" \
AI_TEST_EMAIL_DOMAIN="$EMAIL_DOMAIN" \
AI_TEST_OPERATOR_KEY="$OPERATOR_KEY" \
AI_TEST_ALLOW_WORKER_STOP="$ALLOW_WORKER_STOP" \
  node "${SCRIPT_DIR}/${SCENARIO}"
