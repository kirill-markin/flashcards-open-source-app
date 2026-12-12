# Self-host Nibomo

Use one Linux server with Docker and the Compose plugin, Git, `make`, and
OpenSSL. Have an SMTP account and a base domain such as example.net ready.
Choose a base domain whose first label differs from `api` and `auth` so Android
can derive the service hosts.

1. Point `app`, `api`, `auth`, `mcp`, and `media` under your domain to the server's
   public IP. You can use one wildcard DNS record instead.
2. Open inbound TCP ports 80 and 443 so Caddy can serve the app and obtain HTTPS certificates.
3. Run `git clone https://github.com/kirill-markin/flashcards-open-source-app.git`
   and `cd flashcards-open-source-app`. Run the remaining commands from this directory.
4. Run `make selfhost-setup` to create `infra/selfhost/.env` and generate the local secrets.
5. Edit `infra/selfhost/.env`. Replace the sample values below and set either allowlist or both.
   Single-quote values containing a literal `$`. See the [settings template](../infra/selfhost/env.example).

   ```dotenv
   NIBOMO_BASE_DOMAIN=example.net
   SMTP_URL='smtps://user:password@smtp.example.net:465'
   SMTP_FROM=nibomo@example.net
   LOCAL_AUTH_ALLOWED_EMAILS=you@example.net
   LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS=
   ```

6. Run `make selfhost-up`. Open `https://app.<domain>` and sign in with an allowed email address.
7. On iOS or Android, open **Settings → Server** and apply `https://<domain>` as the custom server.
   Sync any pending changes on your current server before switching.

## Instance directory (operator mode)

To keep the settings and secrets outside the checkout, pass an absolute directory on the make
command line, for example `make selfhost-setup INSTANCE=/opt/docker/containers/nibomo`, then edit
`<dir>/.env` and run `make selfhost-up INSTANCE=<dir>`. `selfhost-setup` also writes a `<dir>/Makefile`
that forwards `selfhost-check`, `selfhost-up`, `selfhost-status`, and `selfhost-logs` to this checkout.
Every Docker call then goes through [compose.sh](../infra/selfhost/compose.sh), which fixes the
project, env file, Docker socket, and Compose file list, and refuses a mismatch. `make selfhost-help`
lists the targets; [env.example](../infra/selfhost/env.example) lists the settings only this mode reads.

- AI defaults to `none`. Set `NIBOMO_AI_PROVIDER=openai` with `OPENAI_API_KEY` to enable the shared key
  and its worker. Select `user-key` for personal keys only. [AI settings](self-hosting/ai.md)
- An operator-run OpenAI-compatible proxy is reached only through `ai-relay`; set
  `NIBOMO_AI_PROXY_BASE_URL` and `NIBOMO_AI_PROXY_NETWORK`. The relay accepts only operator-funded calls. [compose.ai-proxy.yml](../infra/selfhost/compose.ai-proxy.yml)
- `NIBOMO_GATEWAY_BIND` (and the two port settings) moves the gateway listener, for example for a second
  instance on one host. [compose.gateway-bind.yml](../infra/selfhost/compose.gateway-bind.yml)
- If a settings change adds or removes a Compose overlay, run `bash infra/selfhost/compose.sh <dir> down`
  with the old `.env` before updating the settings. This applies when enabling or disabling the proxy
  or switching between the default and custom listener. For a funding change that keeps the same overlays,
  update `.env` and run `make selfhost-up INSTANCE=<dir>`. It removes the worker when shared funding is disabled.
- The default project name, `nibomo-selfhost`, is the one this checkout's own stack uses. Give an
  instance on the same host its own `NIBOMO_COMPOSE_PROJECT`; checkout-mode `selfhost-up` and
  `selfhost-down` refuse a project created from an instance `.env`.
- [backup.sh](../infra/selfhost/backup.sh) and [restore.sh](../infra/selfhost/restore.sh) take
  and restore a consistent copy of an instance; their headers list every check. Keep backups private.
  `restore.sh --start` needs `--gateway-port` and `--gateway-http-port` that differ from the source's.
- `NIBOMO_COMPOSE_NETWORK_FILE` (shell only) points at an overlay that only assigns private IPv4 subnets
  to `database`, `app`, `storage`, `edge`, `egress`, or `ai`. [Rules](../infra/selfhost/compose-lib.sh)

## Deployments of the earlier standalone fork

Instances created by the earlier standalone fork (Compose project `nibomo`, `.env` with
`NIBOMO_APP_HOST` and `NIBOMO_SMTP_HOST`) have no supported upgrade to this stack. Its database
migration refuses that schema, and `setup.sh --check` rejects that `.env`. Keep the old instance
on its existing release. Use a fresh instance directory and volumes for this stack.

## More

- [Optional AI settings](self-hosting/ai.md)
- [MCP card images](mcp-card-images.md#tool-and-configuration) (opt-in `NIBOMO_MCP_CARD_IMAGES_ENABLED`)
- [Sign-in, signup allowlists, and guest-only mode](self-hosting/sign-in.md)
- [Back up, restore, and upgrade](self-hosting/backup-and-upgrade.md)
- [How the stack works](self-hosting/how-it-works.md)
- [Troubleshooting and the local smoke test](self-hosting/troubleshooting.md)

Thanks to NorkzYT, farzinh, LuisUmina (Cardly), vichr-vita, and alphaserver777 for the forks that helped shape this setup.
