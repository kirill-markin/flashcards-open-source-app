#!/usr/bin/env bash
# Synthetic test of `setup.sh --check`: the per-instance CSRF secret, and SMTP without TLS accepted only
# for the isolated development mailbox (SMTP_URL ?requireTLS=false).
# Runs the real setup.sh against a throwaway instance; no Docker.
#
#   bash infra/selfhost/tests/setup-check.sh <absolute empty scratch directory>
# shellcheck disable=SC2016  # bash -c bodies are single-quoted on purpose; arguments come as $0..$n
set -uo pipefail

SETUP="$(cd "$(dirname "$0")/.." && pwd -P)/setup.sh"
WORK="${1:?usage: setup-check.sh <absolute empty scratch directory>}"
[[ "$WORK" == /* && -d "$WORK" && -z "$(ls -A "$WORK")" ]] || { echo "need an empty absolute directory" >&2; exit 2; }
WORK="$(cd "$WORK" && pwd -P)"
I="$WORK/inst"
passes=0
failures=0

sh "$SETUP" "$I" > "$WORK/setup.out" 2>&1 || { cat "$WORK/setup.out"; exit 1; }
cp "$I/.env" "$WORK/env.base"

# A valid production-shaped .env, then the dev-mailbox shape, each edited per case (-KEY drops KEY).
configure() {
  cp "$WORK/env.base" "$I/.env"
  local kv key
  for kv in NIBOMO_BASE_DOMAIN=study.example.test 'SMTP_URL=smtps://mailer:pw@smtp.example.test:465' \
      SMTP_FROM=nibomo@example.test LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS=example.test "$@"; do
    key="${kv%%=*}"; key="${key#-}"
    grep -v "^${key}=" "$I/.env" > "$I/.env.tmp" && mv "$I/.env.tmp" "$I/.env"
    [[ "$kv" == -* ]] || printf '%s\n' "$kv" >> "$I/.env"
  done
}
DEV=(NIBOMO_COMPOSE_PROJECT=nibomo-selftest 'SMTP_URL=smtp://mailpit:1025/?requireTLS=false'
  NIBOMO_DEV_MAILBOX=true NIBOMO_GATEWAY_BIND=127.0.0.1)

expect() {
  local want="$1" name="$2" pattern="${3:-}" rc
  sh "$SETUP" --check "$I" > "$WORK/out" 2>&1; rc=$?
  if [[ "$want" == ok && "$rc" == 0 ]] || [[ "$want" == refuse && "$rc" != 0 && -n "$pattern" ]] \
      && { [[ -z "$pattern" ]] || grep -q -- "$pattern" "$WORK/out"; }; then
    echo "PASS $name"; passes=$((passes + 1))
  else
    echo "FAIL $name (rc=$rc)"; sed 's/^/    | /' "$WORK/out"; failures=$((failures + 1))
  fi
}

check() { local name="$1"; shift; if "$@"; then echo "PASS $name"; passes=$((passes + 1)); else echo "FAIL $name"; failures=$((failures + 1)); fi; }
check "setup generates a private secrets/backend_csrf_secret (0600)" \
  bash -c '[[ -s "$0" && "$(stat -c %a "$0")" == 600 ]]' "$I/secrets/backend_csrf_secret"
before="$(sha256sum < "$I/secrets/backend_csrf_secret")"
sh "$SETUP" "$I" > "$WORK/setup2.out" 2>&1
check "re-run keeps the CSRF secret" bash -c '[[ "$(sha256sum < "$0")" == "$1" ]]' "$I/secrets/backend_csrf_secret" "$before"

configure;                                  expect ok     "production TLS instance passes"
configure "NIBOMO_AI_PROVIDER=  'openai' # comment" "OPENAI_API_KEY='fixture\$with\\'quote # literal'"
expect ok "quoted provider and literal operator key pass"
configure 'OPENAI_API_KEY="${UNSET_KEY}"'
expect refuse "double-quoted interpolation is refused" "single-quote OPENAI_API_KEY"
configure "NIBOMO_AI_PROVIDER='none'garbage"
expect refuse "junk after a quoted value is refused" "invalid quoted value"
configure "NIBOMO_BASE_DOMAIN=$(printf '\342\200\203')study.example.test"
expect refuse "Unicode whitespace before a value is refused" "unsupported whitespace before value"
configure "${DEV[@]}";                      expect ok     "isolated dev mailbox with cleartext SMTP passes"
configure "${DEV[@]}" "NIBOMO_DEVMAIL_UI_PORT='65535' # custom port"
expect ok "isolated dev mailbox accepts a custom port"
for port in '' 0 65536 127.0.0.1:18025; do
  configure "${DEV[@]}" "NIBOMO_DEVMAIL_UI_PORT=$port"
  expect refuse "invalid dev mailbox port: ${port:-empty}" "must be a TCP port from 1 to 65535"
done
configure NIBOMO_DEVMAIL_UI_PORT=18026
expect refuse "custom port requires an isolated dev mailbox" "NIBOMO_DEVMAIL_UI_PORT needs NIBOMO_DEV_MAILBOX=true"
configure "${DEV[@]}" -NIBOMO_GATEWAY_BIND; expect refuse "dev mailbox with the default (all-address) bind" "NIBOMO_GATEWAY_BIND=127.0.0.1"
configure 'SMTP_URL=smtp://smtp.example.test:587/?requireTLS=false'; expect refuse "cleartext SMTP without dev mailbox" "isolated development mailbox only"
configure 'SMTP_URL=smtp://smtp.example.test:587/?ignoreTLS=true'; expect refuse "ignoreTLS without dev mailbox" "isolated development mailbox only"
configure 'SMTP_URL=smtp://smtp.example.test:587/?requireTLS=0'; expect refuse "requireTLS=0 without dev mailbox" "isolated development mailbox only"
configure 'SMTP_URL=smtp://smtp.example.test:587/?requireTLS=true'; expect ok "explicit requireTLS=true passes"
configure 'SMTP_URL=smtp://smtp.example.test:587'; expect ok "STARTTLS smtp:// passes"
configure "${DEV[@]}" NIBOMO_DEV_MAILBOX=false; expect refuse "dev shape but mailbox off" "isolated development mailbox only"
configure "${DEV[@]}" 'SMTP_URL=smtp://smtp.example.com:1025/?requireTLS=false'; expect refuse "dev mailbox to a real SMTP host" "smtp://mailpit:1025"
configure "${DEV[@]}" 'SMTP_URL=smtp://mailpit:25/?requireTLS=false'; expect refuse "dev mailbox on another port" "smtp://mailpit:1025"
configure "${DEV[@]}" 'SMTP_URL=smtp://someone:pw@mailpit:1025/?requireTLS=false'; expect refuse "dev mailbox with SMTP login" "no login"
configure "${DEV[@]}" 'SMTP_URL=smtp://mailpit:1025'; expect refuse "dev mailbox requires the documented TLS option" "requireTLS=false"
configure "${DEV[@]}" 'SMTP_URL=smtp://mailpit:1025/?requireTLS=false&fixture=true'
expect refuse "dev mailbox with an extra SMTP option" "no login or extra parameters"
configure "${DEV[@]}" -NIBOMO_COMPOSE_PROJECT; expect refuse "dev mailbox in default project" "own NIBOMO_COMPOSE_PROJECT"
configure "${DEV[@]}" NIBOMO_COMPOSE_PROJECT=nibomo; expect refuse "dev mailbox in project nibomo" "own NIBOMO_COMPOSE_PROJECT"
configure "${DEV[@]}" NIBOMO_COMPOSE_PROJECT=nibomo-selfhost; expect refuse "dev mailbox in project nibomo-selfhost" "own NIBOMO_COMPOSE_PROJECT"
configure "${DEV[@]}" NIBOMO_GATEWAY_BIND=0.0.0.0; expect refuse "dev mailbox on a public bind" "NIBOMO_GATEWAY_BIND=127.0.0.1"
configure "${DEV[@]}" NIBOMO_DEV_MAILBOX=yes; expect refuse "unknown dev mailbox value" "must be true or false"
configure NIBOMO_APP_HOST=app.study.example.test; expect refuse "earlier fork host setting" "unknown setting NIBOMO_APP_HOST"
base_domain() { configure NIBOMO_BASE_DOMAIN="$1"; }
base_domain example-tailnet.ts.net; expect refuse "tailnet ts.net base (tailnet-wide cookies)" "must not be ts.net or under it"
base_domain ts.net;                 expect refuse "bare ts.net base" "must not be ts.net or under it"
base_domain node.example-tailnet.ts.net; expect refuse "base below a tailnet name" "must not be ts.net or under it"
base_domain study.example-ts.net;   expect ok     "base merely ending in ts.net text passes"
base_domain ts.net.example.test;    expect ok     "base merely containing ts.net passes"

configure
printf 'short\n' > "$I/secrets/backend_csrf_secret"
expect refuse "short CSRF secret" "backend_csrf_secret must hold at least 32"
rm -f "$I/secrets/backend_csrf_secret"
expect refuse "missing CSRF secret" "MISSING secrets/backend_csrf_secret"

echo "passes=${passes} failures=${failures}"
[[ "$failures" == 0 ]]
