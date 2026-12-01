#!/usr/bin/env bash
# Synthetic test of mcp-card-images-acceptance.sh's guards against a recording docker stub (never a
# daemon, never the real CLI): static refusals exit 2 before any docker call and never print the key;
# context, fresh-project, image-tag, subnet and rendered-config refusals exit 2 after read-only calls
# only (context inspect, listings, `config`, image ls, network inspect); an admissible fixture reaches
# exactly those and one `compose ... up -d --wait --build`, all under a scrubbed environment pinned to the
# fixture's local socket. The stub fails `up`, so nothing runs. The socket is a fresh synthetic one in
# scratch that nothing listens on.
# Fresh synthetic files only; every case's raw exit code is kept in <scratch>/exits.log.
#
#   bash infra/selfhost/tests/mcp-card-images-acceptance-guards.sh <absolute empty scratch directory>
set -uo pipefail

SELFHOST="$(cd "$(dirname "$0")/.." && pwd -P)"
SCRIPT="${SELFHOST}/mcp-card-images-acceptance.sh"
CONFIG_FIXTURE="${SELFHOST}/tests/fixtures/mcp-card-images-rendered-config.json"
WORK="${1:?usage: mcp-card-images-acceptance-guards.sh <absolute empty scratch directory>}"
[[ "$WORK" == /* && -d "$WORK" && ! -L "$WORK" && -z "$(ls -A "$WORK")" ]] || { echo "need an empty absolute directory" >&2; exit 2; }
WORK="$(cd "$WORK" && pwd -P)"
chmod 0700 "$WORK"
passes=0
failures=0
: > "$WORK/exits.log"
ok() { echo "PASS $1"; passes=$((passes + 1)); }
bad() { echo "FAIL $1"; failures=$((failures + 1)); sed 's/^/    | /' "$WORK/out" | tail -n 8; }

# The stub answers the read-only listings from $WORK/state and fails every other call; it never
# executes anything else. Each call logs its argv and its environment variable names.
mkdir -m 0700 "$WORK/bin" "$WORK/state"
cat > "$WORK/bin/docker" <<STUB
#!/bin/sh
printf '%s\n' "\$*" >> "$WORK/docker.log"
env | cut -d= -f1 | sort | tr '\n' ' ' >> "$WORK/docker-env.log"; echo >> "$WORK/docker-env.log"
case "\$1 \$2 \$3" in
  "context inspect "*) [ -f "$WORK/state/context-fail" ] && exit 1; cat "$WORK/state/context"; exit 0 ;;
  "network ls -q") cat "$WORK/state/netids"; exit 0 ;;
  "network inspect "*) cat "$WORK/state/subnets"; exit 0 ;;
  "image ls "*) ref="\$(printf '%s\n' "\$@" | sed -n 's/^reference=//p')"; grep -xF -- "\$ref" "$WORK/state/images"; exit 0 ;;
esac
case "\$1 \$2" in
  "ps -a") [ -f "$WORK/state/ps-fail" ] && exit 1; cat "$WORK/state/containers"; exit 0 ;;
  "volume ls") cat "$WORK/state/volumes"; exit 0 ;;
  "network ls") cat "$WORK/state/networks"; exit 0 ;;
esac
case " \$* " in
  *"/subnets.yml --profile ai config --format json "*) cat "$WORK/state/config-overlay.json"; exit 0 ;;
  *" config --format json "*) cat "$WORK/state/config.json"; exit 0 ;;
esac
exit 1
STUB
chmod 0755 "$WORK/bin/docker"
# Guard the guard: the stub must be what the script resolves, or no case runs at all.
[[ "$(PATH="$WORK/bin:$PATH" command -v docker)" == "$WORK/bin/docker" ]] || { echo "stub docker does not shadow PATH" >&2; exit 2; }

# A synthetic Unix socket (bound once, nothing listens): the -S local-endpoint check needs a real socket.
SOCK="$WORK/docker.sock"
python3 -I -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$SOCK"
[[ -S "$SOCK" ]] || { echo "could not create the synthetic socket" >&2; exit 2; }
mkdir -m 0700 "$WORK/tmp"
TAG="test-nbcardimg-fixture01"
I="$WORK/inst"
KEY="sk-nibomo-test-operator-$(python3 -I -c 'import uuid; print(uuid.uuid4())')"
fixture() { # [KEY=VALUE...] overrides; [-KEY] drops a key
  rm -rf "$I"; mkdir -m 0700 "$I" "$I/secrets"
  printf '%s\n' "$KEY" > "$I/secrets/openai_api_key"
  printf 'synthetic-chat-credential-key\n' > "$I/secrets/chat_credential_key"
  local lines=(
    "NIBOMO_COMPOSE_PROJECT=nbcardimg" "NIBOMO_INSTANCE_DIR=${I}" "NIBOMO_DEV_MAILBOX=true"
    "NIBOMO_GATEWAY_BIND=127.0.0.1" "NIBOMO_ALLOWED_EMAIL_DOMAINS=cardimg.nibomo-fixture.internal" "NIBOMO_BASE_DOMAIN=study.example.test"
    "NIBOMO_SMTP_HOST=mailpit" "NIBOMO_SMTP_PORT=1025" "NIBOMO_SMTP_TLS_MODE=none"
    "NIBOMO_MCP_CARD_IMAGES_ENABLED=true" "NIBOMO_AI_PROVIDER=openai" "NIBOMO_AI_PERSONAL_KEYS=sealed"
    "NIBOMO_MEDIA_BUCKET=nibomo-media" "NIBOMO_IMAGE_TAG=${TAG}" "NIBOMO_DOCKER_HOST=unix://${SOCK}"
  )
  local kv
  for kv in "$@"; do
    if [[ "$kv" == -* ]]; then lines=("${lines[@]/#${kv#-}=*/}"); else lines=("${lines[@]/#${kv%%=*}=*/}" "$kv"); fi
  done
  printf '%s\n' "${lines[@]}" | grep -v '^$' > "$I/.env"
  : > "$WORK/docker.log"; : > "$WORK/docker-env.log"
  : > "$WORK/state/containers"; : > "$WORK/state/volumes"; : > "$WORK/state/networks"; rm -f "$WORK/state/ps-fail" "$WORK/state/context-fail"
  : > "$WORK/state/images"; printf 'n1\nn2\n' > "$WORK/state/netids"; printf '172.17.0.0/16 \nfd00::/64 \n' > "$WORK/state/subnets"
  printf 'unix://%s\n' "$SOCK" > "$WORK/state/context"
  cp "$CONFIG_FIXTURE" "$WORK/state/config.json"
  # shellcheck disable=SC2016  # JavaScript template literal, not shell
  # What Compose renders with the harness's overlay for pool 10.213.7.0/24 (sorted keys, consecutive /28s).
  node -e 'const fs=require("fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));let i=0;for(const k of Object.keys(c.networks).sort()){c.networks[k].ipam={config:[{subnet:`10.213.7.${16*i++}/28`}]}}fs.writeFileSync(process.argv[2],JSON.stringify(c))' \
    "$CONFIG_FIXTURE" "$WORK/state/config-overlay.json"
}
# attempt <case name> [args...]: run with the stub first on PATH and --build; the raw exit is kept in exits.log.
attempt() {
  local name="$1"; shift
  PATH="$WORK/bin:$PATH" TMPDIR="$WORK/tmp" bash "$SCRIPT" "$I" --build "$@" > "$WORK/out" 2>&1
  rc=$?
  printf '%s\t%s\n' "$rc" "$name" >> "$WORK/exits.log"
}
no_key() { ! grep -qF -- "$KEY" "$WORK/out" "$WORK/docker.log"; }
read_only_calls() { ! grep -qvE '^(context inspect |ps -a |volume ls |network ls |network inspect |image ls |compose .* config --format json$)' "$WORK/docker.log"; }
# static <name> <pattern> [prep command] -- fixture overrides: exit 2, the message, zero docker calls.
static() {
  local name="$1" pattern="$2"; shift 2
  fixture "$@"
  attempt "static: $name"
  if [[ "$rc" == 2 ]] && grep -q -- "$pattern" "$WORK/out" && [[ ! -s "$WORK/docker.log" ]] && no_key; then
    ok "refused before docker: $name"
  else bad "refused before docker: $name (rc=$rc, docker calls=$(wc -l < "$WORK/docker.log"))"; fi
}
# after_listing <name> <pattern>: exit 2 with only read-only docker calls (state prepared by caller).
after_listing() {
  local name="$1" pattern="$2"
  attempt "read-only: $name"
  if [[ "$rc" == 2 ]] && grep -q -- "$pattern" "$WORK/out" && [[ -s "$WORK/docker.log" ]] && read_only_calls && no_key; then
    ok "refused after read-only calls: $name"
  else bad "refused after read-only calls: $name (rc=$rc): $(tr '\n' ';' < "$WORK/docker.log")"; fi
}

static "project nibomo" "test project" NIBOMO_COMPOSE_PROJECT=nibomo
static "instance dir mismatch" "NIBOMO_INSTANCE_DIR does not match" NIBOMO_INSTANCE_DIR=/elsewhere
static "no dev mailbox" "NIBOMO_DEV_MAILBOX=true" NIBOMO_DEV_MAILBOX=false
static "public gateway bind" "bind 127.0.0.1" NIBOMO_GATEWAY_BIND=0.0.0.0
M="exactly one synthetic .internal or .home.arpa domain"
static "no email domain" "$M" -NIBOMO_ALLOWED_EMAIL_DOMAINS
static "real email domain" "$M" NIBOMO_ALLOWED_EMAIL_DOMAINS=gmail.com
static "reserved email domain (auth refuses it at send-code)" "$M" NIBOMO_ALLOWED_EMAIL_DOMAINS=example.test
static "reserved example.com email domain" "$M" NIBOMO_ALLOWED_EMAIL_DOMAINS=example.com
static "second domain after the synthetic one" "$M" NIBOMO_ALLOWED_EMAIL_DOMAINS=cardimg.nibomo-fixture.internal,nibomo.com
static "lookalike internal suffix" "$M" NIBOMO_ALLOWED_EMAIL_DOMAINS=x.internal.com
static "bare special-use suffix" "$M" NIBOMO_ALLOWED_EMAIL_DOMAINS=internal
static "allowlisted real address" "NIBOMO_ALLOWED_EMAILS must be empty" NIBOMO_ALLOWED_EMAILS=someone@gmail.com
static "real SMTP host" "captured mailbox" NIBOMO_SMTP_HOST=smtp.example.net
static "SMTP host unset" "captured mailbox" -NIBOMO_SMTP_HOST
static "SMTP submission port" "captured mailbox" NIBOMO_SMTP_PORT=587
static "SMTP over TLS" "captured mailbox" NIBOMO_SMTP_TLS_MODE=starttls
static "SMTP login" "NIBOMO_SMTP_USER must be empty" NIBOMO_SMTP_USER=relay
static "real base domain" "NIBOMO_BASE_DOMAIN must be a reserved" NIBOMO_BASE_DOMAIN=nibomo.com
static "AI proxy configured" "PROXY_BASE_URL must be empty" NIBOMO_AI_PROXY_BASE_URL=http://proxy:8317/v1
static "card images off" "NIBOMO_MCP_CARD_IMAGES_ENABLED=true" NIBOMO_MCP_CARD_IMAGES_ENABLED=false
static "user-key funding" "operator-funded only" NIBOMO_AI_PROVIDER=user-key
static "personal keys not sealed" "PERSONAL_KEYS=sealed" -NIBOMO_AI_PERSONAL_KEYS
static "no media bucket" "NIBOMO_MEDIA_BUCKET" -NIBOMO_MEDIA_BUCKET
static "no image tag" "fresh disposable tag" -NIBOMO_IMAGE_TAG
static "release-style image tag" "fresh disposable tag" NIBOMO_IMAGE_TAG=abc1234
static "another project's test tag" "fresh disposable tag" NIBOMO_IMAGE_TAG=test-other-fixture01
static "tag suffix too short" "fresh disposable tag" NIBOMO_IMAGE_TAG=test-nbcardimg-abc
static "tcp Docker endpoint" "local unix:///" NIBOMO_DOCKER_HOST=tcp://198.51.100.1:2375
static "ssh Docker endpoint" "local unix:///" NIBOMO_DOCKER_HOST=ssh://ops@198.51.100.1
static "dotdot socket path" "local unix:///" "NIBOMO_DOCKER_HOST=unix://${WORK}/../docker.sock"
static "socket path not a socket" "not a local Unix socket" "NIBOMO_DOCKER_HOST=unix://${WORK}/exits.log"

fixture; printf 'sk-proj-not-synthetic\n' > "$I/secrets/openai_api_key"; attempt "static: non-synthetic key"
if [[ "$rc" == 2 && ! -s "$WORK/docker.log" ]] && grep -q "synthetic sk-nibomo-test-operator" "$WORK/out" && ! grep -q "sk-proj-not-synthetic" "$WORK/out"; then
  ok "refused before docker: non-synthetic operator key, value not printed"
else bad "refused before docker: non-synthetic operator key (rc=$rc)"; fi
fixture; PATH="$WORK/bin:$PATH" bash "$SCRIPT" "$I" > "$WORK/out" 2>&1; rc=$?; printf '%s\t%s\n' "$rc" "static: no --build" >> "$WORK/exits.log"
if [[ "$rc" == 2 && ! -s "$WORK/docker.log" ]] && grep -q -- "--build is required" "$WORK/out"; then ok "refused before docker: no --build"; else bad "refused before docker: no --build (rc=$rc)"; fi
for pool in 10.213.7.0/23 10.213.7.16/24 not-a-cidr; do
  fixture; attempt "static: pool ${pool}" "--subnet-pool=${pool}"
  if [[ "$rc" == 2 && ! -s "$WORK/docker.log" ]] && grep -q "aligned IPv4 /24" "$WORK/out"; then ok "refused before docker: --subnet-pool=${pool}"; else bad "refused before docker: --subnet-pool=${pool} (rc=$rc)"; fi
done
fixture; attempt "static: unknown argument" --stop-everything
if [[ "$rc" == 2 && ! -s "$WORK/docker.log" ]]; then ok "refused before docker: unknown argument"; else bad "refused before docker: unknown argument (rc=$rc)"; fi
printf 'networks:\n  internal:\n    internal: true\n' > "$WORK/fixture.yml"
fixture; attempt "static: fixture compose override" "--fixture-compose=$WORK/fixture.yml"
if [[ "$rc" == 2 && ! -s "$WORK/docker.log" ]] && grep -q "not supported" "$WORK/out"; then
  ok "refused before docker: any --fixture-compose override"
else bad "refused before docker: --fixture-compose (rc=$rc)"; fi

# Environment overrides Compose would honour over the checked .env.
for var in NIBOMO_GATEWAY_BIND=0.0.0.0 COMPOSE_FILE=/tmp/x.yml DOCKER_HOST=tcp://198.51.100.1:2375 DOCKER_CONTEXT=remote NIBOMO_IMAGE_TAG=latest AI_TEST_FUNDING=user-key; do
  fixture
  PATH="$WORK/bin:$PATH" env "$var" bash "$SCRIPT" "$I" --build > "$WORK/out" 2>&1; rc=$?
  printf '%s\t%s\n' "$rc" "static: env ${var%%=*}" >> "$WORK/exits.log"
  if [[ "$rc" == 2 && ! -s "$WORK/docker.log" ]] && grep -q "${var%%=*} is set in the environment" "$WORK/out"; then
    ok "refused before docker: ${var%%=*} in the calling environment"
  else bad "refused before docker: ${var%%=*} in the environment (rc=$rc)"; fi
done

# Symlinked instance inputs and non-plain .env lines.
symlink_case() { # <name> <pattern> <setup command...>
  local name="$1" pattern="$2"; shift 2
  fixture; "$@"; attempt "static: $name"
  if [[ "$rc" == 2 && ! -s "$WORK/docker.log" ]] && grep -q -- "$pattern" "$WORK/out" && no_key; then
    ok "refused before docker: $name"
  else bad "refused before docker: $name (rc=$rc)"; fi
}
link_env() { mv "$I/.env" "$WORK/real.env"; ln -s "$WORK/real.env" "$I/.env"; }
link_key() { mv "$I/secrets/openai_api_key" "$WORK/real.key"; ln -s "$WORK/real.key" "$I/secrets/openai_api_key"; }
link_secrets() { mv "$I/secrets" "$WORK/real-secrets"; ln -s "$WORK/real-secrets" "$I/secrets"; }
link_dir() { mv "$I" "$WORK/real-inst"; ln -s "$WORK/real-inst" "$I"; }
export_line() { printf 'export NIBOMO_GATEWAY_BIND=0.0.0.0\n' >> "$I/.env"; }
spaced_line() { printf 'NIBOMO_GATEWAY_BIND = 0.0.0.0\n' >> "$I/.env"; }
dup_line() { printf 'NIBOMO_COMPOSE_PROJECT=nibomo\n' >> "$I/.env"; }
symlink_case "symlinked .env" "must be a regular file, not a symlink" link_env
symlink_case "symlinked key file" "must be a regular file, not a symlink" link_key
symlink_case "symlinked secrets dir" "secrets/ must be a real directory" link_secrets
symlink_case "symlinked instance dir" "no symlink component" link_dir
rm -rf "$WORK/real-inst" "$WORK/real.env" "$WORK/real.key" "$WORK/real-secrets"
symlink_case "export line in .env" "not KEY=value" export_line
symlink_case "spaced assignment in .env" "not KEY=value" spaced_line
symlink_case "duplicate key in .env" "more than once" dup_line

# Active context: must report exactly the pinned local socket; a failed inspect refuses.
fixture; printf 'tcp://198.51.100.1:2376\n' > "$WORK/state/context"; after_listing "active context is remote" "active Docker context endpoint is not"
fixture; printf 'unix:///run/user/1000/docker.sock\n' > "$WORK/state/context"; after_listing "active context is another socket" "active Docker context endpoint is not"
fixture; : > "$WORK/state/context-fail"; after_listing "context inspect fails" "could not inspect the active Docker context"
fixture; attempt "admissible: context checked first"
first_env="$(head -n 1 "$WORK/docker-env.log")"
if [[ "$(head -n 1 "$WORK/docker.log")" == "context inspect --format {{.Endpoints.docker.Host}}" && " $first_env " != *" DOCKER_HOST "* ]]; then
  ok "active context inspected first, without a DOCKER_HOST override"
else bad "context inspected first without DOCKER_HOST (env: ${first_env})"; fi

# Fresh image tag: an existing exact app image refuses; an unrelated tag of the same repo does not.
fixture; printf 'nibomo-selfhost-gateway:%s\n' "$TAG" > "$WORK/state/images"; after_listing "existing app image with the tag" "already exists"
fixture; printf 'nibomo-selfhost-backend:%s\n' "$TAG" > "$WORK/state/images"; after_listing "existing shared backend image" "app image nibomo-selfhost-backend:${TAG} already exists"

# Fresh-project checks: anything labelled with, or named after, the project refuses before `up`.
fixture; printf 'nbcardimg-postgres-1\tnbcardimg\n' > "$WORK/state/containers"; after_listing "existing labelled container" "already has container"
fixture; printf 'nbcardimg_pgdata\t\n' > "$WORK/state/volumes"; after_listing "existing unlabelled project volume" "already has volume"
fixture; printf 'renamed\tnbcardimg\n' > "$WORK/state/networks"; after_listing "existing labelled network" "already has network"
fixture; printf 'other-postgres-1\tother\n' > "$WORK/state/containers"; printf 'nbcardimg_ai-test\tnbcardimg\n' > "$WORK/state/networks"
after_listing "other projects ignored, own network refused" "already has network nbcardimg_ai-test"
fixture; : > "$WORK/state/ps-fail"; after_listing "failed listing is not empty" "could not list containers"

# Rendered config: confinement checked before `up`.
config_case() { # <name> <pattern> <node expression mutating c>
  fixture
  node -e 'const fs=require("fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));'"$3"';fs.writeFileSync(process.argv[1],JSON.stringify(c))' "$WORK/state/config.json"
  after_listing "$1" "$2"
}
config_case "backend on egress" "confined service backend is on non-internal network egress" 'c.services.backend.networks.egress=null'
config_case "external storage network" "network storage is external" 'c.networks.storage.external=true'
config_case "shared network name" "not nbcardimg_internal" 'c.networks.internal.name="shared"'
config_case "worker host network" "worker sets network_mode" 'c.services.worker.network_mode="host"'
config_case "gateway on all interfaces" "beyond 127.0.0.1" 'c.services.gateway.ports[0].host_ip="0.0.0.0"'
config_case "unrendered config" "did not render JSON" 'fs.writeFileSync(process.argv[1],"not json");process.exit(0)'
config_case "rendered release tag" "is not a built nibomo-selfhost" 'c.services.backend.image="nibomo-selfhost-backend:abc1234"'
config_case "external volume" "volume pgdata is external" 'c.volumes.pgdata.external=true'
config_case "host bind mount" "mounts a bind" 'c.services.objectstore.volumes.push({type:"bind",source:"/srv",target:"/x"})'
config_case "volume driver_opts" "volume objectdata sets driver_opts" 'c.volumes.objectdata.driver_opts={type:"none",o:"bind",device:"/srv"}'
config_case "auth SMTP to a real host" "auth SMTP_HOST does not render" 'c.services.auth.environment.SMTP_HOST="smtp.example.net"'
config_case "auth allowlist widened" "auth LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS does not render" 'c.services.auth.environment.LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS="cardimg.nibomo-fixture.internal,gmail.com"'
config_case "mailpit relay configured" "mailpit sets environment" 'c.services.mailpit.environment={MP_SMTP_RELAY_HOST:"smtp.example.net"}'
config_case "mailpit relay flag" "mailpit sets command" 'c.services.mailpit.command=["--smtp-relay-all"]'
config_case "unplanned subnet without a pool" "renders ipam" 'c.networks.edge.ipam={config:[{subnet:"10.9.0.0/28"}]}'

# Subnet pool: refusals by the planner and by the re-render, each after read-only calls only.
pool_case() { # <name> <pattern> <pool> [prep command]
  local name="$1" pattern="$2" pool="$3"; shift 3
  fixture; "$@"; attempt "read-only: $name" "--subnet-pool=${pool}"
  if [[ "$rc" == 2 ]] && grep -q -- "$pattern" "$WORK/out" && read_only_calls && ! grep -q ' up ' "$WORK/docker.log"; then
    ok "refused after read-only calls: $name"
  else bad "refused after read-only calls: $name (rc=$rc): $(tr '\n' ';' < "$WORK/docker.log")"; fi
}
pool_case "public pool" "not inside 10/8" 8.8.8.0/24 true
add_used_subnet() { printf '10.213.0.0/16 \n' >> "$WORK/state/subnets"; }
pool_case "pool overlaps an existing network" "overlaps existing Docker network subnet 10.213.0.0/16" 10.213.7.0/24 add_used_subnet
pool_case "re-render lacks the planned subnets" "renders ipam" 10.213.7.0/24 cp "$CONFIG_FIXTURE" "$WORK/state/config-overlay.json"
pool_case "re-render shifts one subnet" "network storage renders ipam" 10.213.7.0/24 \
  node -e 'const fs=require("fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));c.networks.storage.ipam.config[0].subnet="10.213.7.240/28";fs.writeFileSync(process.argv[1],JSON.stringify(c))' "$WORK/state/config-overlay.json"
pool_case "re-render makes backend egress" "confined service backend is on non-internal" 10.213.7.0/24 \
  node -e 'const fs=require("fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));c.services.backend.networks.egress=null;fs.writeFileSync(process.argv[1],JSON.stringify(c))' "$WORK/state/config-overlay.json"

fixture; attempt "admissible"
C="compose -p nbcardimg --env-file ${I}/.env -f ${SELFHOST}/compose.yml -f ${SELFHOST}/compose.ai.yml -f ${SELFHOST}/compose.devmail.yml -f ${SELFHOST}/compose.mcp-card-images.yml -f ${SELFHOST}/compose.ai-test.yml"
image_calls=()
for n in ai-test-provider auth backend gateway migrate objectstore-init; do
  image_calls+=("image ls --format {{.Repository}}:{{.Tag}} --filter reference=nibomo-selfhost-${n}:${TAG}")
done
expected=(
  "context inspect --format {{.Endpoints.docker.Host}}"
  "ps -a --format {{.Names}}	{{.Label \"com.docker.compose.project\"}}"
  "volume ls --format {{.Name}}	{{.Label \"com.docker.compose.project\"}}"
  "network ls --format {{.Name}}	{{.Label \"com.docker.compose.project\"}}"
  "${C} --profile ai config --format json"
  "${image_calls[@]}"
  "${C} --profile ai up -d --wait --wait-timeout 300 --build"
)
check_env() { # every docker call: only the scrubbed names; DOCKER_HOST = the pinned socket on all but context inspect
  local names n ok_env=true
  while read -r names; do
    for n in $names; do [[ "$n" =~ ^(PATH|HOME|PWD|OLDPWD|SHLVL|_|DOCKER_HOST|AI_TEST_FUNDING|AI_TEST_OPERATOR_KEY_SHA256)$ ]] || ok_env=false; done
  done < "$WORK/docker-env.log"
  [[ "$(tail -n +2 "$WORK/docker-env.log" | grep -vc ' DOCKER_HOST ')" == 0 ]] || ok_env=false
  echo "$ok_env"
}
no_mutation() { ! grep -qwE 'stop|kill|down|rm|restart|run|exec|create|prune|pull|push|tag' "$WORK/docker.log"; }
env_ok="$(check_env)"
if [[ "$rc" != 0 && "$(printf '%s\n' "${expected[@]}")" == "$(cat "$WORK/docker.log")" && "$env_ok" == true ]] && no_mutation && no_key; then
  ok "admissible fixture: context, fresh-project listings, rendered-config check, fresh-tag image checks, one up --build; scrubbed env; nothing else"
else
  bad "admissible fixture (rc=$rc, env_ok=${env_ok}): $(tr '\n' ';' < "$WORK/docker.log")"
fi

# Admissible with --subnet-pool: plan from all existing subnets, harness-written overlay, re-render, then up.
fixture; attempt "admissible with subnet pool" --subnet-pool=10.213.7.0/24
overlay="$(sed -n 's/^subnets (overlay \(.*\)): .*/\1/p' "$WORK/out")"
O="-f ${overlay}"
expected=(
  "${expected[@]:0:5}"
  "network ls -q"
  "network inspect -f {{range .IPAM.Config}}{{.Subnet}} {{end}} n1 n2"
  "${C} --profile ai config --format json"
  "${C} ${O} --profile ai config --format json"
  "${image_calls[@]}"
  "${C} ${O} --profile ai up -d --wait --wait-timeout 300 --build"
)
expected_overlay="networks:"
for pair in ai-test:0 app:16 edge:32 egress:48 internal:64 storage:80; do
  expected_overlay+=$'\n'"  ${pair%%:*}:"$'\n'"    ipam:"$'\n'"      config:"$'\n'"        - subnet: 10.213.7.${pair#*:}/28"
done
env_ok="$(check_env)"
if [[ "$rc" != 0 && "$overlay" == "$WORK/tmp/"*/subnets.yml && -f "$overlay" && ! -L "$overlay" && "$(stat -c %a "$overlay")" == 600 \
    && "$(cat "$overlay")" == "$expected_overlay" && "$(printf '%s\n' "${expected[@]}")" == "$(cat "$WORK/docker.log")" && "$env_ok" == true ]] && no_mutation && no_key; then
  ok "admissible with --subnet-pool: subnets-only overlay (0600, scratch), re-rendered and checked, then one up --build"
else
  bad "admissible with --subnet-pool (rc=$rc, env_ok=${env_ok}, overlay=${overlay}): $(tr '\n' ';' < "$WORK/docker.log")"
fi

echo "passes=${passes} failures=${failures} (raw exits: ${WORK}/exits.log)"
[[ "$failures" == 0 ]]
