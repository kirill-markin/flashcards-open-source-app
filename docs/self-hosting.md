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

## More

- [Optional AI settings](self-hosting/ai.md)
- [Sign-in, signup allowlists, and guest-only mode](self-hosting/sign-in.md)
- [Back up, restore, and upgrade](self-hosting/backup-and-upgrade.md)
- [How the stack works](self-hosting/how-it-works.md)
- [Troubleshooting and the local smoke test](self-hosting/troubleshooting.md)

Thanks to NorkzYT, farzinh, LuisUmina (Cardly), vichr-vita, and alphaserver777 for the forks that helped shape this setup.
