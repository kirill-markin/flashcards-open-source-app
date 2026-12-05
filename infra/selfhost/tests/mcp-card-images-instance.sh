#!/usr/bin/env bash
# TEST ONLY: creates a synthetic instance directory for mcp-card-images-acceptance.sh. setup.sh writes
# the secrets (locally generated, never copied from another instance) and the instance binding; this
# script then replaces the .env with synthetic values only: a *.localhost base domain, the captured
# mailbox SMTP_URL, one synthetic .internal sign-in domain, a synthetic sk-nibomo-test-operator-<uuid>
# operator key, loopback gateway ports, and checks the result with `setup.sh --check`. No Docker call,
# no network, no real credential or address.
#
#   bash infra/selfhost/tests/mcp-card-images-instance.sh <absolute new instance dir> <test project> \
#     [--http-port=18080] [--https-port=18443] [--docker-host=unix:///var/run/docker.sock]
#
# The directory must not exist yet (or be empty). Prints the acceptance command to run next.
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 2; }
SELFHOST="$(cd "$(dirname "$0")/.." && pwd -P)"
DIR="${1:?usage: mcp-card-images-instance.sh <absolute new instance dir> <test project> [--http-port=N] [--https-port=N] [--docker-host=unix:///path]}"
PROJECT="${2:?usage: mcp-card-images-instance.sh <absolute new instance dir> <test project> [...]}"
shift 2
HTTP_PORT=18080
HTTPS_PORT=18443
DOCKER_HOST_LINE=""
for arg in "$@"; do
  case "$arg" in
    --http-port=*) HTTP_PORT="${arg#*=}" ;;
    --https-port=*) HTTPS_PORT="${arg#*=}" ;;
    --docker-host=unix:///*) DOCKER_HOST_LINE="NIBOMO_DOCKER_HOST=${arg#*=}" ;;
    *) die "unknown argument ${arg}" ;;
  esac
done
for name in $(compgen -e); do
  [[ ! "$name" =~ ^(NIBOMO_|COMPOSE_) ]] || die "${name} is set in the environment; unset it"
done
[[ "$DIR" == /* && "$DIR" =~ ^[A-Za-z0-9/._-]+$ && "$DIR" != *..* && "$DIR" != *//* ]] || die "the instance directory must be an absolute path of letters, digits, / . _ -"
DIR="${DIR%/}"
[[ ! -L "$DIR" ]] || die "${DIR} is a symlink"
if [[ -e "$DIR" ]]; then [[ -d "$DIR" && -z "$(ls -A "$DIR")" ]] || die "${DIR} exists and is not an empty directory"; fi
[[ "$PROJECT" =~ ^[a-z0-9][a-z0-9_-]{0,40}$ && "$PROJECT" != nibomo && "$PROJECT" != nibomo-selfhost && "$PROJECT" != nibomo-selfhost-smoke ]] \
  || die "the project must be a test project name, not nibomo, nibomo-selfhost or nibomo-selfhost-smoke"

env -i "PATH=${PATH}" "HOME=${HOME:-/nonexistent}" sh "${SELFHOST}/setup.sh" "$DIR" >/dev/null
[[ "$(cd "$DIR" && pwd -P)" == "$DIR" ]] || die "${DIR} has a symlink component"
INSTANCE_ID="$(grep -E '^NIBOMO_INSTANCE_ID=nibomo-[0-9a-f]{32}$' "$DIR/.env" | cut -d= -f2)"
[[ -n "$INSTANCE_ID" ]] || die "setup.sh wrote no NIBOMO_INSTANCE_ID"
KEY_UUID="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n' | sed -E 's/^(.{8})(.{4})(.{4})(.{4})(.{12})$/\1-\2-\3-\4-\5/')"

tmp="$DIR/.env.synthetic.$$"
(umask 077 && cat > "$tmp" <<EOF
# Synthetic mcp-card-images-acceptance.sh instance (tests/mcp-card-images-instance.sh). Test only.
NIBOMO_COMPOSE_PROJECT=${PROJECT}
NIBOMO_INSTANCE_DIR=${DIR}
NIBOMO_INSTANCE_ID=${INSTANCE_ID}
${DOCKER_HOST_LINE}
NIBOMO_BASE_DOMAIN=cardimg.localhost
NIBOMO_GATEWAY_BIND=127.0.0.1
NIBOMO_GATEWAY_HTTP_PORT=${HTTP_PORT}
NIBOMO_GATEWAY_PORT=${HTTPS_PORT}
NIBOMO_DEV_MAILBOX=true
SMTP_URL=smtp://mailpit:1025/?requireTLS=false
SMTP_FROM=no-reply@cardimg.nibomo-fixture.internal
LOCAL_AUTH_ALLOWED_EMAILS=
LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS=cardimg.nibomo-fixture.internal
AUTH_IDENTITY_PROVIDER=local
NIBOMO_AI_PROVIDER=openai
NIBOMO_AI_PERSONAL_KEYS=sealed
NIBOMO_MCP_CARD_IMAGES_ENABLED=true
OPENAI_API_KEY=sk-nibomo-test-operator-${KEY_UUID}
EOF
)
grep -v '^$' "$tmp" > "$DIR/.env"
rm -f "$tmp"
chmod 600 "$DIR/.env"
env -i "PATH=${PATH}" "HOME=${HOME:-/nonexistent}" sh "${SELFHOST}/setup.sh" --check "$DIR" || die "setup.sh --check refused the synthetic instance"
echo "Synthetic instance ready: ${DIR} (project ${PROJECT})"
echo "Next (starts a fresh disposable stack; needs the local Docker daemon):"
echo "  bash ${SELFHOST}/mcp-card-images-acceptance.sh ${DIR} --build"
