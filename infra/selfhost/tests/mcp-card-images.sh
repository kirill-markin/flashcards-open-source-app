#!/usr/bin/env bash
# Synthetic test of the MCP card image settings: `setup.sh --check`, the compose.sh refusal and file
# selection against fake-docker.py, then `docker compose config` (renders only; no daemon call that
# creates, starts or changes anything). The backend serves MCP in process and already holds the media
# storage the uploads use, so the flag adds no Compose file, network or credential: it only reaches
# backend and worker, and generation funding follows the operator key (operator when OPENAI_API_KEY is
# set, user-key only through compose.ai-user-key.yml, none otherwise) and cannot be set from the .env.
# Synthetic values only; never starts a container or reaches a network.
#
#   bash infra/selfhost/tests/mcp-card-images.sh <absolute empty scratch directory>
set -uo pipefail

SELFHOST="$(cd "$(dirname "$0")/.." && pwd -P)"
FAKE="${SELFHOST}/tests/fake-docker.py"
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
env -i PATH="$PATH" HOME="${HOME:-/nonexistent}" sh "${SELFHOST}/setup.sh" "$I" > "$WORK/setup.out" 2>&1 \
  || { cat "$WORK/setup.out"; exit 1; }
cp "$I/.env" "$WORK/env.base"
configure() { # KEY=value... replaces or appends each setting on a valid synthetic instance .env
  sed -e 's#^NIBOMO_BASE_DOMAIN=.*#NIBOMO_BASE_DOMAIN=study.example.test#' \
    -e "s#^SMTP_URL=.*#SMTP_URL='smtps://mail.example.test:465'#" \
    -e 's#^SMTP_FROM=.*#SMTP_FROM=no-reply@example.test#' \
    -e 's#^LOCAL_AUTH_ALLOWED_EMAILS=.*#LOCAL_AUTH_ALLOWED_EMAILS=you@example.test#' \
    "$WORK/env.base" > "$I/.env"
  local kv key
  for kv in "$@"; do
    key="${kv%%=*}"
    grep -v "^${key}=" "$I/.env" > "$I/.env.tmp"; mv "$I/.env.tmp" "$I/.env"
    printf '%s\n' "$kv" >> "$I/.env"
  done
  chmod 0600 "$I/.env"
}
check() { # <ok|refuse> <name> [pattern]
  local want="$1" name="$2" pattern="${3:-}" rc
  env -i PATH="$PATH" HOME="${HOME:-/nonexistent}" sh "${SELFHOST}/setup.sh" --check "$I" > "$WORK/out" 2>&1; rc=$?
  if { [[ "$want" == ok && "$rc" == 0 ]] || { [[ "$want" == refuse && "$rc" != 0 ]] && grep -q -- "$pattern" "$WORK/out"; }; } \
      && ! grep -q -- "$SYNTHETIC_KEY" "$WORK/out"; then ok "check: $name"; else bad "check: $name (rc=$rc)"; fi
}
configure;                                        check ok "card images unset (default off)"
configure NIBOMO_MCP_CARD_IMAGES_ENABLED=false;   check ok "card images false"
configure NIBOMO_MCP_CARD_IMAGES_ENABLED=true;    check ok "card images true"
configure NIBOMO_MCP_CARD_IMAGES_ENABLED=yes;     check refuse "card images yes" "NIBOMO_MCP_CARD_IMAGES_ENABLED must be true or false"
configure NIBOMO_CARD_IMAGE_GENERATION_FUNDING=operator
check refuse "the .env cannot declare generation funding" "unknown setting NIBOMO_CARD_IMAGE_GENERATION_FUNDING"
configure NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT=500 NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT=unlimited
check ok "image quotas: integer daily, unlimited monthly"
configure NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT=100000 NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT=1
check ok "image quotas: bounds 1 and 100000"
for bad_quota in 0 100001 -1 1.5 Unlimited none; do
  configure "NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT=$bad_quota"
  check refuse "image daily quota $bad_quota" "NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT must be empty, 1-100000 or unlimited"
  configure "NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT=$bad_quota"
  check refuse "image monthly quota $bad_quota" "NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT must be empty, 1-100000 or unlimited"
done

# --- compose.sh refusal and file selection against fake-docker.py ---------------------------------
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
  env -i PATH="$T/bin:$PATH" HOME="${HOME:-/nonexistent}" bash "${SELFHOST}/compose.sh" "$FI" ps > "$WORK/out" 2>&1; rc=$?
  if { [[ "$want" == ok && "$rc" == 0 ]] || { [[ "$want" == refuse && "$rc" != 0 ]] && grep -q -- "$pattern" "$WORK/out"; }; } \
      && ! grep -q -- "$SYNTHETIC_KEY" "$WORK/out" "$T/calls.log"; then ok "wrapper: $name"; else bad "wrapper: $name (rc=$rc)"; fi
}
compose_files() { jq -c 'select(.argv[0]=="compose") | [.argv as $a | range(0; $a | length) | select($a[.] == "-f") | $a[. + 1]]' "$T/calls.log" | head -n 1; }
fake_env;                                       wrap ok "card images unset";  files_off="$(compose_files)"
fake_env NIBOMO_MCP_CARD_IMAGES_ENABLED=true;   wrap ok "card images true";   files_on="$(compose_files)"
if [[ -n "$files_off" && "$files_on" == "$files_off" ]]; then ok "wrapper: the flag adds no Compose file"
else bad "wrapper: the flag adds no Compose file (${files_off} vs ${files_on})"; fi
fake_env NIBOMO_MCP_CARD_IMAGES_ENABLED=yes
wrap refuse "card images yes" "NIBOMO_MCP_CARD_IMAGES_ENABLED must be true, false or empty"

# --- rendered Compose model (docker compose config: parse only) -----------------------------------
render() { # <output> <compose files...>; scrubbed environment, so only the .env interpolates
  local output="$1"; shift
  local args=() file
  for file in "$@"; do args+=(-f "${SELFHOST}/${file}"); done
  env -i PATH="$PATH" HOME="${HOME:-/nonexistent}" docker compose -p nbcards --env-file "$I/.env" "${args[@]}" --profile ai \
    config --format json > "$output" 2> "$WORK/out"
}
assert_config() { # <name> <file> <jq filter>
  if jq -e "$3" "$2" >/dev/null 2>"$WORK/out"; then ok "config: $1"; else bad "config: $1"; fi
}
boundary='[.services.backend, .services.worker | {networks: (.networks | keys | sort), secrets: ([.secrets[].source] | sort), depends: (.depends_on | keys | sort)}]'
if docker compose version >/dev/null 2>&1; then
  configure "NIBOMO_INSTANCE_DIR=$I"
  render "$WORK/off.json" compose.yml
  assert_config "unset: off on backend and worker, no funding, built-in quotas" "$WORK/off.json" '
    [.services.backend, .services.worker | .environment] | all(
      (.NIBOMO_MCP_CARD_IMAGES_ENABLED // "") == ""
      and (.NIBOMO_CARD_IMAGE_GENERATION_FUNDING // "") == ""
      and (.NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT // "") == ""
      and (.NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT // "") == "")'

  configure "NIBOMO_INSTANCE_DIR=$I" NIBOMO_MCP_CARD_IMAGES_ENABLED=true NIBOMO_AI_PROVIDER=openai "OPENAI_API_KEY=$SYNTHETIC_KEY" \
    NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT=500 NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT=unlimited
  render "$WORK/on.json" compose.yml
  assert_config "operator key: backend admission and worker see the flag, operator funding and the same quotas" "$WORK/on.json" '
    [.services.backend, .services.worker | .environment] | all(
      .NIBOMO_MCP_CARD_IMAGES_ENABLED == "true" and .NIBOMO_CARD_IMAGE_GENERATION_FUNDING == "operator"
      and .NIBOMO_DEPLOYMENT == "standalone"
      and .NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT == "500" and .NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT == "unlimited")'
  if [[ -s "$WORK/off.json" ]] && jq -e --slurpfile off "$WORK/off.json" "$boundary == (\$off[0] | $boundary)" "$WORK/on.json" >/dev/null; then
    ok "config: the flag changes no network, secret or dependency of backend or worker"
  else bad "config: the flag changes no network, secret or dependency of backend or worker"; fi
  assert_config "the operator key never appears as an environment value" "$WORK/on.json" "
    [.services[] | .environment // {} | .[]] | index(\"${SYNTHETIC_KEY}\") == null"

  configure "NIBOMO_INSTANCE_DIR=$I" NIBOMO_MCP_CARD_IMAGES_ENABLED=true NIBOMO_AI_PROVIDER=openai "OPENAI_API_KEY=$SYNTHETIC_KEY" \
    NIBOMO_AI_PERSONAL_KEYS=sealed
  render "$WORK/sealed.json" compose.yml compose.ai.yml
  assert_config "operator key with sealed personal keys: still operator funding" "$WORK/sealed.json" '
    [.services.backend, .services.worker | .environment.NIBOMO_CARD_IMAGE_GENERATION_FUNDING] | all(. == "operator")'

  configure "NIBOMO_INSTANCE_DIR=$I" NIBOMO_MCP_CARD_IMAGES_ENABLED=true NIBOMO_AI_PROVIDER=user-key
  render "$WORK/user.json" compose.yml compose.ai.yml compose.ai-user-key.yml
  assert_config "user-key: generation declared user-key (refused) on backend and worker" "$WORK/user.json" '
    [.services.backend, .services.worker | .environment] | all(
      .NIBOMO_CARD_IMAGE_GENERATION_FUNDING == "user-key" and .NIBOMO_STANDALONE_AI_FUNDING == "user-key"
      and .NIBOMO_MCP_CARD_IMAGES_ENABLED == "true")'

  # Without an operator key a stray .env declaration (setup.sh --check refuses it) still funds nothing.
  configure "NIBOMO_INSTANCE_DIR=$I" NIBOMO_MCP_CARD_IMAGES_ENABLED=true NIBOMO_CARD_IMAGE_GENERATION_FUNDING=operator
  render "$WORK/nokey.json" compose.yml
  assert_config "no operator key: funding stays none even if the .env declares operator" "$WORK/nokey.json" '
    [.services.backend, .services.worker | .environment.NIBOMO_CARD_IMAGE_GENERATION_FUNDING // ""] | all(. == "")'
else
  echo "SKIP rendered Compose model: docker compose is not installed"
fi

echo "passes=${passes} failures=${failures}"
[[ "$failures" == 0 ]]
