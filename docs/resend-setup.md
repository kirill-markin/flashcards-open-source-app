# Resend setup for transactional email

Cognito issues login codes and its custom sender Lambda delivers them through Resend.
The HTTP backend uses the same Resend key for Nibomo billing messages and feedback notifications.

## Senders and replies

Setup generates `no-reply@mail.<domain>` for transactional mail. The separate
`updates.<domain>` subdomain is reserved for marketing.

Keep `CDK_RESEND_SENDER_EMAIL` set to `no-reply@mail.nibomo.com` for hosted Nibomo.
The [sender mapping](../apps/backend/src/shared/nibomoSenders.json) applies only to that
address. Other deployments keep their configured sender for all three purposes.

| Message | Hosted sender | Reply destination |
| --- | --- | --- |
| Cognito codes | `auth@mail.nibomo.com` | Sender |
| [Billing notices](stripe-subscriptions.md#product-billing-email-verification) | `billing@mail.nibomo.com` | Sender |
| Feedback notifications | `feedback@mail.nibomo.com` | Submitter’s account email when valid, otherwise the sender |

Before enabling these addresses, verify the sending domain in Resend, configure inbound
routes for all three addresses in Cloudflare and check [Apple relay registration](auth-service.md#provider-proof-setup).
Keep the original source registered while saved billing requests can still retry.

## Prerequisites

Keep `AWS_REGION`, `DOMAIN_NAME`, `RESEND_API_KEY`, `RESEND_ADMIN_API_KEY`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID` in root `.env` or export them in the current shell. `RESEND_API_KEY` is the send-only runtime key copied into AWS Secrets Manager; `RESEND_ADMIN_API_KEY` manages the domain and stays local ([`.env.example`](../.env.example)). Neither raw key is ever committed or stored in GitHub; CI/CD holds only the secret ARN and the sender email.

## One-time setup

1. Store the runtime Resend key in AWS Secrets Manager:

```bash
bash scripts/setup/setup-resend-secret.sh --region eu-central-1
```

2. Create or reuse the Resend transactional domain, write its DNS records to Cloudflare, and ask Resend to verify it. Add `--dry-run` first to preview the DNS changes without mutating Resend or Cloudflare:

```bash
bash scripts/setup/setup-resend-domain.sh --domain flashcards-open-source-app.com --subdomain mail
```

3. Populate any missing deploy-time config in GitHub Actions:

```bash
bash scripts/setup/setup-github.sh
```

4. Push the repo changes to `main` so CI/CD deploys the senders.
