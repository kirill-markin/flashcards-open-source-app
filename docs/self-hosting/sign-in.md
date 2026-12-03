# Sign-in on a self-hosted server

## Email codes and signup

`LOCAL_AUTH_ALLOWED_EMAILS` and `LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS` are
comma-separated, case-insensitive signup lists. A new account needs a match in
either list. Domain entries match the full domain after `@`. Keep at least one
list populated in email mode. Existing active accounts can still sign in after
their email or domain is removed. [Signup rules](../../apps/auth/src/server/local/localConfig.ts), [existing accounts](../../apps/auth/src/server/local/localEmailOtp.ts)

Use your SMTP provider's URL and an authorized `SMTP_FROM` address. Percent-encode
reserved characters in the SMTP username and password. The mailer requests
STARTTLS for `smtp://` by default. [Mailer configuration](../../apps/auth/src/server/local/smtpMailer.ts)

After changing `SMTP_URL`, run `make selfhost-down` and `make selfhost-up` to
reload it. Allow brief downtime. The data volumes stay in place.

`ADMIN_EMAILS` is an optional comma-separated list of bootstrap admins. Omitting
it preserves existing bootstrap grants. Setting `ADMIN_EMAILS=` revokes those
grants. Apply changes with `make selfhost-up`. [Bootstrap grants](../../scripts/deploy/migrate.sh)

## Guest-only mode

Guest sessions start in a separate workspace. Keep email sign-in enabled for
users who still need their account workspaces. Before a switch, have users
verify sync and export any synced cards they want to keep as a separate copy.
Android's Nibomo ZIP import requires a linked account.

Have linked users sign out on all devices while email sign-in is still enabled.
Signing out clears the account data on each device. A device that stays signed in
can show a refresh error after the switch. To recover a stale sign-in, temporarily
re-enable email mode with `AUTH_IDENTITY_PROVIDER=local`, valid SMTP and allowlist
settings, and `make selfhost-up`. Have the user sync and sign out before switching again.

Set `AUTH_IDENTITY_PROVIDER=none` in `infra/selfhost/.env` and run
`make selfhost-up`. This mode can run with the SMTP and allowlist settings blank.
Open the app to start a guest session. Existing accounts stay on the server.
See [AI settings](ai.md) for personal keys.
