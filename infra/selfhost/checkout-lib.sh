# shellcheck shell=bash

NB_CHECKOUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
NB_CHECKOUT_PROJECT=nibomo-selfhost

nb_resolve_checkout_docker() {
  # Pin the selected context for the duration of the operation, including lock release.
  NB_CHECKOUT_CONTEXT="${DOCKER_CONTEXT:-}"
  if [[ -z "$NB_CHECKOUT_CONTEXT" && -z "${DOCKER_HOST:-}" ]]; then
    NB_CHECKOUT_CONTEXT="$(docker context show)" || return
    [[ -n "$NB_CHECKOUT_CONTEXT" ]]
  fi
}

nb_checkout_docker() {
  if [[ -n "$NB_CHECKOUT_CONTEXT" ]]; then
    docker --context "$NB_CHECKOUT_CONTEXT" "$@"
  else
    docker "$@"
  fi
}

nb_checkout_compose() {
  COMPOSE_PROFILES="${NB_CHECKOUT_PROFILES-ai}" nb_checkout_docker compose \
    --project-name "$NB_CHECKOUT_PROJECT" --env-file "$NB_CHECKOUT_DIR/env.example" \
    --env-file "$NB_CHECKOUT_DIR/.env" -f "$NB_CHECKOUT_DIR/compose.yml" "$@"
}

nb_scrub_checkout_env() {
  unset COMPOSE_PROFILES COMPOSE_FILE COMPOSE_PROJECT_NAME NIBOMO_INSTANCE_DIR \
    NIBOMO_GATEWAY_BIND NIBOMO_GATEWAY_HTTP_PORT NIBOMO_GATEWAY_PORT NIBOMO_AI_PROVIDER \
    NIBOMO_BASE_DOMAIN SMTP_URL SMTP_FROM LOCAL_AUTH_ALLOWED_EMAILS LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS \
    ADMIN_EMAILS AUTH_IDENTITY_PROVIDER OPENAI_API_KEY OPENAI_BASE_URL OPENAI_MODEL \
    NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES PUBLIC_SITE_BASE_URL \
    NIBOMO_STANDALONE_GUEST_CHAT_ENABLED NIBOMO_STANDALONE_GUEST_CHAT_MONTHLY_MESSAGES \
    NIBOMO_STANDALONE_GUEST_CHAT_SHARED_DAILY_MESSAGES
}
