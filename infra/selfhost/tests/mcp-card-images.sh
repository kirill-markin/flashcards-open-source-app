#!/usr/bin/env bash
# Synthetic test of the MCP card image overlay (compose.mcp-card-images.yml): `setup.sh --check` and the
# compose.sh file selection against fake-docker.py, then `docker compose config` (renders only; no daemon
# call that creates, starts or changes anything) to prove that mcp gets the bucket-scoped media
# credential and the storage network only when NIBOMO_MCP_CARD_IMAGES_ENABLED=true, never the RustFS
# root credential, an AI key or egress, and reports the same AI allowance as the API. Synthetic values
# only; never starts a container or reaches a network.
#
#   bash infra/selfhost/tests/mcp-card-images.sh <absolute empty scratch directory>
set -uo pipefail

SELFHOST="$(cd "$(dirname "$0")/.." && pwd -P)"
FAKE="${SELFHOST}/tests/fake-docker.py"
OVERLAY="${SELFHOST}/compose.mcp-card-images.yml"
WORK="${1:?usage: mcp-card-images.sh <absolute empty scratch directory>}"
[[ "$WORK" == /* && -d "$WORK" && -z "$(ls -A "$WORK")" ]] || { echo "need an empty absolute directory" >&2; exit 2; }
WORK="$(cd "$WORK" && pwd -P)"
chmod 0700 "$WORK"
SYNTHETIC_KEY="sk-synthetic-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
passes=0
failures=0
ok() { echo "PASS $1"; passes=$((passes + 1)); }
bad() { echo "FAIL $1"; failures=$((failures + 1)); [[ -f "$WORK/out" ]] && sed 's/^/    | /' "$WORK/out" | tail -n 15; }

# --- setup.sh --check ------------------------------------------------------------------------------
I="$WORK/inst"
bash "${SELFHOST}/setup.sh" "$I" > "$WORK/setup.out" 2>&1 || { cat "$WORK/setup.out"; exit 1; }
cp "$I/.env" "$WORK/env.base"
chmod 0644 "$I/secrets/openai_api_key"; printf '%s\n' "$SYNTHETIC_KEY" > "$I/secrets/openai_api_key"
configure() {
  sed -e 's#^NIBOMO_IMAGE_TAG=.*#NIBOMO_IMAGE_TAG=test#' \
    -e 's#^NIBOMO_BASE_DOMAIN=.*#NIBOMO_BASE_DOMAIN=study.example.test#' \
    -e 's#^NIBOMO_APP_HOST=.*#NIBOMO_APP_HOST=app.study.example.test#' \
    -e 's#^NIBOMO_API_HOST=.*#NIBOMO_API_HOST=api.study.example.test#' \
    -e 's#^NIBOMO_AUTH_HOST=.*#NIBOMO_AUTH_HOST=auth.study.example.test#' \
    -e 's#^NIBOMO_MCP_HOST=.*#NIBOMO_MCP_HOST=mcp.study.example.test#' \
    -e 's#^NIBOMO_MEDIA_HOST=.*#NIBOMO_MEDIA_HOST=media.study.example.test#' \
    -e 's#^NIBOMO_ALLOWED_EMAIL_DOMAINS=.*#NIBOMO_ALLOWED_EMAIL_DOMAINS=example.test#' \
    "$WORK/env.base" > "$I/.env"
  local kv key
  for kv in "$@"; do
    key="${kv%%=*}"
    grep -v "^${key}=" "$I/.env" > "$I/.env.tmp"; mv "$I/.env.tmp" "$I/.env"
    printf '%s\n' "$kv" >> "$I/.env"
  done
}
check() { # <ok|refuse> <name> [pattern]
  local want="$1" name="$2" pattern="${3:-}" rc
  bash "${SELFHOST}/setup.sh" --check "$I" > "$WORK/out" 2>&1; rc=$?
  if { [[ "$want" == ok && "$rc" == 0 ]] || { [[ "$want" == refuse && "$rc" != 0 ]] && grep -q -- "$pattern" "$WORK/out"; }; } \
      && ! grep -q -- "$SYNTHETIC_KEY" "$WORK/out"; then ok "check: $name"; else bad "check: $name (rc=$rc)"; fi
}
configure;                                        check ok "card images unset (default off)"
configure NIBOMO_MCP_CARD_IMAGES_ENABLED=false;   check ok "card images false"
configure NIBOMO_MCP_CARD_IMAGES_ENABLED=true;    check ok "card images true"
configure NIBOMO_MCP_CARD_IMAGES_ENABLED=yes;     check refuse "card images yes" "NIBOMO_MCP_CARD_IMAGES_ENABLED must be true, false or empty"
configure NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT=500 NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT=unlimited
check ok "image quotas: integer daily, unlimited monthly"
for bad_quota in 0 100001 -1 1.5 Unlimited none; do
  configure "NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT=$bad_quota"
  check refuse "image daily quota $bad_quota" "NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT must be empty, 1-100000 or unlimited"
  configure "NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT=$bad_quota"
  check refuse "image monthly quota $bad_quota" "NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT must be empty, 1-100000 or unlimited"
done

# --- compose.sh file selection against fake-docker.py ---------------------------------------------
T="$WORK/f"; mkdir -m 0700 "$T" "$T/bin"
printf '#!/bin/sh\nexec python3 -I %s "$@"\n' "$FAKE" > "$T/bin/docker"; chmod 0755 "$T/bin/docker"
python3 -I -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "$T/docker.sock"
FI="$T/inst"; mkdir -m 0700 "$FI" "$FI/secrets"
printf '%s\n' "$SYNTHETIC_KEY" > "$FI/secrets/chat_live_auth_secret"; chmod 0444 "$FI/secrets/chat_live_auth_secret"
fake_env() {
  cat > "$FI/.env" <<ENV
NIBOMO_INSTANCE_DIR=${FI}
NIBOMO_COMPOSE_PROJECT=nbcards
NIBOMO_DOCKER_HOST=unix://${T}/docker.sock
NIBOMO_AI_PROVIDER=none
ENV
  [[ $# -eq 0 ]] || printf '%s\n' "$@" >> "$FI/.env"
  python3 -I -c 'import json,sys; json.dump({"containers":[],"volumes":{},"networks":{},"behavior":{}}, open(sys.argv[1],"w"))' "$T/state.json"
  : > "$T/calls.log"
}
wrap() { # <ok|refuse> <name> [pattern]
  local want="$1" name="$2" pattern="${3:-}" rc
  env -u DOCKER_HOST -u DOCKER_CONTEXT PATH="$T/bin:$PATH" bash "${SELFHOST}/compose.sh" "$FI" ps > "$WORK/out" 2>&1; rc=$?
  if { [[ "$want" == ok && "$rc" == 0 ]] || { [[ "$want" == refuse && "$rc" != 0 ]] && grep -q -- "$pattern" "$WORK/out"; }; } \
      && ! grep -q -- "$SYNTHETIC_KEY" "$WORK/out" "$T/calls.log"; then ok "wrapper: $name"; else bad "wrapper: $name (rc=$rc)"; fi
}
overlay_selected() { jq -e 'select(.argv[0]=="compose") | .argv | index("'"$OVERLAY"'")' "$T/calls.log" >/dev/null; }
fake_env
wrap ok "card images unset"
if overlay_selected; then bad "wrapper leaves the overlay out by default"; else ok "wrapper leaves the overlay out by default"; fi
fake_env NIBOMO_MCP_CARD_IMAGES_ENABLED=false
wrap ok "card images false"
if overlay_selected; then bad "wrapper leaves the overlay out when false"; else ok "wrapper leaves the overlay out when false"; fi
fake_env NIBOMO_MCP_CARD_IMAGES_ENABLED=true
wrap ok "card images true"
if overlay_selected; then ok "wrapper adds compose.mcp-card-images.yml when true"; else bad "wrapper adds compose.mcp-card-images.yml when true"; fi
fake_env NIBOMO_MCP_CARD_IMAGES_ENABLED=yes
wrap refuse "card images yes" "NIBOMO_MCP_CARD_IMAGES_ENABLED must be true, false or empty"

# --- rendered Compose model (docker compose config: parse only) -----------------------------------
render() { # <output> <compose files...>
  local output="$1"; shift
  local args=() file
  for file in "$@"; do args+=(-f "${SELFHOST}/${file}"); done
  env -u DOCKER_HOST docker compose -p nbcards --env-file "$I/.env" "${args[@]}" --profile ai config --format json > "$output" 2> "$WORK/out"
}
assert_config() { # <name> <file> <jq filter>
  if jq -e "$3" "$2" >/dev/null && ! grep -q -- "$SYNTHETIC_KEY" "$2"; then ok "config: $1"; else bad "config: $1"; fi
}
if docker compose version >/dev/null 2>&1; then
  # The .env opts in, but without the overlay (as compose.sh would never do) mcp still stays off and
  # holds nothing: the base file alone can never widen mcp's boundary.
  configure NIBOMO_COMPOSE_PROJECT=nbcards "NIBOMO_INSTANCE_DIR=$I" NIBOMO_AI_MONTHLY_MESSAGES=250 NIBOMO_MCP_CARD_IMAGES_ENABLED=true
  render "$WORK/off.json" compose.yml
  # shellcheck disable=SC2016
  assert_config "default mcp: no storage network, credential or media setting; card images forced off" "$WORK/off.json" '
    (.services.mcp.networks | keys | sort) == ["app","internal"]
    and ([.services.mcp.secrets[].source] | sort) == ["db_backend_password"]
    and ([.services.mcp.environment | keys[] | select(startswith("MEDIA_ASSETS_"))] | length) == 0
    and .services.mcp.environment.NIBOMO_MCP_CARD_IMAGES_ENABLED == "false"
    and (.services.mcp.depends_on | has("objectstore-init") | not)'
  assert_config "mcp reports the API's allowance (usage parity)" "$WORK/off.json" '
    .services.mcp.environment.NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES == "250"
    and .services.mcp.environment.NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES == .services.backend.environment.NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES
    and .services.mcp.environment.NIBOMO_DEPLOYMENT == "standalone"'
  # shellcheck disable=SC2016
  assert_config "image quotas unset: empty everywhere, so every process keeps the built-in ceilings" "$WORK/off.json" '
    [.services.mcp, .services.backend, .services.worker | .environment.NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT, .environment.NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT]
    | all(. == "")'

  configure NIBOMO_COMPOSE_PROJECT=nbcards "NIBOMO_INSTANCE_DIR=$I" NIBOMO_MCP_CARD_IMAGES_ENABLED=true NIBOMO_AI_PROVIDER=openai \
    NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT=500 NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT=unlimited
  render "$WORK/quota.json" compose.yml compose.ai.yml compose.mcp-card-images.yml
  # shellcheck disable=SC2016
  assert_config "image quotas: mcp admission and the worker provider boundary see the same values" "$WORK/quota.json" '
    ([.services.mcp, .services.backend, .services.worker | .environment.NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT] | all(. == "500"))
    and ([.services.mcp, .services.backend, .services.worker | .environment.NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT] | all(. == "unlimited"))
    and ([.services.mcp, .services.worker | .environment.NIBOMO_DEPLOYMENT] | all(. == "standalone"))'

  configure NIBOMO_COMPOSE_PROJECT=nbcards "NIBOMO_INSTANCE_DIR=$I" NIBOMO_MCP_CARD_IMAGES_ENABLED=true
  render "$WORK/on.json" compose.yml compose.mcp-card-images.yml
  # shellcheck disable=SC2016
  assert_config "overlay: mcp joins storage with the API's bucket-scoped media settings only" "$WORK/on.json" '
    (.services.mcp.networks | keys | sort) == ["app","internal","storage"]
    and ([.services.mcp.secrets[].source] | sort) == ["db_backend_password","objectstore_media_access_key","objectstore_media_secret_key"]
    and ([.services.mcp.environment | to_entries[] | select(.key | startswith("MEDIA_ASSETS_"))] | from_entries)
      == ([.services.backend.environment | to_entries[] | select(.key | startswith("MEDIA_ASSETS_"))] | from_entries)
    and .services.mcp.environment.MEDIA_ASSETS_STORAGE_PROFILE == "rustfs"
    and .services.mcp.environment.NIBOMO_MCP_CARD_IMAGES_ENABLED == "true"
    and .services.mcp.depends_on["objectstore-init"].condition == "service_completed_successfully"'
  assert_config "overlay: no root credential, AI key or egress anywhere on mcp; storage stays internal" "$WORK/on.json" '
    ([.services.mcp.secrets[].source] | map(select(test("root|openai|chat_credential"))) | length) == 0
    and ([.services.mcp.environment | keys[] | select(test("OPENAI|CHAT_CREDENTIAL|RUSTFS_"))] | length) == 0
    and (.services.mcp.networks | has("egress") | not)
    and .networks.storage.internal == true
    and (.services.mcp.ports // [] | length) == 0'

  configure NIBOMO_COMPOSE_PROJECT=nbcards "NIBOMO_INSTANCE_DIR=$I" NIBOMO_MCP_CARD_IMAGES_ENABLED=true NIBOMO_AI_PROVIDER=openai
  render "$WORK/ai.json" compose.yml compose.ai.yml compose.mcp-card-images.yml
  assert_config "with compose.ai.yml: mcp declares operator funding but never holds the key or egress" "$WORK/ai.json" '
    .services.mcp.environment.NIBOMO_CARD_IMAGE_GENERATION_FUNDING == "operator"
    and ([.services.mcp.secrets[].source] | index("openai_api_key")) == null
    and (.services.mcp.networks | has("egress") | not)
    and ([.services.mcp.environment | keys[] | select(test("OPENAI"))] | length) == 0'

  chmod u+w "$I/secrets/chat_credential_key" || exit 1
  printf '%s\n' "$SYNTHETIC_KEY" > "$I/secrets/chat_credential_key" || exit 1
  chmod u-w "$I/secrets/chat_credential_key" || exit 1
  configure NIBOMO_COMPOSE_PROJECT=nbcards "NIBOMO_INSTANCE_DIR=$I" NIBOMO_MCP_CARD_IMAGES_ENABLED=true NIBOMO_AI_PROVIDER=user-key
  render "$WORK/user.json" compose.yml compose.ai-user-key.yml compose.mcp-card-images.yml
  assert_config "with compose.ai-user-key.yml: mcp reports user-key funding (0 platform messages) without the sealing key" "$WORK/user.json" '
    .services.mcp.environment.NIBOMO_STANDALONE_AI_FUNDING == "user-key"
    and .services.mcp.environment.NIBOMO_STANDALONE_AI_FUNDING == .services.backend.environment.NIBOMO_STANDALONE_AI_FUNDING
    and .services.mcp.environment.NIBOMO_CARD_IMAGE_GENERATION_FUNDING == "user-key"
    and ([.services.mcp.secrets[].source] | index("chat_credential_key")) == null
    and (.services.mcp.environment | has("NIBOMO_CHAT_CREDENTIAL_KEY_FILE") | not)
    and (.services.mcp.networks | has("egress") | not)'
else
  echo "SKIP rendered Compose model: docker compose is not installed"
fi

echo "passes=${passes} failures=${failures}"
[[ "$failures" == 0 ]]
