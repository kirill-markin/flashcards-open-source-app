#!/usr/bin/env bash
set -euo pipefail

repo="${1:?Pass owner/repository}"
# Environment variables alone cannot prevent same-name repository inputs in vars.
config="$(gh variable list --repo "$repo" --env production --json name,value |
  jq -ce 'map({key:.name, value:.value}) | from_entries |
    select(.AWS_REGION and .CDK_DOMAIN_NAME and .CDK_SENTRY_DSN_SECRET_ARN)')"
ci_config="$(jq -ce 'with_entries(select(.key == "AWS_REGION" or (.key | startswith("CDK_")))) |
  del(.CDK_ADMIN_EMAILS, .CDK_DEMO_EMAIL_DOSTIP, .CDK_ALERT_EMAIL)' <<< "$config")"

printf '%s' "$ci_config" | gh secret set CI_CDK_CONFIG --repo "$repo" --env ci
printf '%s' "$config" | gh secret set RELEASE_CONFIG --repo "$repo" --env production
