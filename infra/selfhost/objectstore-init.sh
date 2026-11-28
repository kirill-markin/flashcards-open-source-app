#!/bin/sh
set -eu

endpoint=http://objectstore:9000
bucket="root/$MEDIA_BUCKET"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

root_key=$(cat /run/secrets/objectstore_root_access_key)
root_secret=$(cat /run/secrets/objectstore_root_secret_key)
app_key=$(cat /run/secrets/objectstore_app_access_key)
app_secret=$(cat /run/secrets/objectstore_app_secret_key)
for credential in "$root_key" "$root_secret" "$app_key" "$app_secret"; do
  case "$credential" in
    ""|*[!0-9a-f]*) printf 'Object store credentials must be nonempty hex strings.\n' >&2; exit 1 ;;
  esac
done

export RC_CONFIG_DIR="$work"
export RC_HOST_root="http://$root_key:$root_secret@objectstore:9000"
export RC_HOST_app="http://$app_key:$app_secret@objectstore:9000"

rc --quiet bucket create --ignore-existing "$bucket"
rc --quiet bucket anonymous set private "$bucket"

# The bundled rc has no lifecycle option for AbortIncompleteMultipartUpload.
# Put the complete rule set as one S3 update so repeated runs converge.
cat > "$work/lifecycle.xml" <<'XML'
<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Rule>
    <ID>media-staging</ID><Status>Enabled</Status>
    <Filter><Prefix>media/uploads/</Prefix></Filter>
    <Expiration><Days>7</Days></Expiration>
    <AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload>
  </Rule>
  <Rule>
    <ID>chat-staging</ID><Status>Enabled</Status>
    <Filter><Prefix>chat-files/uploads/</Prefix></Filter>
    <Expiration><Days>1</Days></Expiration>
  </Rule>
  <Rule>
    <ID>workspace-exports</ID><Status>Enabled</Status>
    <Filter><Prefix>workspace-exports/</Prefix></Filter>
    <Expiration><Days>1</Days></Expiration>
  </Rule>
</LifecycleConfiguration>
XML
s3() {
  printf 'user = "%s:%s"\n' "$root_key" "$root_secret" |
    curl --config - --aws-sigv4 'aws:amz:us-east-1:s3' --fail --silent --show-error --max-time 20 "$@"
}
lifecycle_url="$endpoint/$MEDIA_BUCKET?lifecycle"
s3 --request PUT --header 'Content-Type: application/xml' --data-binary "@$work/lifecycle.xml" "$lifecycle_url"
s3 "$lifecycle_url" > "$work/applied-lifecycle.xml"
if ! grep -q '<DaysAfterInitiation>1</DaysAfterInitiation>' "$work/applied-lifecycle.xml"; then
  printf 'RustFS did not retain the multipart abort rule.\n' >&2
  exit 1
fi

cat > "$work/cors.xml" <<XML
<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <CORSRule>
    <AllowedOrigin>$APP_ORIGIN</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <ExposeHeader>Accept-Ranges</ExposeHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
    <ExposeHeader>Content-Range</ExposeHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>x-amz-checksum-crc32</ExposeHeader>
    <ExposeHeader>x-amz-checksum-crc32c</ExposeHeader>
    <ExposeHeader>x-amz-checksum-sha256</ExposeHeader>
    <ExposeHeader>x-amz-checksum-type</ExposeHeader>
    <MaxAgeSeconds>3600</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>
XML
rc --quiet bucket cors set "$bucket" "$work/cors.xml"

cat > "$work/policy.json" <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
      "Resource": ["arn:aws:s3:::$MEDIA_BUCKET"]
    },
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetObject", "s3:PutObject", "s3:DeleteObject",
        "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"
      ],
      "Resource": ["arn:aws:s3:::$MEDIA_BUCKET/*"]
    }
  ]
}
JSON
policy=nibomo-media
rc --quiet admin policy create root "$policy" "$work/policy.json"
if ! rc --quiet admin user info root "$app_key" >/dev/null 2>&1; then
  # Create with a throwaway password so the persistent one stays out of argv.
  rc --quiet admin user add root "$app_key" "$(od -An -N20 -tx1 /dev/urandom | tr -d ' \n')"
fi
rc --quiet admin user passwd root "$app_key" --password-file /run/secrets/objectstore_app_secret_key
if ! rc --json admin user info root "$app_key" |
  jq -e --arg policy "$policy" '[.. | strings | select(split(",") | index($policy))] | length > 0' >/dev/null; then
  rc --quiet admin policy attach root "$policy" --user "$app_key"
fi
rc --quiet object list "app/$MEDIA_BUCKET/media/blobs/nibomo-init-probe/" >/dev/null

touch /tmp/objectstore-init-complete
printf 'Private media bucket, lifecycle, CORS and app credentials are ready.\n'
