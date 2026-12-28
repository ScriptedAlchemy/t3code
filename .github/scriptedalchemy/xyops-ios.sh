#!/bin/bash
# The ios-interactions job of native-federation-build.yml: unsigned dev client on a simulator this job owns.
set -euo pipefail
export APP_VARIANT=development CI=1 EXPO_NO_DOTENV=1 NODE_OPTIONS=--max-old-space-size=4096
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
export T3_NATIVE_CLIENT_CACHE=off T3_NATIVE_CLIENT_VERBOSE=1
export npm_config_cache="$XYOPS_CACHE/npm" npm_config_store_dir="$XYOPS_CACHE/pnpm"
evidence="$RUNNER_TEMP/native-federation-device"
retained="$XYOPS_CACHE/ios-evidence"

xcrun --find xcodebuild
xcrun --sdk iphonesimulator --show-sdk-version
xcode_build=$(xcodebuild -version | awk '/^Build version / {print $3}')
test -n "$xcode_build"

node_version=$(/usr/bin/jq -er '.engines.node' package.json)
[[ $node_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
mkdir "$RUNNER_TEMP/node"
(
  cd "$RUNNER_TEMP"
  archive="node-v$node_version-darwin-arm64.tar.gz"
  curl -fsSLO "https://nodejs.org/dist/v$node_version/$archive"
  curl -fsSL "https://nodejs.org/dist/v$node_version/SHASUMS256.txt" |
    awk -v archive="$archive" '$2 == archive' | shasum -a 256 -c -
  tar -xzf "$archive" --strip-components=1 -C node
)
export PATH="$RUNNER_TEMP/node/bin:$PATH"
pnpm_version=$(node -p 'require("./package.json").packageManager.replace(/^pnpm@/, "").split("+")[0]')
npm install --no-audit --no-fund --prefix "$RUNNER_TEMP/tools" "pnpm@$pnpm_version"
export PATH="$GITHUB_WORKSPACE/node_modules/.bin:$RUNNER_TEMP/tools/node_modules/.bin:$PATH"
pnpm install --frozen-lockfile --filter @t3tools/monorepo --filter @t3tools/mobile... \
  --filter @t3tools/native-contract-fixture... --filter @t3tools/scripts... --filter t3...
(cd scripts && vp exec rs test run -c ../rstack.config.ts mobile-behavior)
(cd examples/plugin-thread-context && vp exec rslib build --config rslib.node.config.ts)

# Prepared clients are stored under a digest of their native inputs.
clients="$XYOPS_CACHE/native-clients-$xcode_build"
mkdir -p "$clients" "$retained" "$HOME/.cache/t3code/native-clients/artifacts"
ln -s "$clients" "$HOME/.cache/t3code/native-clients/artifacts/ios"
find "$XYOPS_CACHE"/native-clients-* "$retained" -mindepth 1 -maxdepth 1 -mtime +14 -exec rm -rf {} +
client_log="$RUNNER_TEMP/native-federation-client.log"
node scripts/mobile-native-client.ts ensure ios --app expo --prepare > "$client_log" 2>&1 || { tail -n 80 "$client_log"; exit 1; }

# The Mac runs one of these at a time, so any simulator with this name was left by an aborted job.
xcrun simctl list devices | sed -nE 's/^ *T3 federation [^(]*\(([0-9A-Fa-f-]{36})\).*/\1/p' |
  while read -r stale; do
    xcrun simctl shutdown "$stale" 2>/dev/null || true
    xcrun simctl delete "$stale"
  done
device=$(node --input-type=module <<'JS'
import { execFileSync } from "node:child_process";
import { selectIosSimulator } from "./scripts/mobile-behavior/ios-simulator.ts";
const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8" }).trim();
const { runtime, phone } = selectIosSimulator(JSON.parse(simctl("list", "--json")));
const udid = simctl("create", `T3 federation ${process.env.GITHUB_RUN_ID}`, phone.identifier, runtime.identifier);
if (!/^[0-9a-f-]{36}$/i.test(udid)) throw new Error("simctl did not return an owned simulator UDID");
console.log(udid);
JS
)
# What else uses the Mac while the simulator runs. A slow simulator misses the test runner's 10-second reads.
load_log="$RUNNER_TEMP/mac-load.log"
while kill -0 $$ 2>/dev/null; do
  date; uptime; sysctl -n vm.swapusage
  top -l 2 -s 1 -n 12 -o cpu -stats pid,user,cpu,state,command | tail -n 13
  sleep 20
done > "$load_log" 2>&1 &
load_pid=$!
# pgrep and pkill leave out this script, because it is their ancestor.
stop_job_processes() {
  pkill -f -- "$1" || return 0
  for _ in {1..20}; do
    pgrep -f -- "$1" >/dev/null || return 0
    sleep 0.5
  done
  pkill -KILL -f -- "$1" || true
}
finish() {
  local code=$? kept="$retained/$GITHUB_RUN_ID"
  kill "$load_pid" 2>/dev/null || true
  xcrun simctl shutdown "$device" || true
  xcrun simctl delete "$device" || true
  mkdir -p "$kept"
  cp -R "$evidence" "$HOME/.cache/t3code/native-clients/logs" "$client_log" "$load_log" "$kept" 2>/dev/null || true
  echo "Evidence kept for 14 days in $kept"
  # The device daemon and Metro outlive the test. While they write, the job folder cannot be deleted.
  stop_job_processes "${GITHUB_WORKSPACE%/src}/"
  if [[ $code != 0 ]]; then
    tail -n 160 "$load_log"
    find "$evidence" \( -name metro.log -o -name server.log -o -name 'remote-*.log' \) -exec tail -n 40 {} + || true
  fi
  exit "$code"
}
trap finish EXIT
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b
# iOS asks before a link opens the app, and the test often cannot read that prompt in time.
xcrun simctl spawn "$device" defaults write com.apple.launchservices.schemeapproval \
  'com.apple.CoreSimulator.CoreSimulatorBridge-->t3code-dev' -string com.t3tools.t3code.dev

node scripts/mobile-native-client.ts ensure ios "$device" --app expo
node scripts/check-native-federation-device.ts --platform ios --device "$device" --out "$evidence"
xcrun simctl uninstall "$device" com.t3tools.t3code.dev
node scripts/mobile-native-client.ts ensure ios "$device" --app expo
node scripts/check-native-federation-device.ts --server-read --platform ios --device "$device" --out "$evidence"
