# Troubleshoot a self-hosted server

## Startup and connections

- **Setup rejects `.env`.** Check the setting named in the error. [Settings template](../../infra/selfhost/env.example)
- **Secrets are missing.** On a new install, rerun `make selfhost-setup`. On an
  existing install, recover the original secrets. [Backup and restore](backup-and-upgrade.md)
- **A service fails to start.** Run the log command below from the repository
  root. Check `postgres` and `migrate` for database errors, `objectstore` and
  `objectstore-init` for storage errors, and `gateway` for port or certificate errors.
- **Public HTTPS fails.** Check that all five DNS names resolve to the server and
  that TCP ports 80 and 443 reach Caddy. Check `gateway` logs for certificate
  issuance errors. `make selfhost-up` checks container readiness. Check public
  HTTPS separately.
- **A sign-in code never arrives.** Look for `local_smtp_delivery_failed` in the
  `auth` logs and check your allowlists and sender settings. [Sign-in settings](sign-in.md)
- **The phone rejects the server.** Use the base domain in **Settings → Server**.
  Confirm `https://api.<domain>/v1/health` and `https://auth.<domain>/health`
  both answer over HTTPS. [Client compatibility](../backend-web-deployment.md#client-compatibility)

```bash
docker compose --project-name nibomo-selfhost \
  --env-file infra/selfhost/env.example --env-file infra/selfhost/.env \
  -f infra/selfhost/compose.yml logs --tail=100
```

## Local smoke test

Run from an isolated test checkout with the [self-hosting installation tools](../self-hosting.md)
and the [repository's Node.js version](../../.nvmrc). The smoke overlay requires
Docker Compose v2.24.4 or later for [`!override`](https://docs.docker.com/reference/compose-file/merge/#replace-value).

```bash
SELFHOST_SMOKE=1 make selfhost-setup selfhost-up selfhost-smoke
```

The smoke uses the `nibomo-selfhost-smoke` project, random loopback ports,
Caddy's internal CA, and Mailpit. It checks local TLS, email-code sign-in, sync,
media, MCP, and guest mode. Check your public certificates, SMTP provider, and
optional AI provider on your own deployment. [Smoke checks](../../infra/selfhost/smoke.mjs)

Use the reported step and request ID, when available, to diagnose a failure.
Rerun the full command because the guest-mode check changes the test stack's sign-in mode.

Remove the disposable smoke stack and its volumes when finished.

```bash
SELFHOST_SMOKE=1 make selfhost-down SELFHOST_DOWN_ARGS=-v
```
