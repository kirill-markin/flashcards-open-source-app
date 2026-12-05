#!/bin/sh
set -eu

# The first argument names the service role; the worker runs as the backend image's user.
role=$1
shift
case "$role" in
  worker) app_user=backend ;;
  *) app_user=$role ;;
esac

read_secret() {
  value=$(cat "/run/secrets/$1") || return 1
  if [ -z "$value" ]; then
    printf 'Required secret %s is empty.\n' "$1" >&2
    return 1
  fi
  printf '%s' "$value"
}

database_url() {
  password=$(read_secret "$2") || return 1
  case "$password" in
    *[!0-9a-f]*) printf 'Database password %s must be hex.\n' "$2" >&2; return 1 ;;
  esac
  printf 'postgresql://%s:%s@postgres:5432/flashcards' "$1" "$password"
}

# Local Compose keeps the host owner and mode on file secrets. Stage only the files
# the service reads in private tmpfs, then replace this process with the image's user.
stage_secrets() {
  for name do
    [ -n "$name" ] || continue
    cp "/run/secrets/$name" "/run/credentials/$name"
    chmod 600 "/run/credentials/$name"
    chown "$app_user" "/run/credentials/$name"
  done
}

# Personal-key sealing (compose.ai.yml) mounts this key for the API and the worker only.
sealed_key() {
  if [ -e /run/secrets/chat_credential_key ]; then printf chat_credential_key; fi
}

case "$role" in
  auth)
    DATABASE_URL=$(database_url auth_app db_auth_password)
    SESSION_ENCRYPTION_KEY=$(read_secret session_encryption_key)
    export DATABASE_URL SESSION_ENCRYPTION_KEY
    if [ "$AUTH_IDENTITY_PROVIDER" = local ]; then
      SMTP_URL=$(read_secret smtp_url)
      export SMTP_URL
      stage_secrets local_auth_signing_key oidc_signing_key
    fi
    ;;
  backend)
    case "$AUTH_IDENTITY_PROVIDER" in
      local) AUTH_MODE=local ;;
      none) AUTH_MODE=guest ;;
      *) printf 'AUTH_IDENTITY_PROVIDER must be local or none.\n' >&2; exit 1 ;;
    esac
    unset AUTH_IDENTITY_PROVIDER
    DATABASE_URL=$(database_url backend_app db_backend_password)
    REPORTING_DATABASE_URL=$(database_url reporting_readonly db_reporting_password)
    MEDIA_ASSETS_S3_ACCESS_KEY_ID=$(read_secret objectstore_app_access_key)
    export AUTH_MODE DATABASE_URL REPORTING_DATABASE_URL MEDIA_ASSETS_S3_ACCESS_KEY_ID
    if [ -s /run/secrets/openai_api_key ]; then
      OPENAI_API_KEY=$(read_secret openai_api_key)
      export OPENAI_API_KEY
    fi
    stage_secrets local_auth_public_key backend_csrf_secret chat_live_auth_secret objectstore_app_secret_key \
      "$(sealed_key)"
    ;;
  worker)
    DATABASE_URL=$(database_url backend_app db_backend_password)
    MEDIA_ASSETS_S3_ACCESS_KEY_ID=$(read_secret objectstore_app_access_key)
    export DATABASE_URL MEDIA_ASSETS_S3_ACCESS_KEY_ID
    if [ -s /run/secrets/openai_api_key ]; then
      OPENAI_API_KEY=$(read_secret openai_api_key)
      export OPENAI_API_KEY
    fi
    stage_secrets objectstore_app_secret_key "$(sealed_key)"
    ;;
  rustfs)
    stage_secrets objectstore_root_access_key objectstore_root_secret_key
    # The image prepares /data for this user. Named volumes inherit that ownership.
    ;;
  *)
    printf 'Unknown self-host service role %s.\n' "$role" >&2
    exit 1
    ;;
esac

chown "$app_user" /run/credentials
exec su -p -s /bin/sh "$app_user" -c 'exec "$@"' selfhost "$@"
