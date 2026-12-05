#!/bin/sh
set -eu

# Usage: setup.sh [--check | --profiles] [<absolute-instance-dir>]
# Without an instance directory it works in this checkout (infra/selfhost/.env and secrets/), the
# layout `make selfhost-*` uses by default. With one (make ... INSTANCE=<dir>), the .env and secrets/
# live there and compose.sh runs the stack. It never overwrites an existing .env or secret.
# --profiles validates the checkout .env and prints the Compose profiles it needs ("ai" or nothing).
cd "$(dirname "$0")"
umask 077
selfhost_dir=$(pwd -P)

check_env() {
  [ -f .env ] || { printf 'Create %s/.env with make selfhost-setup.\n' "$PWD" >&2; return 1; }
  [ ! -L .env ] || { printf '.env must be a regular file.\n' >&2; return 1; }
  awk -v instance="$instance" -v print_profiles="$print_profiles" '
    function fail(message) {
      print ".env: " message
      failed = 1
      exit 1
    }
    function domain(name, labels, n, i) {
      n = split(name, labels, ".")
      if (n < 2 || length(name) > 247 || name ~ /\.$/) return 0
      for (i = 1; i <= n; i++)
        if (length(labels[i]) > 63 || labels[i] !~ /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/) return 0
      return 1
    }
    function list(key, is_email, entries, n, i, entry) {
      if (settings[key] == "") return
      n = split(settings[key], entries, ",")
      for (i = 1; i <= n; i++) {
        entry = entries[i]
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", entry)
        if (is_email ? entry !~ /^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$/ : !domain(tolower(entry)))
          fail(key " contains an invalid list entry.")
      }
    }
    # True when the URL query sets requireTLS to anything but true, or ignoreTLS to anything but false.
    function smtp_tls_off(url, query, params, n, i, name, value) {
      if (index(url, "?") == 0) return 0
      query = substr(url, index(url, "?") + 1)
      sub(/#.*/, "", query)
      n = split(query, params, "&")
      for (i = 1; i <= n; i++) {
        name = params[i]; value = ""
        if (index(name, "=")) { value = substr(name, index(name, "=") + 1); name = substr(name, 1, index(name, "=") - 1) }
        if (tolower(name) == "requiretls" && value != "true") return 1
        if (tolower(name) == "ignoretls" && value != "false") return 1
      }
      return 0
    }
    /^[[:space:]]*(#|$)/ { next }
    {
      line = $0
      sub(/\r$/, "", line)
      if (line !~ /^[A-Z][A-Z0-9_]*=/) fail("expected KEY=VALUE on line " NR ".")
      key = substr(line, 1, index(line, "=") - 1)
      if (key !~ /^(NIBOMO_BASE_DOMAIN|PUBLIC_SITE_BASE_URL|SMTP_URL|SMTP_FROM|LOCAL_AUTH_ALLOWED_EMAILS|LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS|ADMIN_EMAILS|AUTH_IDENTITY_PROVIDER|OPENAI_API_KEY|OPENAI_BASE_URL|OPENAI_MODEL|NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES|NIBOMO_MCP_CARD_IMAGES_ENABLED|NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT|NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT)$/ &&
          key !~ /^NIBOMO_(INSTANCE_DIR|INSTANCE_ID|COMPOSE_PROJECT|DOCKER_HOST|GATEWAY_BIND|GATEWAY_HTTP_PORT|GATEWAY_PORT|AI_PROVIDER|AI_PERSONAL_KEYS|AI_PROXY_BASE_URL|AI_PROXY_NETWORK|AI_PROXY_NETWORK_EGRESS|DEV_MAILBOX)$/)
        fail("unknown setting " key " on line " NR ".")
      # Settings only compose.sh reads: an instance directory (make ... INSTANCE=<dir>) is required.
      if (instance == "" && key ~ /^NIBOMO_(INSTANCE_DIR|INSTANCE_ID|COMPOSE_PROJECT|DOCKER_HOST|GATEWAY_|AI_|DEV_MAILBOX)/)
        fail(key " needs an instance directory (make <target> INSTANCE=<dir>); remove it from this checkout .env.")
      if (key in settings) fail("duplicate setting " key ".")
      value = substr(line, length(key) + 2)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
      single_quote = sprintf("%c", 39)
      quote = substr(value, 1, 1)
      if (quote == single_quote || quote == "\"") {
        tail = substr(value, 2)
        # Unescaped matching quote ends the setting. The remainder must be a comment or empty.
        pattern = "^([^" quote "\\\\]|\\\\.)*" quote
        if (!match(tail, pattern) || substr(tail, RLENGTH + 1) !~ /^[[:space:]]*(#.*)?$/)
          fail("invalid quoted value on line " NR ".")
        value = substr(tail, 1, RLENGTH - 1)
      } else {
        sub(/ +#.*$/, "", value)
        sub(/[[:space:]]+$/, "", value)
      }
      if (quote != single_quote && index(value, "$") > 0)
        fail("single-quote " key " to keep dollar signs literal.")
      if (quote == "\"" && index(value, "\\") > 0)
        fail("single-quote " key " to keep backslashes literal.")
      if (quote == single_quote)
        gsub("\\\\" single_quote, single_quote, value)
      settings[key] = value
    }
    END {
      if (failed) exit 1
      base = settings["NIBOMO_BASE_DOMAIN"]
      if (!domain(base) || base == "example.com" || base ~ /(^|\.)[0-9]+$/)
        fail("set NIBOMO_BASE_DOMAIN to your lowercase DNS domain.")
      # Session cookies are scoped to the base domain; Tailscale assigns names under ts.net.
      if (base == "ts.net" || base ~ /\.ts\.net$/)
        fail("NIBOMO_BASE_DOMAIN must not be ts.net or under it; use a domain whose app, api, auth, mcp and media names you control.")
      provider = ("AUTH_IDENTITY_PROVIDER" in settings) ? settings["AUTH_IDENTITY_PROVIDER"] : "local"
      if (provider != "local" && provider != "none")
        fail("AUTH_IDENTITY_PROVIDER must be local or none.")
      if (provider != "none") {
        if (settings["SMTP_URL"] !~ /^smtps?:\/\/[^\/?#[:space:]]+([\/?#]|$)/)
          fail("SMTP_URL must be an smtp:// or smtps:// URL with a host.")
        if (settings["SMTP_FROM"] == "") fail("set SMTP_FROM for email sign-in.")
        if (settings["LOCAL_AUTH_ALLOWED_EMAILS"] == "" && settings["LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS"] == "")
          fail("set LOCAL_AUTH_ALLOWED_EMAILS or LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS for email sign-in.")
      }
      list("LOCAL_AUTH_ALLOWED_EMAILS", 1)
      list("LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS", 0)
      list("ADMIN_EMAILS", 1)
      cap = "NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES"
      if (cap in settings && (settings[cap] !~ /^[1-9][0-9]*$/ || settings[cap] + 0 > 9007199254740991))
        fail(cap " must be a positive safe integer.")
      cards = settings["NIBOMO_MCP_CARD_IMAGES_ENABLED"]
      if (cards != "" && cards != "true" && cards != "false") fail("NIBOMO_MCP_CARD_IMAGES_ENABLED must be true or false.")
      # Operator-key card image ceilings (apps/backend/src/chat/cardImages/generationQuotaPolicy.ts).
      split("NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT", quotas, " ")
      for (i in quotas) {
        quota = settings[quotas[i]]
        if (quota != "" && quota != "unlimited" && (quota !~ /^[0-9]{1,6}$/ || quota + 0 < 1 || quota + 0 > 100000))
          fail(quotas[i] " must be empty, 1-100000 or unlimited.")
      }
      if ("OPENAI_BASE_URL" in settings && settings["OPENAI_BASE_URL"] !~ /^https?:\/\/[^@\/?#[:space:]]+(\/[^?#[:space:]]*)?$/)
        fail("OPENAI_BASE_URL must be an http:// or https:// URL.")
      if ("OPENAI_MODEL" in settings && settings["OPENAI_MODEL"] !~ /^[^[:space:]]+$/) fail("OPENAI_MODEL must be one model name.")
      if ("NIBOMO_GATEWAY_BIND" in settings && settings["NIBOMO_GATEWAY_BIND"] !~ /^([0-9]+(\.[0-9]+){3}|\[[0-9a-fA-F:]+\])$/)
        fail("NIBOMO_GATEWAY_BIND must be an IPv4 address or a bracketed IPv6 address.")
      split("NIBOMO_GATEWAY_HTTP_PORT NIBOMO_GATEWAY_PORT", ports, " ")
      for (i in ports)
        if (ports[i] in settings && (settings[ports[i]] !~ /^[1-9][0-9]{0,4}$/ || settings[ports[i]] + 0 > 65535))
          fail(ports[i] " must be a TCP port from 1 to 65535.")
      if ((("NIBOMO_GATEWAY_HTTP_PORT" in settings) || ("NIBOMO_GATEWAY_PORT" in settings)) && !("NIBOMO_GATEWAY_BIND" in settings))
        fail("NIBOMO_GATEWAY_HTTP_PORT and NIBOMO_GATEWAY_PORT need NIBOMO_GATEWAY_BIND.")
      key_set = settings["OPENAI_API_KEY"] != ""
      ai = key_set
      if (instance != "") {
        if (settings["NIBOMO_INSTANCE_DIR"] != instance) fail("NIBOMO_INSTANCE_DIR must be " instance ".")
        if (settings["NIBOMO_INSTANCE_ID"] !~ /^[A-Za-z0-9._:-]+$/ || length(settings["NIBOMO_INSTANCE_ID"]) > 200)
          fail("NIBOMO_INSTANCE_ID must be 1-200 letters, digits, . _ : - (setup.sh generates it).")
        if ("NIBOMO_COMPOSE_PROJECT" in settings && settings["NIBOMO_COMPOSE_PROJECT"] !~ /^[a-z0-9][a-z0-9_-]*$/)
          fail("NIBOMO_COMPOSE_PROJECT is invalid.")
        provider = settings["NIBOMO_AI_PROVIDER"]
        personal = settings["NIBOMO_AI_PERSONAL_KEYS"]
        if (provider == "" || provider == "none") {
          if (key_set) fail("OPENAI_API_KEY is set but NIBOMO_AI_PROVIDER is none; set it to openai or clear the key.")
          ai = 0
        } else if (provider == "openai") {
          if (!key_set) fail("NIBOMO_AI_PROVIDER=openai needs OPENAI_API_KEY.")
          ai = 1
        } else if (provider == "user-key") {
          if (key_set) fail("NIBOMO_AI_PROVIDER=user-key must not have an operator OPENAI_API_KEY.")
          ai = 1
        } else fail("NIBOMO_AI_PROVIDER must be none, openai or user-key.")
        if (personal != "" && !(personal == "sealed" && provider == "openai"))
          fail("NIBOMO_AI_PERSONAL_KEYS must be empty, or sealed with NIBOMO_AI_PROVIDER=openai.")
        mailbox = settings["NIBOMO_DEV_MAILBOX"]
        if (mailbox != "" && mailbox != "true" && mailbox != "false") fail("NIBOMO_DEV_MAILBOX must be true or false.")
        project = ("NIBOMO_COMPOSE_PROJECT" in settings) ? settings["NIBOMO_COMPOSE_PROJECT"] : ""
        if (mailbox == "true" && (project == "" || project == "nibomo" || project == "nibomo-selfhost"))
          fail("NIBOMO_DEV_MAILBOX=true needs its own NIBOMO_COMPOSE_PROJECT.")
        # The captured mailbox is the mailpit of compose.devmail.yml, reachable from this host only.
        if (mailbox == "true" && settings["SMTP_URL"] !~ /^smtp:\/\/mailpit:1025([\/?#]|$)/)
          fail("NIBOMO_DEV_MAILBOX=true needs SMTP_URL=smtp://mailpit:1025/?requireTLS=false (no login, no other host).")
        if (mailbox == "true" && settings["NIBOMO_GATEWAY_BIND"] != "127.0.0.1")
          fail("NIBOMO_DEV_MAILBOX=true needs NIBOMO_GATEWAY_BIND=127.0.0.1.")
      }
      # Sign-in codes travel by SMTP: smtp:// must upgrade with STARTTLS (smtpMailer.ts). Turning that
      # off in SMTP_URL is for the isolated development mailbox only.
      if (mailbox != "true" && smtp_tls_off(settings["SMTP_URL"]))
        fail("SMTP_URL turns off TLS (requireTLS/ignoreTLS); that is for the isolated development mailbox only (NIBOMO_DEV_MAILBOX=true).")
      if (print_profiles && ai) printf "ai\n" > "/dev/fd/3"
    }
  ' .env 3>&1 >&2 || return 1
  check_secrets || return 1
  [ -z "$instance" ] || check_ai_proxy
}

# Every secret setup writes must exist; the services refuse a short CSRF secret only at runtime.
check_secrets() {
  missing=0
  for name in db_owner_password db_backend_password db_auth_password db_reporting_password \
    session_encryption_key backend_csrf_secret chat_live_auth_secret objectstore_root_secret_key \
    objectstore_app_secret_key objectstore_root_access_key objectstore_app_access_key oidc_signing_key \
    local_auth_signing_key local_auth_public_key chat_credential_key; do
    if [ -L "secrets/$name" ] || [ ! -f "secrets/$name" ] || [ ! -s "secrets/$name" ]; then
      printf 'MISSING secrets/%s (run make selfhost-setup; it never overwrites)\n' "$name" >&2
      missing=1
    fi
  done
  [ "$missing" = 0 ] || return 1
  if [ "$(tr -d '[:space:]' < secrets/backend_csrf_secret | wc -c)" -lt 32 ]; then
    printf 'secrets/backend_csrf_secret must hold at least 32 characters (delete it and run make selfhost-setup).\n' >&2
    return 1
  fi
}

# The AI proxy rules compose.sh enforces on every call (compose-lib.sh), checked here before any Docker.
check_ai_proxy() {
  # shellcheck disable=SC2016
  problem=$(bash -c '. "$1/compose-lib.sh"; get() { nb_env_get .env "$1"; }
    project=$(get NIBOMO_COMPOSE_PROJECT)
    nb_ai_proxy_problem "$(get NIBOMO_AI_PROVIDER)" "$(get NIBOMO_AI_PERSONAL_KEYS)" "${project:-nibomo-selfhost}" \
      "$(get NIBOMO_AI_PROXY_BASE_URL)" "$(get NIBOMO_AI_PROXY_NETWORK)" "$(get NIBOMO_AI_PROXY_NETWORK_EGRESS)" "$(get OPENAI_MODEL)"
    if [ -n "$(get NIBOMO_AI_PROXY_BASE_URL)" ] && [ -n "$(get OPENAI_BASE_URL)" ]; then
      echo "set either NIBOMO_AI_PROXY_BASE_URL or OPENAI_BASE_URL, not both"; fi' check "$selfhost_dir") || return 1
  [ -z "$problem" ] || { printf '.env: %s\n' "$problem" >&2; return 1; }
}

usage() { printf 'Usage: %s [--check | --profiles] [<absolute-instance-dir>]\n' "$0" >&2; exit 2; }
mode=setup
case "${1-}" in
  --check) mode=check; shift ;;
  --profiles) mode=profiles; shift ;;
  -*) usage ;;
esac
[ "$#" -le 1 ] || usage
instance=
if [ "$#" -eq 1 ]; then
  case "$1" in
    /*) ;;
    *) printf 'The instance directory must be an absolute path.\n' >&2; exit 2 ;;
  esac
  case "$1" in
    *[!A-Za-z0-9/._-]* | *..* | *//*)
      printf 'The instance directory may use only letters, digits, / . _ - (no .., no //).\n' >&2; exit 2 ;;
  esac
  instance=${1%/}
  [ "$instance" != "$selfhost_dir" ] || instance=
fi
print_profiles=
case "$mode" in
  check)
    if [ -n "$instance" ]; then cd "$instance" || exit 1; fi
    check_env; exit ;;
  profiles)
    [ -z "$instance" ] || { printf 'compose.sh resolves profiles for an instance directory.\n' >&2; exit 2; }
    print_profiles=1
    check_env; exit ;;
esac

if [ -n "$instance" ]; then
  if [ -L "$instance" ]; then
    printf '%s must be a directory, not a symlink.\n' "$instance" >&2
    exit 1
  fi
  mkdir -p "$instance"
  cd "$instance"
fi
# An instance of the earlier standalone fork has no upgrade path (docs/self-hosting.md): change nothing.
if { [ -f .env ] && grep -qE '^(NIBOMO_APP_HOST|NIBOMO_SMTP_HOST|NIBOMO_IMAGE_TAG)=' .env; } ||
  [ -e secrets/local_auth_signing_key.pem ]; then
  printf '%s belongs to the earlier standalone fork; keep it on fork commit fa31c874 (docs/self-hosting.md).\n' "$PWD" >&2
  exit 1
fi

if [ ! -e .env ] && [ ! -L .env ]; then
  if [ -n "$instance" ]; then
    (set -C; { cat "$selfhost_dir/env.example"
      printf '\n# Instance binding, written once by setup.sh.\nNIBOMO_INSTANCE_DIR=%s\nNIBOMO_INSTANCE_ID=nibomo-%s\n' \
        "$instance" "$(openssl rand -hex 16)"; } > .env)
  else
    (set -C; cat env.example > .env)
  fi
fi
if [ -L .env ]; then
  printf '.env must be a regular file.\n' >&2
  exit 1
fi
chmod 600 .env
if [ -L secrets ]; then
  printf 'secrets must be a directory in this checkout.\n' >&2
  exit 1
fi
mkdir -p secrets
chmod 700 secrets

write_secret() {
  target="secrets/$1"
  shift
  if [ -L "$target" ]; then
    printf 'Secret %s must be a regular file.\n' "$target" >&2
    return 1
  fi
  if [ ! -e "$target" ]; then
    "$@" > "$temp_secret"
    if ! ln "$temp_secret" "$target"; then
      printf 'Could not install %s.\n' "$target" >&2
      return 1
    fi
    rm -f "$temp_secret"
  fi
  if [ ! -s "$target" ] || [ ! -f "$target" ]; then
    printf 'Secret %s must be a nonempty regular file.\n' "$target" >&2
    return 1
  fi
  chmod 600 "$target"
}

# A temporary file on the same filesystem lets ln install each complete secret
# without overwriting existing data, including after an interrupted setup.
temp_secret="secrets/.setup.$$"
trap 'rm -f "$temp_secret"' 0
trap 'exit 1' HUP INT TERM

for name in db_owner_password db_backend_password db_auth_password db_reporting_password \
  session_encryption_key backend_csrf_secret chat_live_auth_secret objectstore_root_secret_key objectstore_app_secret_key; do
  write_secret "$name" openssl rand -hex 32
done
for name in objectstore_root_access_key objectstore_app_access_key; do
  write_secret "$name" openssl rand -hex 12
done
write_secret oidc_signing_key openssl genrsa 2048
write_secret local_auth_signing_key openssl genrsa 2048
write_secret local_auth_public_key openssl pkey -in secrets/local_auth_signing_key -pubout
# Seals personal OpenAI keys (compose.ai.yml); unused unless an instance enables them.
write_secret chat_credential_key openssl rand 48
printf 'Local secrets are ready. Edit %s/.env, then run make selfhost-up.\n' "$PWD"
