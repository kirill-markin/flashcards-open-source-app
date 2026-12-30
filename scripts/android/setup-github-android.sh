#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO=""

# shellcheck disable=SC1091
source "${SCRIPT_DIR}/../lib/deploy-config.sh"
load_root_env

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "${REPO}" ]]; then
  REPO="${GITHUB_REPO:-}"
fi

if [[ -z "${REPO}" ]]; then
  REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
fi

has_variable() {
  local variable_name="$1"

  gh variable list --env production --repo "${REPO}" --json name --jq ".[] | select(.name == \"${variable_name}\") | .name" | grep -qx "${variable_name}"
}

set_or_delete_variable() {
  local variable_name="$1"
  local variable_value="$2"

  if [[ -n "${variable_value}" ]]; then
    gh variable set --env production "${variable_name}" --body "${variable_value}" --repo "${REPO}"
    return
  fi

  if has_variable "${variable_name}"; then
    gh variable delete --env production "${variable_name}" --repo "${REPO}"
  fi
}

set_secret_if_present() {
  local secret_name="$1"
  local secret_value="$2"

  if [[ -n "${secret_value}" ]]; then
    printf '%s' "${secret_value}" | gh secret set --env production "PROD_${secret_name}" --repo "${REPO}"
  fi
}

GCP_PROJECT_ID_VALUE="$(require_non_empty_value "${GCP_PROJECT_ID:-}" "Set GCP_PROJECT_ID in root .env before running setup-github-android.sh.")"
GCP_WORKLOAD_IDENTITY_PROVIDER_VALUE="$(require_non_empty_value "${GCP_WORKLOAD_IDENTITY_PROVIDER:-}" "Set GCP_WORKLOAD_IDENTITY_PROVIDER in root .env before running setup-github-android.sh.")"
GCP_SERVICE_ACCOUNT_EMAIL_VALUE="$(require_non_empty_value "${GCP_SERVICE_ACCOUNT_EMAIL:-}" "Set GCP_SERVICE_ACCOUNT_EMAIL in root .env before running setup-github-android.sh.")"
ANDROID_DEVICE_RUN_DEVICE_VALUE="$(require_non_empty_value "${ANDROID_DEVICE_RUN_DEVICE:-}" "Set ANDROID_DEVICE_RUN_DEVICE in root .env before running setup-github-android.sh.")"
ANDROID_DEVICE_RUN_COMPAT_DEVICES_VALUE="$(require_non_empty_value "${ANDROID_DEVICE_RUN_COMPAT_DEVICES:-}" "Set ANDROID_DEVICE_RUN_COMPAT_DEVICES in root .env before running setup-github-android.sh.")"
ANDROID_DEVICE_RUN_RESULTS_BUCKET_VALUE="$(require_non_empty_value "${ANDROID_DEVICE_RUN_RESULTS_BUCKET:-}" "Set ANDROID_DEVICE_RUN_RESULTS_BUCKET in root .env before running setup-github-android.sh.")"
GCP_PLAY_SERVICE_ACCOUNT_EMAIL_VALUE="${GCP_PLAY_SERVICE_ACCOUNT_EMAIL:-}"
ANDROID_PLAY_PACKAGE_NAME_VALUE="${ANDROID_PLAY_PACKAGE_NAME:-}"
ANDROID_SENTRY_DSN_VALUE="$(require_non_empty_value "${ANDROID_SENTRY_DSN:-}" "Set ANDROID_SENTRY_DSN in root .env before running setup-github-android.sh.")"
ANDROID_SENTRY_TRACES_SAMPLE_RATE_VALUE="${ANDROID_SENTRY_TRACES_SAMPLE_RATE:-}"
SENTRY_ORG_VALUE="$(require_non_empty_value "${SENTRY_ORG:-}" "Set SENTRY_ORG in root .env before running setup-github-android.sh.")"
SENTRY_ANDROID_PROJECT_VALUE="$(require_non_empty_value "${SENTRY_ANDROID_PROJECT:-}" "Set SENTRY_ANDROID_PROJECT in root .env before running setup-github-android.sh.")"
ANDROID_UPLOAD_KEYSTORE_BASE64_VALUE="${ANDROID_UPLOAD_KEYSTORE_BASE64:-}"
ANDROID_UPLOAD_KEYSTORE_PASSWORD_VALUE="${ANDROID_UPLOAD_KEYSTORE_PASSWORD:-}"
ANDROID_UPLOAD_KEY_ALIAS_VALUE="${ANDROID_UPLOAD_KEY_ALIAS:-}"
ANDROID_UPLOAD_KEY_PASSWORD_VALUE="${ANDROID_UPLOAD_KEY_PASSWORD:-}"
SENTRY_AUTH_TOKEN_VALUE="${SENTRY_AUTH_TOKEN:-}"

gh variable set --env production GCP_PROJECT_ID --body "${GCP_PROJECT_ID_VALUE}" --repo "${REPO}"
gh variable set --env production GCP_WORKLOAD_IDENTITY_PROVIDER --body "${GCP_WORKLOAD_IDENTITY_PROVIDER_VALUE}" --repo "${REPO}"
gh variable set --env production GCP_SERVICE_ACCOUNT_EMAIL --body "${GCP_SERVICE_ACCOUNT_EMAIL_VALUE}" --repo "${REPO}"
gh variable set --env production ANDROID_DEVICE_RUN_DEVICE --body "${ANDROID_DEVICE_RUN_DEVICE_VALUE}" --repo "${REPO}"
gh variable set --env production ANDROID_DEVICE_RUN_COMPAT_DEVICES --body "${ANDROID_DEVICE_RUN_COMPAT_DEVICES_VALUE}" --repo "${REPO}"
gh variable set --env production ANDROID_DEVICE_RUN_RESULTS_BUCKET --body "${ANDROID_DEVICE_RUN_RESULTS_BUCKET_VALUE}" --repo "${REPO}"
set_or_delete_variable GCP_PLAY_SERVICE_ACCOUNT_EMAIL "${GCP_PLAY_SERVICE_ACCOUNT_EMAIL_VALUE}"
set_or_delete_variable ANDROID_PLAY_PACKAGE_NAME "${ANDROID_PLAY_PACKAGE_NAME_VALUE}"
gh variable set --env production ANDROID_SENTRY_DSN --body "${ANDROID_SENTRY_DSN_VALUE}" --repo "${REPO}"
set_or_delete_variable ANDROID_SENTRY_TRACES_SAMPLE_RATE "${ANDROID_SENTRY_TRACES_SAMPLE_RATE_VALUE}"
gh variable set --env production SENTRY_ORG --body "${SENTRY_ORG_VALUE}" --repo "${REPO}"
gh variable set --env production SENTRY_ANDROID_PROJECT --body "${SENTRY_ANDROID_PROJECT_VALUE}" --repo "${REPO}"

set_secret_if_present ANDROID_UPLOAD_KEYSTORE_BASE64 "${ANDROID_UPLOAD_KEYSTORE_BASE64_VALUE}"
set_secret_if_present ANDROID_UPLOAD_KEYSTORE_PASSWORD "${ANDROID_UPLOAD_KEYSTORE_PASSWORD_VALUE}"
set_secret_if_present ANDROID_UPLOAD_KEY_ALIAS "${ANDROID_UPLOAD_KEY_ALIAS_VALUE}"
set_secret_if_present ANDROID_UPLOAD_KEY_PASSWORD "${ANDROID_UPLOAD_KEY_PASSWORD_VALUE}"
set_secret_if_present SENTRY_AUTH_TOKEN "${SENTRY_AUTH_TOKEN_VALUE}"

bash "${SCRIPT_DIR}/../setup/sync-release-config.sh" "$REPO"

echo "Android GitHub Actions variables configured for ${REPO}."
