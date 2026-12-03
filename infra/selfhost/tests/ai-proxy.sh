#!/usr/bin/env bash
# Synthetic test of the optional OpenAI-compatible proxy (compose.ai-proxy.yml): `setup.sh --check` and
# compose.sh refusals against fake-docker.py, then `docker compose config` (renders only; no daemon call
# that creates, starts or changes anything) to prove that only ai-relay joins the proxy network. Uses only
# synthetic values; never starts a container or reaches a network.
#
#   bash infra/selfhost/tests/ai-proxy.sh <absolute empty scratch directory>
set -uo pipefail

SELFHOST="$(cd "$(dirname "$0")/.." && pwd -P)"
FAKE="${SELFHOST}/tests/fake-docker.py"
WORK="${1:?usage: ai-proxy.sh <absolute empty scratch directory>}"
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
sh "${SELFHOST}/setup.sh" "$I" > "$WORK/setup.out" 2>&1 || { cat "$WORK/setup.out"; exit 1; }
cp "$I/.env" "$WORK/env.base"
# A valid instance .env with the operator key funding AI, then per-case edits (-KEY drops KEY).
configure() {
  cp "$WORK/env.base" "$I/.env"
  local kv key
  for kv in NIBOMO_BASE_DOMAIN=study.example.test 'SMTP_URL=smtps://mailer:pw@smtp.example.test:465' \
      SMTP_FROM=nibomo@example.test LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS=example.test \
      NIBOMO_AI_PROVIDER=openai "OPENAI_API_KEY=${SYNTHETIC_KEY}" "$@"; do
    key="${kv%%=*}"; key="${key#-}"
    grep -v "^${key}=" "$I/.env" > "$I/.env.tmp"; mv "$I/.env.tmp" "$I/.env"
    [[ "$kv" == -* ]] || printf '%s\n' "$kv" >> "$I/.env"
  done
}
check() { # <ok|refuse> <name> [pattern]
  local want="$1" name="$2" pattern="${3:-}" rc
  sh "${SELFHOST}/setup.sh" --check "$I" > "$WORK/out" 2>&1; rc=$?
  if { [[ "$want" == ok && "$rc" == 0 ]] || { [[ "$want" == refuse && "$rc" != 0 ]] && grep -q -- "$pattern" "$WORK/out"; }; } \
      && ! grep -q -- "$SYNTHETIC_KEY" "$WORK/out"; then ok "check: $name"; else bad "check: $name (rc=$rc)"; fi
}
PROXY=(NIBOMO_AI_PROXY_BASE_URL=http://cliproxyapi:8317/v1 NIBOMO_AI_PROXY_NETWORK=nibomo-ai-proxy)
configure;                                      check ok "no proxy (default OpenAI endpoint)"
configure OPENAI_MODEL=gpt-5.4;              check ok "model override without proxy"
configure "${PROXY[@]}" OPENAI_MODEL=gpt-5.4; check ok "proxy + model"
configure "${PROXY[@]}" NIBOMO_AI_PROXY_NETWORK_EGRESS=accepted; check ok "proxy on a routed network, accepted"
configure 'OPENAI_MODEL=gpt 5;rm';             check refuse "model with spaces/metacharacters" "OPENAI_MODEL must be"
configure 'OPENAI_MODEL=gpt;rm';                check refuse "model with shell metacharacters" "OPENAI_MODEL must be"
configure "${PROXY[@]}" OPENAI_BASE_URL=https://api.example.test/v1; check refuse "proxy and OPENAI_BASE_URL together" "not both"
configure NIBOMO_AI_PROXY_BASE_URL=http://user:pw@cliproxyapi:8317/v1 NIBOMO_AI_PROXY_NETWORK=n; check refuse "credentials in URL" "without credentials"
configure NIBOMO_AI_PROXY_BASE_URL='http://cliproxyapi:8317/v1?key=x' NIBOMO_AI_PROXY_NETWORK=n; check refuse "query in URL" "without credentials, query"
configure NIBOMO_AI_PROXY_BASE_URL=ftp://cliproxyapi/v1 NIBOMO_AI_PROXY_NETWORK=n; check refuse "non-http scheme" "http(s)://host"
configure NIBOMO_AI_PROXY_BASE_URL=http://cliproxyapi:8317/v1; check refuse "proxy without network" "needs NIBOMO_AI_PROXY_NETWORK"
configure NIBOMO_AI_PROXY_NETWORK=nibomo-ai-proxy; check refuse "network without proxy" "need NIBOMO_AI_PROXY_BASE_URL"
configure "${PROXY[@]}" NIBOMO_AI_PROXY_NETWORK=nibomo-selfhost_database; check refuse "project's own network" "own networks"
configure "${PROXY[@]}" NIBOMO_AI_PROXY_NETWORK_EGRESS=yes; check refuse "unknown egress value" "empty or accepted"
configure "${PROXY[@]}" NIBOMO_AI_PERSONAL_KEYS=sealed; check refuse "proxy with personal keys" "personal keys would be sent"
configure "${PROXY[@]}" NIBOMO_AI_PROVIDER=user-key OPENAI_API_KEY=; check refuse "proxy with user-key funding" "needs NIBOMO_AI_PROVIDER=openai"
configure "${PROXY[@]}" NIBOMO_AI_PROVIDER=none OPENAI_API_KEY=; check refuse "proxy with AI off" "needs NIBOMO_AI_PROVIDER=openai"
configure "${PROXY[@]}" NIBOMO_AI_PROXY_BASE_URL=https://cliproxyapi/v1; check ok "https proxy, default port"
configure "${PROXY[@]}" NIBOMO_AI_PROXY_BASE_URL=http://proxy.example.test:8317/v1; check refuse "dotted proxy host" "one DNS label"
configure "${PROXY[@]}" NIBOMO_AI_PROXY_BASE_URL=http://10.1.2.3:8317/v1; check refuse "IP proxy host" "one DNS label"
configure "${PROXY[@]}" NIBOMO_AI_PROXY_BASE_URL=http://backend:8080/v1; check refuse "proxy host = project service" "reserved by this stack"
configure "${PROXY[@]}" NIBOMO_AI_PROXY_BASE_URL=http://cliproxyapi:99999/v1; check refuse "port out of range" "port must be 1-65535"

# --- compose.sh against fake-docker.py ------------------------------------------------------------
T="$WORK/f"; mkdir -m 0700 "$T" "$T/bin"
printf '#!/bin/sh\nexec python3 -I %s "$@"\n' "$FAKE" > "$T/bin/docker"; chmod 0755 "$T/bin/docker"
python3 -I -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "$T/docker.sock"
FI="$T/inst"; mkdir -m 0700 "$FI" "$FI/secrets"
for name in chat_live_auth_secret chat_credential_key; do printf '%s\n' "$SYNTHETIC_KEY" > "$FI/secrets/$name"; chmod 0444 "$FI/secrets/$name"; done
fake_env() {
  cat > "$FI/.env" <<ENV
NIBOMO_INSTANCE_DIR=${FI}
NIBOMO_COMPOSE_PROJECT=nbproxy
NIBOMO_DOCKER_HOST=unix://${T}/docker.sock
NIBOMO_AI_PROVIDER=openai
OPENAI_API_KEY=${SYNTHETIC_KEY}
NIBOMO_AI_PROXY_BASE_URL=http://cliproxyapi:8317/v1
NIBOMO_AI_PROXY_NETWORK=nibomo-ai-proxy
ENV
  [[ $# -eq 0 ]] || printf '%s\n' "$@" >> "$FI/.env"
}
fake_net() { # <internal true|false> <compose project label or ""> <containers...>
  local internal="$1" owner="$2"; shift 2
  python3 -I - "$T/state.json" "$internal" "$owner" "$@" <<'PY'
import json, sys
path, internal, owner, *containers = sys.argv[1:]
labels = {"com.docker.compose.project": owner} if owner else {}
st = {"containers": [], "volumes": {}, "behavior": {}, "networks": {
  "nibomo-ai-proxy": {"labels": labels, "internal": internal == "true", "subnets": ["172.31.9.0/24"], "containers": containers}}}
json.dump(st, open(path, "w"))
PY
  : > "$T/calls.log"
}
wrap() { # <ok|refuse> <name> [pattern]
  local want="$1" name="$2" pattern="${3:-}" rc
  env -u DOCKER_HOST -u DOCKER_CONTEXT PATH="$T/bin:$PATH" bash "${SELFHOST}/compose.sh" "$FI" ps > "$WORK/out" 2>&1; rc=$?
  if { [[ "$want" == ok && "$rc" == 0 ]] || { [[ "$want" == refuse && "$rc" != 0 ]] && grep -q -- "$pattern" "$WORK/out"; }; } \
      && ! grep -q -- "$SYNTHETIC_KEY" "$WORK/out" "$T/calls.log"; then ok "wrapper: $name"; else bad "wrapper: $name (rc=$rc)"; fi
}
fake_env;                                        rm -f "$T/state.json"
python3 -I -c 'import json,sys; json.dump({"containers":[],"volumes":{},"networks":{},"behavior":{}}, open(sys.argv[1],"w"))' "$T/state.json"; : > "$T/calls.log"
wrap refuse "missing proxy network" "does not exist"
fake_net false "" cliproxyapi;                    wrap refuse "routed network without acceptance" "has an outbound route"
fake_net true nbproxy cliproxyapi;                wrap refuse "network labelled as this project" "own networks"
fake_net true "" cliproxyapi nbproxy-postgres-1;  wrap refuse "network already holding project postgres" "only nbproxy-ai-relay may be"
fake_net true "" cliproxyapi nbproxy-backend-1;   wrap refuse "network already holding project backend" "only nbproxy-ai-relay may be"
fake_net true "" cliproxyapi nbproxy-worker-1;    wrap refuse "network already holding project worker" "only nbproxy-ai-relay may be"
fake_net true "" cliproxyapi nbproxy-ai-relay-1;  wrap ok "network holding only the proxy and ai-relay"
fake_net true "" cliproxyapi;                     wrap ok "internal proxy network"
if jq -e 'select(.argv[0]=="compose") | .argv | index("'"${SELFHOST}/compose.ai-proxy.yml"'")' "$T/calls.log" >/dev/null \
    && jq -e 'select(.argv[0]=="compose") | .env | index("NIBOMO_AI_RELAY_HOST") and index("NIBOMO_AI_RELAY_PORT") and index("NIBOMO_AI_RELAY_AI_NETWORK")' "$T/calls.log" >/dev/null \
    && ! jq -r '.argv[]' "$T/calls.log" | grep -qE '^(create|connect|disconnect|rm)$'; then
  ok "wrapper adds compose.ai-proxy.yml with the derived relay settings and makes no network change"
else bad "wrapper adds compose.ai-proxy.yml with the derived relay settings and makes no network change"; fi
fake_env NIBOMO_AI_PROXY_NETWORK_EGRESS=accepted; fake_net false "" cliproxyapi; wrap ok "routed network with explicit acceptance"
fake_env NIBOMO_AI_PERSONAL_KEYS=sealed;          fake_net true "" cliproxyapi; wrap refuse "wrapper refuses personal keys with proxy" "personal keys would be sent"

# --- rendered Compose model (docker compose config: parse only) -----------------------------------
if docker compose version >/dev/null 2>&1; then
  configure "${PROXY[@]}" OPENAI_MODEL=gpt-5.4 NIBOMO_COMPOSE_PROJECT=nbproxy "NIBOMO_INSTANCE_DIR=$I"
  # The two values compose.sh derives from NIBOMO_AI_PROXY_BASE_URL (nb_resolve_instance).
  env -u DOCKER_HOST NIBOMO_AI_RELAY_HOST=cliproxyapi NIBOMO_AI_RELAY_PORT=8317 NIBOMO_AI_RELAY_AI_NETWORK=nbproxy_ai docker compose -p nbproxy --env-file "$I/.env" \
    -f "${SELFHOST}/compose.yml" -f "${SELFHOST}/compose.ai.yml" \
    -f "${SELFHOST}/compose.ai-proxy.yml" --profile ai config --format json > "$WORK/config.json" 2> "$WORK/out"
  # shellcheck disable=SC2016
  if jq -e '
      (.services.backend.networks | keys | sort) == ["ai","app","database","storage"]
      and (.services.worker.networks | keys | sort) == ["ai","database","storage"]
      and (.services["ai-relay"].networks | keys | sort) == ["ai","ai-proxy"]
      and .services["ai-relay"].networks.ai.aliases == ["cliproxyapi"]
      and .services["ai-relay"].environment == {"AI_RELAY_LISTEN_HOST":"cliproxyapi","AI_RELAY_PORT":"8317",
        "AI_RELAY_LISTEN_NAME":"cliproxyapi.nbproxy_ai","AI_RELAY_UPSTREAM_HOST":"cliproxyapi.nibomo-ai-proxy"}
      and (.services["ai-relay"].secrets // [] | length) == 0
      and .services["ai-relay"].read_only == true and .services["ai-relay"].cap_drop == ["ALL"]
      and ([.services | to_entries[] | select(.key != "ai-relay") | select(.value.networks | has("ai-proxy"))] | length) == 0
      and ([.services | to_entries[] | select(.value.networks | has("ai")) | .key] | sort) == ["ai-relay","backend","worker"]
      and ([.services | to_entries[] | select(.key == "backend" or .key == "worker") | select(.value.networks | has("egress"))] | length) == 0
      and .networks.ai.internal == true
      and .networks["ai-proxy"].external == true and .networks["ai-proxy"].name == "nibomo-ai-proxy"
      and .services.backend.environment.OPENAI_BASE_URL == "http://cliproxyapi:8317/v1"
      and .services.worker.environment.OPENAI_BASE_URL == "http://cliproxyapi:8317/v1"
      and .services.worker.environment.OPENAI_MODEL == "gpt-5.4"
      and ([.services.backend.secrets[].source] | index("openai_api_key")) != null
      and ([.services.worker.secrets[].source] | index("openai_api_key")) != null
      and (.services.worker.environment | has("OPENAI_API_KEY") | not)
      and (.services.backend.environment | has("OPENAI_API_KEY") | not)' "$WORK/config.json" >/dev/null \
      && ! grep -q -- "$SYNTHETIC_KEY" "$WORK/config.json"; then
    ok "config: only ai-relay joins ai-proxy; backend/worker reach it on internal ai, lose egress, key stays a secret"
  else bad "config: only ai-relay joins ai-proxy; backend/worker reach it on internal ai, lose egress, key stays a secret"; fi
  # Without the proxy overlay the default OpenAI route is unchanged: egress, no base URL.
  configure NIBOMO_COMPOSE_PROJECT=nbproxy "NIBOMO_INSTANCE_DIR=$I"
  env -u DOCKER_HOST docker compose -p nbproxy --env-file "$I/.env" -f "${SELFHOST}/compose.yml" -f "${SELFHOST}/compose.ai.yml" \
    --profile ai config --format json > "$WORK/config0.json" 2> "$WORK/out"
  # A null entry passes nothing through (OPENAI_BASE_URL is unset in this .env).
  if jq -e '(.services.worker.networks | has("egress")) and (.services.worker.environment.OPENAI_BASE_URL // "") == ""
      and (.services.worker.environment.OPENAI_MODEL // "") == ""' "$WORK/config0.json" >/dev/null \
      && ! grep -q -- "$SYNTHETIC_KEY" "$WORK/config0.json"; then
    ok "config: default overlay keeps egress and no base URL"
  else bad "config: default overlay keeps egress and no base URL"; fi
else
  echo "SKIP rendered Compose model: docker compose is not installed"
fi

echo "passes=${passes} failures=${failures}"
[[ "$failures" == 0 ]]
