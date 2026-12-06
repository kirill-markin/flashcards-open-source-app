# Back up, restore, and upgrade

Run the commands from the repository root in Bash. Define this function before
verifying a restored attachment. Keep the Compose settings in
`infra/selfhost/.env` and unset any matching shell exports.

```bash
selfhost_compose() {
  docker compose --project-name nibomo-selfhost \
    --env-file infra/selfhost/env.example --env-file infra/selfhost/.env \
    -f infra/selfhost/compose.yml "$@"
}
```

## Back up

Allow downtime. The backup verifies project ownership and refuses to run during
active migration, initialization, or one-off jobs. It stops writes and leaves
PostgreSQL up for the dump. A completed backup has a `SHA256SUMS` file covering
the database dump, roles, configuration, object archive, and verification files.

```bash
bash infra/selfhost/checkout-backup.sh "$HOME"
```

Keep the files together in protected off-server storage. The config archive
contains credentials and signing keys. Run `make selfhost-up` to resume service
after a routine backup. For a move, keep the original services stopped after
taking the final backup.

## Move to a replacement host

Have clients finish syncing. Take a final backup and leave the services it
stopped offline through cutover. Clients with cached DNS can still reach the
original host.

## Restore the backup

Use a fresh checkout on a replacement host with an empty Docker installation.
Use the revision in `revision` or a newer revision with this restore procedure.
Use the same domain to preserve client URLs.
Replace `/path/to/nibomo-backup` with the absolute path to the copied backup.
Keep the original host stopped and retain its volumes for recovery. For an
older backup, read [Recover from an older backup](#recover-from-an-older-backup)
before reconnecting devices.

```bash
bash infra/selfhost/checkout-restore.sh /path/to/nibomo-backup
```

Restore copies the backup into a private temporary directory and checks its
hashes before changing the target. Ensure the temporary filesystem has room
for the backup, or set `TMPDIR` to a directory on a larger filesystem.
Restore uses that copy to import roles, the database, and object files,
compares the restored row counts and object hashes, and settles unfinished AI
runs before clearing the guard.
The restore leaves only PostgreSQL running. Startup reapplies the app role
passwords from the saved secrets.

For a trusted historical checkout backup created without `SHA256SUMS` or the two
verification files, pass `--allow-unverified-legacy` to the same command. Keep
that backup's original dump, roles, config, object archive, and revision together.
This path can check archive structure and successful import. The source hashes
and row counts are unavailable, so verify sign-in, sync, and attachments after
startup before sending clients to the replacement host.

After a successful restore, point DNS at the replacement host and run
`make selfhost-up`. Leave the original stack stopped.

Run the [attachment check](#verify-a-restored-attachment) on the replacement host.

- **Linked accounts**. Check sign-in. From another
  client, edit a card and submit a review in a test deck. On a device that
  synced before the move, verify the edit and check the local review history.
- **Guests**. Keep the original installation or browser profile so it retains
  the credential for that workspace. From there, edit a card, submit a review,
  and confirm sync completes.

## Discard a partial restore

Run the matching command from the source checkout. The command confirms the
restore guard belongs to that configuration and removes the project's containers
and volumes before clearing the guard. Use the same Docker context or `DOCKER_HOST`
for checkout mode, or the original instance `.env` and network overlay for instance
mode.

```bash
bash infra/selfhost/compose.sh --checkout discard-restore
bash infra/selfhost/compose.sh /absolute/instance-dir discard-restore
```

The failed checkout or instance still contains credentials. Keep it private and
retry with a fresh checkout or instance directory. If restore stopped before it
could create the Docker restore guard, only the local configuration was written.
After confirming no restore is running, move the incomplete local configuration
aside before retrying.

### Clear an interrupted operation lock

Startup, backup, restore, discard, and other supported commands that change the
Docker project share a volume lock per project on the selected daemon. Wait for the active
operation to finish. If an interruption left `<project>_operator-lock` behind,
inspect it on that daemon and verify with every operator who uses it that the
operation and its Docker commands have stopped. Then remove only the lock with
`docker volume rm <project>_operator-lock` on that same endpoint. For an instance,
use `docker --host unix:///path/to/socket volume inspect` or `volume rm` with the
socket from its `.env` (default `unix:///var/run/docker.sock`). A separate restore
guard remains until a successful restore or discard. Avoid direct Compose
mutations and Docker volume pruning during operator operations.

## Verify a restored attachment

With the replacement stack running, download an existing attachment over HTTPS
and compare its SHA-256 with the restored database. This check uses the server's
storage credentials. Run it on the replacement host with `curl` installed once
its public media hostname is serving trusted HTTPS.

```bash
(
  set -euo pipefail
  row=$(selfhost_compose exec -T postgres psql -U flashcards_owner -d flashcards -At -F $'\t' -c '
    SELECT blob.storage_key, blob.sha256
    FROM content.media_assets AS asset
    JOIN content.media_blobs AS blob ON blob.media_blob_id = asset.media_blob_id
    WHERE asset.deleted_at IS NULL
    ORDER BY asset.media_asset_id LIMIT 1')
  if [[ -z "$row" ]]; then
    printf 'No attachments to check.\n'
    exit 0
  fi
  IFS=$'\t' read -r key expected <<< "$row"
  url=$(selfhost_compose exec -T backend node - "$key" <<'JS'
const { readFileSync } = require("node:fs");
const { GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { getMediaAssetsPresignS3Client, getMediaAssetsStorageConfig } =
  require("./dist/mediaAssets/storage/config");
process.env.MEDIA_ASSETS_S3_ACCESS_KEY_ID =
  readFileSync("/run/secrets/objectstore_app_access_key", "utf8").trim();
getSignedUrl(getMediaAssetsPresignS3Client(), new GetObjectCommand({
  Bucket: getMediaAssetsStorageConfig().bucketName, Key: process.argv[2],
}), { expiresIn: 60 }).then((url) => process.stdout.write(url)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
JS
  )
  file=$(mktemp)
  trap 'rm -f "$file"' EXIT
  status=$(printf 'url = "%s"\n' "$url" | curl --config - --fail --silent --show-error \
    --max-time 30 --output "$file" --write-out '%{http_code}')
  if [[ "$status" != 200 ]]; then
    printf 'Expected HTTP 200 for the restored attachment, got %s.\n' "$status" >&2
    exit 1
  fi
  actual=$(openssl dgst -sha256 < "$file" | awk '{print $NF}')
  if [[ "$actual" != "$expected" ]]; then
    printf 'Restored attachment checksum mismatch. Expected %s, got %s.\n' "$expected" "$actual" >&2
    exit 1
  fi
  printf 'Restored attachment download verified.\n'
)
```

## Recover from an older backup

Use this procedure when the latest database cannot be recovered. Existing
devices can keep sync cursors ahead of the restored server and miss changes.

Keep affected devices offline before restoring. Preserve their local data while
you save edits and reviews made after the backup. Standard exports read server
data, and a Nibomo ZIP contains cards and media without review history. Keep
any device with the only copy of pending work intact until that work is saved.

- **Linked accounts**. After preserving local changes, sign out on each device
  to clear old local data and sync cursors, then sign in to download the restored
  workspace. On web, use a fresh browser profile and sign into the same account.
  Run the same edit and review checks as for a planned move, then reapply saved work.
- **Guests**. Keep the original installation or browser profile and its
  credential. The backup must contain both the guest session and its workspace.
  A fresh installation or profile opens a different guest workspace. If the
  original guest has a stale cursor or the backup predates its session, keep the
  guest's local data intact and recover a newer server backup if available.

## Upgrade

Complete a backup first. On your deployment branch, run `git pull --ff-only`
and `make selfhost-up` to rebuild the services and apply migrations. Check
sign-in, sync, and media after startup. Use `make selfhost-down` for a routine
shutdown that keeps the data volumes.
