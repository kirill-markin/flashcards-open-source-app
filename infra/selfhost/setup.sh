#!/bin/sh
set -eu

cd "$(dirname "$0")"
umask 077

check_env() {
  [ -f .env ] || { printf 'Create .env from env.example with make selfhost-setup.\n' >&2; return 1; }
  awk '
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
    /^[[:space:]]*(#|$)/ { next }
    {
      line = $0
      sub(/\r$/, "", line)
      if (line !~ /^[A-Z][A-Z0-9_]*=/) fail("expected KEY=VALUE on line " NR ".")
      key = substr(line, 1, index(line, "=") - 1)
      if (key !~ /^(NIBOMO_BASE_DOMAIN|PUBLIC_SITE_BASE_URL|SMTP_URL|SMTP_FROM|LOCAL_AUTH_ALLOWED_EMAILS|LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS|ADMIN_EMAILS|AUTH_IDENTITY_PROVIDER|OPENAI_API_KEY|OPENAI_BASE_URL|OPENAI_MODEL|NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES)$/)
        fail("unknown setting " key " on line " NR ".")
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
      if ("OPENAI_BASE_URL" in settings && settings["OPENAI_BASE_URL"] !~ /^https?:\/\/[^@\/?#[:space:]]+(\/[^?#[:space:]]*)?$/)
        fail("OPENAI_BASE_URL must be an http:// or https:// URL.")
      if ("OPENAI_MODEL" in settings && settings["OPENAI_MODEL"] !~ /^[^[:space:]]+$/) fail("OPENAI_MODEL must be one model name.")
    }
  ' .env >&2
}

case "$#:${1-}" in
  1:--check) check_env; exit ;;
  0:) ;;
  *) printf 'Usage: %s [--check]\n' "$0" >&2; exit 2 ;;
esac

if [ ! -e .env ]; then
  (set -C; cat env.example > .env)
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
printf 'Local secrets are ready. Edit infra/selfhost/.env, then run make selfhost-up.\n'
