#!/usr/bin/env bash
# Adds one release's T3 API to the gh-pages branch, which also holds plugins/.
# Usage: publish-t3-api.sh <t3_api archive> <version> <git remote> <site URL>
set -euo pipefail
archive="$(realpath "$1")"
version="$2"
remote="$3"
site_url="${4%/}"

# Pages allows 1 GB, and a release needs about 10 MB. Older nightlies keep only their release asset.
keep_nightlies=60

site="$(mktemp -d)"
trap 'rm -rf "$site"' EXIT
cd "$site"
git init --quiet .
git fetch --quiet --depth=2 "$remote" gh-pages
base="$(git rev-parse FETCH_HEAD)"
git checkout --quiet -b gh-pages FETCH_HEAD

release="t3_api/v$version"
rm -rf "$release"
mkdir -p "$release"
tar -xzf "$archive" -C "$release"
jq -e --arg version "$version" '.version == $version' "$release/release.json" > /dev/null

# Newest first. A retried run can publish an older release last.
nightlies="$(cd t3_api && find . -mindepth 1 -maxdepth 1 -name 'v*-nightly.*' | sed 's|^\./||' | sort -rV)"
if [[ -n "$nightlies" ]]; then
  newest="${nightlies%%$'\n'*}"
  jq --arg url "$site_url/t3_api/$newest" '. + {url: $url}' "t3_api/$newest/release.json" > t3_api/nightly.json
  tail -n "+$((keep_nightlies + 1))" <<< "$nightlies" | while IFS= read -r old; do rm -rf "t3_api/$old"; done
fi

git add --all
if git diff --cached --quiet; then exit 0; fi
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
# Each release is about 4 MB of new objects. Replacing the previous API commit lets Git drop pruned files.
subject="Publish T3 API"
amend=()
if [[ "$(git log -1 --format=%s)" == "$subject"* ]]; then amend=(--amend); fi
git commit --quiet ${amend[@]+"${amend[@]}"} -m "$subject $version"
git push --quiet --force-with-lease="gh-pages:$base" "$remote" gh-pages
