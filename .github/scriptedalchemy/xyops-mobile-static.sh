#!/bin/bash
# Mobile native checks from fork-ci.yml.
set -euo pipefail
export XCODE_DEFAULT_TOOLCHAIN_OVERRIDE=/Library/Developer/CommandLineTools
for tool in swiftlint ktlint detekt; do
  command -v "$tool" >/dev/null || { echo "Missing $tool from apps/mobile/Brewfile" >&2; exit 1; }
done

node_version=$(/usr/bin/jq -er '.engines.node' package.json)
[[ $node_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
node_home="$RUNNER_TEMP/node"
mkdir "$node_home"
(
  cd "$RUNNER_TEMP"
  archive="node-v$node_version-darwin-arm64.tar.gz"
  curl -fsSLO "https://nodejs.org/dist/v$node_version/$archive"
  curl -fsSL "https://nodejs.org/dist/v$node_version/SHASUMS256.txt" |
    awk -v archive="$archive" '$2 == archive' | shasum -a 256 -c -
  tar -xzf "$archive" --strip-components=1 -C "$node_home"
)
export PATH="$node_home/bin:$PATH"
export npm_config_cache="$XYOPS_CACHE/npm" npm_config_store_dir="$XYOPS_CACHE/pnpm"
pnpm_version=$(node -p 'require("./package.json").packageManager.replace(/^pnpm@/, "").split("+")[0]')
npm install --no-audit --no-fund --prefix "$RUNNER_TEMP/tools" "pnpm@$pnpm_version"
export PATH="$RUNNER_TEMP/tools/node_modules/.bin:$PATH"
pnpm install --frozen-lockfile --filter @t3tools/monorepo --filter @t3tools/mobile... --filter @t3tools/scripts...
node scripts/mobile-native-static-check.ts
