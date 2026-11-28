# How the self-hosted stack works

The stack starts PostgreSQL (`postgres`) and RustFS (`objectstore`). `migrate`
applies the database schema, and `objectstore-init` prepares the private media
bucket. The `auth` service handles sign-in, and `backend` runs the API, MCP, chat,
and scheduled maintenance. [Compose services](../../infra/selfhost/compose.yml)

The `gateway` runs Caddy and is the only service that publishes ports. It
requests HTTPS certificates for the five DNS names. [Gateway routes](../../infra/selfhost/Caddyfile)

| Host | Serves |
| --- | --- |
| `app.<domain>` | Web app |
| `api.<domain>/v1` | Sync, workspace operations, AI, and Agent REST API |
| `auth.<domain>` | Email sign-in and token endpoints |
| `mcp.<domain>/mcp` | MCP for external assistants |
| `media.<domain>` | Signed uploads and downloads for private media |

The self-host grants every user the highest entitlement tier. Billing, the admin
app, the public catalog, and hosted analytics exports are off. [Entitlements](../../apps/backend/src/billing/snapshot.ts), [scheduled jobs](../../apps/backend/src/deployment/standaloneScheduler.ts)

The bundled web app and phones using your custom server sync workspace and
account data directly to your server, independent of Nibomo's hosted service.
Sign-in mail goes through your SMTP provider, and AI requests go to your
configured provider. [AI settings](ai.md)

Installed mobile apps can still send crash telemetry according to their build
configuration. [iOS telemetry](../../apps/ios/Flashcards/Flashcards/Observability/Sentry/SentryConfiguration.swift), [Android telemetry](../../apps/android/app/src/main/java/com/flashcardsopensourceapp/app/observability/AndroidObservabilityStartup.kt)
