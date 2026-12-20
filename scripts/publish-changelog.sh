#!/usr/bin/env bash
# Run once per authorized public release, independent of platform-specific uploads.
set -euo pipefail
cd "$(dirname "$0")/.."
RELEASE_SHA=${1:?Expected the full release SHA}
VERSION=${2:?Expected the release version without v}
RELEASE_DIR=$(mktemp -d)
cleanup_changelog() {
  local artifact
  for artifact in notes.md changelog.json previous.json; do
    if [ -f "$RELEASE_DIR/$artifact" ]; then unlink "$RELEASE_DIR/$artifact"; fi
  done
  rmdir "$RELEASE_DIR"
}
trap cleanup_changelog EXIT

node scripts/release-changelog.mjs --sha "$RELEASE_SHA" --version "$VERSION" --out-dir "$RELEASE_DIR"
if [ "$(git rev-parse --verify "refs/tags/v$VERSION^{commit}")" != "$RELEASE_SHA" ]; then
  echo "Tag v$VERSION does not match the requested commit" >&2
  exit 1
fi

export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare
export RCLONE_CONFIG_R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:?}"
export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:?}"
export RCLONE_CONFIG_R2_ENDPOINT="https://${R2_ACCOUNT_ID:?}.r2.cloudflarestorage.com"
remote="r2:myagents-releases/update"
file="$RELEASE_DIR/changelog.json"
echo "Checking existing update/changelog.json on R2"
existing=$(rclone lsf "$remote/" --files-only --include '/changelog.json' --s3-no-check-bucket)
if [ -n "$existing" ]; then
  rclone cat "$remote/changelog.json" --s3-no-check-bucket > "$RELEASE_DIR/previous.json"
  node --input-type=module - "$RELEASE_DIR/previous.json" "$file" <<'NODE'
import { readFileSync } from 'node:fs';
import { verifyPublishedHistory } from './scripts/release-changelog.mjs';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
verifyPublishedHistory(read(process.argv[2]), read(process.argv[3]));
NODE
fi
if [ -z "$existing" ] || ! cmp -s "$file" "$RELEASE_DIR/previous.json"; then
  echo "Uploading v$VERSION to $remote/changelog.json"
  rclone copyto "$file" "$remote/changelog.json" --s3-no-check-bucket --ignore-times --header-upload 'Cache-Control: no-cache'
fi
echo "Verifying R2 content"
rclone cat "$remote/changelog.json" --s3-no-check-bucket | cmp - "$file"
echo "Verifying the public download domain"
curl -fsS --max-time 30 https://download.myagents.io/update/changelog.json | cmp - "$file"
echo "Verified update/changelog.json for v$VERSION on R2 and the public download domain"
