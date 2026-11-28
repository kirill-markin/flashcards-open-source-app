# Back up, restore, and upgrade

Run the commands from the repository root in Bash. Define this function in each
shell where you run the procedures. Keep the Compose settings in
`infra/selfhost/.env` and unset any matching shell exports.

```bash
selfhost_compose() {
  docker compose --project-name nibomo-selfhost \
    --env-file infra/selfhost/env.example --env-file infra/selfhost/.env \
    -f infra/selfhost/compose.yml "$@"
}
```

## Back up

Allow downtime. The backup stops writes before dumping the database and archiving
the RustFS volume. PostgreSQL stays up for the dump.

```bash
(
  set -e
  umask 077
  backup_dir=$(mktemp -d "$HOME/nibomo-backup.XXXXXXXX")
  printf 'Backup directory: %s\n' "$backup_dir"
  selfhost_compose stop gateway backend auth objectstore
  selfhost_compose exec -T postgres pg_dump -U flashcards_owner -d flashcards -Fc \
    > "$backup_dir/flashcards.dump"
  selfhost_compose exec -T postgres pg_dumpall -U flashcards_owner --roles-only --no-role-passwords \
    > "$backup_dir/roles.sql"
  docker volume inspect nibomo-selfhost_objectdata >/dev/null
  docker run --rm --network none --mount type=volume,src=nibomo-selfhost_objectdata,dst=/data,readonly \
    alpine:3 tar -C /data -czf - . > "$backup_dir/objectdata.tar.gz"
  tar -C infra/selfhost -czf "$backup_dir/config.tar.gz" .env secrets
  git rev-parse HEAD > "$backup_dir/revision"
)
```

Keep the files together in protected off-server storage. The config archive
contains credentials and signing keys. Run `make selfhost-up` to resume service
after a routine backup. For a move, keep the original services stopped after
taking the final backup.

## Move to a replacement host

Have clients finish syncing. Take a final backup and keep the original server's
gateway, backend, auth, and object store stopped through cutover. Otherwise
clients with cached DNS can still write to the original database.

## Restore the backup

Use a fresh checkout at the revision in `revision` on a replacement host with
an empty Docker installation. Use the same domain to preserve client URLs.
Replace `/path/to/nibomo-backup` with the absolute path to the copied backup.
Keep the original host stopped and retain its volumes for recovery. For an
older backup, read [Recover from an older backup](#recover-from-an-older-backup)
before reconnecting devices.

```bash
(
  set -euo pipefail
  umask 077
  backup_dir=/path/to/nibomo-backup
  if docker volume inspect nibomo-selfhost_pgdata >/dev/null 2>&1 ||
     docker volume inspect nibomo-selfhost_objectdata >/dev/null 2>&1; then
    printf 'Restore requires a target without existing Nibomo data volumes.\n' >&2
    exit 1
  fi
  test ! -e infra/selfhost/.env
  test ! -e infra/selfhost/secrets
  tar -C infra/selfhost -xzpf "$backup_dir/config.tar.gz"
  sh infra/selfhost/setup.sh --check
  selfhost_compose create postgres objectstore
  selfhost_compose up --wait --wait-timeout 180 postgres
  sed '/^CREATE ROLE flashcards_owner;$/d' "$backup_dir/roles.sql" |
    selfhost_compose exec -T postgres psql -U flashcards_owner -d postgres -v ON_ERROR_STOP=1
  selfhost_compose exec -T postgres pg_restore -U flashcards_owner -d postgres \
    --clean --if-exists --create --exit-on-error \
    < "$backup_dir/flashcards.dump"
  docker volume inspect nibomo-selfhost_objectdata >/dev/null
  docker run --rm -i --network none --mount type=volume,src=nibomo-selfhost_objectdata,dst=/data \
    alpine:3 tar -C /data -xzpf - < "$backup_dir/objectdata.tar.gz"
)
```

PostgreSQL creates `flashcards_owner` when the empty volume starts. The role dump
supplies the other roles. The restore replaces the empty database and restores
its privileges and settings. Startup reapplies the app role passwords from the
saved secrets. If the restore fails partway through, keep that stack offline
and retry on an empty target.

After a successful restore, point DNS at the replacement host and run
`make selfhost-up`. Leave the original stack stopped.

Run the [attachment check](#verify-a-restored-attachment) on the replacement host.

- **Linked accounts**. Check sign-in. From another
  client, edit a card and submit a review in a test deck. On a device that
  synced before the move, verify the edit and check the local review history.
- **Guests**. Keep the original installation or browser profile so it retains
  the credential for that workspace. From there, edit a card, submit a review,
  and confirm sync completes.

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
