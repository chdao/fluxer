#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Attach files to the Forgejo release for this build version, creating the
# release (tag desktop-<version>) if it does not exist yet.
#
# Usage: attach-release.sh <version> <file>...
# Env:   RELEASE_TOKEN (Forgejo token with repo write)
#        GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_SHA (set by the runner)
set -euo pipefail

VERSION="$1"
shift

API="${GITHUB_API_URL%/}/repos/${GITHUB_REPOSITORY}"
TAG="desktop-${VERSION}"
AUTH="Authorization: token ${RELEASE_TOKEN}"

# The release object's first "id" field is the release id (later ones belong
# to nested user objects); keep parsing dependency-free so this also runs
# under Git Bash on the Windows runner.
extract_id() {
  grep -o '"id": *[0-9][0-9]*' | head -1 | grep -o '[0-9][0-9]*'
}

release_id=$(curl -sf -H "$AUTH" "${API}/releases/tags/${TAG}" 2>/dev/null | extract_id || true)

if [ -z "$release_id" ]; then
  body=$(printf '{"tag_name":"%s","target_commitish":"%s","name":"Fluxer Desktop %s","body":"Automated desktop build %s (commit %s).","prerelease":true}' \
    "$TAG" "${GITHUB_SHA}" "$VERSION" "$VERSION" "${GITHUB_SHA:0:10}")
  release_id=$(curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' -d "$body" "${API}/releases" | extract_id || true)
fi

if [ -z "$release_id" ]; then
  # Lost a create race or create failed; try the tag lookup once more.
  release_id=$(curl -sf -H "$AUTH" "${API}/releases/tags/${TAG}" | extract_id)
fi

echo "Release ${TAG} -> id ${release_id}"

# Upload via the canonical API base that Forgejo itself reports for the
# release (the runner-internal http://forgejo:3000 route drops large upload
# bodies; the canonical/public base handles them fine).
canonical=$(curl -s -H "$AUTH" "${API}/releases/${release_id}" \
  | grep -o '"url": *"[^"]*/releases/[0-9]*"' | head -1 | sed 's/.*"\(http[^"]*\)"/\1/')
UPLOAD_BASE="${canonical:-${API}/releases/${release_id}}"
echo "Upload base: ${UPLOAD_BASE}"

for file in "$@"; do
  name=$(basename "$file")
  # URL-encode the asset name; product names contain spaces.
  encoded=$(printf '%s' "$name" | sed 's/ /%20/g')
  echo "Uploading ${name} ($(du -h "$file" | cut -f1))"
  ok=""
  for attempt in 1 2 3; do
    set +e
    response=$(curl -sS -X POST -H "$AUTH" -F "attachment=@${file}" \
      -w '\nHTTP_STATUS:%{http_code}' --max-time 900 \
      "${UPLOAD_BASE}/assets?name=${encoded}" 2>&1)
    rc=$?
    set -e
    status="${response##*HTTP_STATUS:}"
    if [ "$rc" = "0" ] && [ "$status" = "201" ]; then
      ok=1
      break
    fi
    echo "upload attempt ${attempt} failed (curl rc=${rc}, HTTP ${status}): $(printf '%s' "$response" | head -c 300)"
    sleep 5
  done
  [ -n "$ok" ] || { echo "Giving up on ${name}"; exit 1; }
done
echo "Done."
