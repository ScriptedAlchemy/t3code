#!/bin/bash
# shellcheck disable=SC2329
set -euo pipefail

mirror=$1
trusted=$2
started=$SECONDS
sha=${ref:?Missing commit SHA}
profile=${profile:-fork}
merge=${merge:?Missing base branch}
base=$(git -C "$mirror" rev-parse --verify "refs/heads/$merge^{commit}")
if [[ -z $(git -C "$mirror" for-each-ref --contains "$sha" --count=1 refs/heads) ]]; then
  echo "$sha is not on a branch of ScriptedAlchemy/t3code" >&2
  exit 2
fi

mkdir -p "$HOME/jobs"
work=$(mktemp -d "$HOME/jobs/t3code-$JOB_ID.XXXXXX")
cleanup() {
  # Tests leave folders without write permission. A failed cleanup must not
  # change the job's result.
  chmod -R u+rwX -- "$work/temp" 2>/dev/null || true
  rm -rf -- "$work" || echo "Could not remove $work" >&2
}
trap cleanup EXIT
export CI=true RUNNER_OS=Linux RUNNER_ARCH=X64
export RUNNER_TEMP="$work/temp" TMPDIR="$work/temp/tmp" GITHUB_WORKSPACE="$work/src"
export GITHUB_STEP_SUMMARY="$work/temp/summary" GITHUB_ENV="$work/temp/env"
mkdir -p "$TMPDIR"

# A page in an endless loop never reaches its test's own time limit. Passing
# Server shards have taken 29 minutes on a busy machine.
part_limit=45m
step() {
  local label=$1 began=$SECONDS status=0
  shift
  set +e
  (set -e; "$@") >"$RUNNER_TEMP/$label.log" 2>&1
  status=$?
  set -e
  if (( status != 0 )); then
    tail -n 100 "$RUNNER_TEMP/$label.log" | sed 's/^/  /'
    (( status != 124 )) || echo "$label ran longer than $part_limit and was stopped"
    echo "FAIL $label ($((SECONDS - began))s, exit $status)"
  else
    echo "PASS $label ($((SECONDS - began))s)"
  fi
  return "$status"
}

checkout() {
  git clone --quiet --shared --no-checkout "$mirror" "$GITHUB_WORKSPACE"
  cd "$GITHUB_WORKSPACE"
  git sparse-checkout set --no-cone '/*' '!/.repos/' '!/apps/mobile/modules/t3-terminal/Vendor/**/*.a'
  git checkout --quiet --detach "$base"
  git -c user.name=xyOps -c user.email=xyops@localhost merge --quiet --no-ff --no-edit "$sha"
}
echo "Testing T3 Code $sha merged into $merge ($base)"
step checkout checkout
cd "$GITHUB_WORKSPACE"
export GITHUB_SHA
GITHUB_SHA=$(git rev-parse HEAD)

changes() {
  python3 -B .github/scripts/check-runner-labels.test.py
  python3 -B .github/scripts/check-runner-labels.py
  # The trusted detector reads the proposed checkout's workspace manifests.
  local entry
  for entry in "$GITHUB_WORKSPACE"/*; do
    ln -s -- "$entry" "$trusted/"
  done
  if git diff --name-only --no-renames -z "$base" HEAD >"$RUNNER_TEMP/changed-paths"; then
    node "$trusted/.github/scripts/ci-changes.cjs" --paths "$RUNNER_TEMP/changed-paths" >"$RUNNER_TEMP/gates"
  else
    node "$trusted/.github/scripts/ci-changes.cjs" >"$RUNNER_TEMP/gates"
  fi
}
gate() { ! grep -Fxq "$1=false" "$RUNNER_TEMP/gates"; }
case "$profile" in
  fork)
    step changes changes
    cat "$RUNNER_TEMP/gates"
    ;;
  native-bundles)
    native=(python3 -B "$trusted/.github/scriptedalchemy/xyops/native-bundles.py" "$trusted" "$base")
    decision=$("${native[@]}" changed)
    if [[ $decision == skip ]]; then
      echo "No paths changed that affect native federation bundles"
      exit 0
    fi
    ;;
  *)
    echo "Unknown xyOps profile $profile" >&2
    exit 2
    ;;
esac

node_version=$(jq -er .engines.node package.json)
pnpm_version=$(jq -er '.packageManager | capture("^pnpm@(?<version>[^+]+)").version' package.json)
vp_version=$(sed -nE 's/^  vite-plus: ([0-9][^ ]*)$/\1/p' pnpm-workspace.yaml)
version_pattern='^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$'
[[ $node_version =~ $version_pattern && $vp_version =~ $version_pattern && $pnpm_version =~ $version_pattern ]]
tools="$HOME/tools"
vp_home="$tools/t3-vp-$vp_version"
node_home="$tools/node-$node_version"
pnpm_home="$tools/pnpm-$pnpm_version"
export VP_DOWNLOAD_TIMEOUT=120
export NPM_CONFIG_CACHE="$HOME/cache/npm"
export pnpm_config_cache_dir="$HOME/.cache/pnpm"
toolchain() {
  mkdir -p "$tools"
  (
    flock 9
    if [[ ! -x $node_home/bin/node ]]; then
      archive="node-v$node_version-linux-x64.tar.xz"
      origin="https://nodejs.org/dist/v$node_version"
      cd "$RUNNER_TEMP"
      curl --retry 2 -fsSLO "$origin/$archive"
      curl --retry 2 -fsSLO "$origin/SHASUMS256.txt"
      grep -F "  $archive" SHASUMS256.txt | sha256sum -c -
      mkdir node-dist
      tar -xJf "$archive" -C node-dist --strip-components=1
      mv -T node-dist "$node_home" || [[ -x $node_home/bin/node ]]
    fi
    if [[ ! -x $pnpm_home/node_modules/.bin/pnpm ]]; then
      PATH="$node_home/bin:$PATH" npm install --prefix "$RUNNER_TEMP/pnpm" --no-audit --no-fund "pnpm@$pnpm_version"
      mv -T "$RUNNER_TEMP/pnpm" "$pnpm_home" || [[ -x $pnpm_home/node_modules/.bin/pnpm ]]
    fi
    if [[ ! -x $vp_home/node_modules/.bin/vp ]]; then
      PATH="$node_home/bin:$PATH" npm install --prefix "$RUNNER_TEMP/vp" --no-audit --no-fund "vite-plus@$vp_version"
      mv -T "$RUNNER_TEMP/vp" "$vp_home"
    fi
  ) 9>"$tools/t3-vp.lock"
}
step toolchain toolchain
export PATH="$node_home/bin:$vp_home/node_modules/.bin:$pnpm_home/node_modules/.bin:$HOME/.cargo/bin:$PATH"
[[ $(node -p process.versions.node) == "$node_version" ]]
if [[ $profile == native-bundles ]]; then
  step native-bundles-ios "${native[@]}" ios
  mkdir "$RUNNER_TEMP/android-bundles"
  RUNNER_TEMP="$RUNNER_TEMP/android-bundles" step native-bundles-android "${native[@]}" android
  exit 0
fi
step install vp install --frozen-lockfile

if gate build || gate rust || gate test_server; then
  step rust-toolchain rustup run stable rustfmt --version
fi
if gate build || gate test; then
  step electron vp run --filter @t3tools/desktop ensure:electron
fi
if gate test_web; then
  step chromium-web node apps/web/node_modules/playwright/cli.js install --only-shell chromium
  web_config=$(mktemp "$GITHUB_WORKSPACE/apps/web/.xyops-rstack.XXXXXX.ts")
  printf '/apps/web/%s\n' "${web_config##*/}" >> .git/info/exclude
  # Rstest otherwise derives one port from the shared checkout for every shard.
  cat > "$web_config" <<'TS'
import "./rstack.config.ts";
import { browserProject } from "./rstack.browser.ts";

browserProject.browser.port = 0;
TS
fi
if gate test_server; then
  step chromium-server node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium
fi

checks() {
  vp run check:changed "$base" --concurrency 1 --skip-tests
  if gate build; then
    vp run build:desktop
    node apps/desktop/scripts/verify-preload-bundle.mjs
  fi
  if gate release_smoke; then
    node scripts/release-smoke.ts
  fi
}
clients() {
  python3 -B .github/scripts/stage-preview-bundle.test.py
  node --test .github/scripts/check-nightly-release.test.cjs \
    .github/scripts/vercel-deployment-output.test.cjs .github/scripts/workflow-credentials.test.cjs
  if ! git diff --quiet "$base" HEAD -- scripts/metrics/server scripts/metrics/core; then
    # Execute the same bounded probe as GitHub, sourced from the trusted workflow.
    python3 - "$trusted" <<'PYTHON'
import os
import sys
from pathlib import Path

import yaml

workflow = yaml.safe_load((Path(sys.argv[1]) / ".github/workflows/fork-ci.yml").read_text())
probe, = (step for step in workflow["jobs"]["clients"]["steps"]
          if step.get("name") == "Measure Linux child memory attribution")
os.chdir(probe["working-directory"])
os.execl("/bin/bash", "bash", "-e", "-o", "pipefail", "-c", probe["run"])
PYTHON
  fi
  local -a filters=(--filter '!t3' --filter '!@t3tools/monorepo' --filter '!@t3tools/web')
  local -a packages
  local package
  read -r -a packages <<<"$(sed -n 's/^test_packages=//p' "$RUNNER_TEMP/gates")"
  if (( ${#packages[@]} > 0 )); then
    filters=()
    for package in "${packages[@]}"; do filters+=(--filter "$package"); done
  fi
  vp run --parallel --concurrency-limit 2 "${filters[@]}" test
}
rust() {
  local crate
  for crate in resource-monitor kde-snap-shot hyprland-snap-shot; do
    cargo +stable fmt --manifest-path "native/$crate/Cargo.toml" -- --check
    cargo +stable test --locked --jobs 8 --manifest-path "native/$crate/Cargo.toml"
  done
}

export base trusted
export -f gate checks clients rust
pids=()
start() {
  local label=$1
  shift
  # A new shell lets the limit cover functions, and keeps their errexit apart from the wait.
  # shellcheck disable=SC2016
  (step "$label" timeout --kill-after=30 "$part_limit" bash -euo pipefail -c '"$@"' bash "$@") &
  pids+=("$!")
}
start checks checks
if gate test; then start clients clients; fi
if gate test_web; then
  for shard in {1..4}; do
    start "web-$shard" vp run --filter @t3tools/web test \
      --config "$web_config" --shard "$shard/4" --pool.maxWorkers 2
  done
fi
if gate test_server; then
  for shard in {1..12}; do
    # Server fixtures use absolute paths under /tmp and /home. The worker
    # hides the host's /home, so give each shard an empty view of both paths.
    # Mounting needs capabilities that also bypass file permissions. Drop them
    # before the tests, which check what happens to unreadable files.
    shard_fs="$RUNNER_TEMP/server-$shard-fs"
    mkdir -p "$shard_fs/tmp" "$shard_fs/home"
    # shellcheck disable=SC2016
    start "server-$shard" unshare --user --map-current-user --keep-caps --mount \
      --propagation private --fork --kill-child \
      bash -ec '
        mount --bind "$1/tmp" /tmp
        mount --bind "$1/home" /home
        shift
        export TMPDIR=/tmp
        exec setpriv --ambient-caps=-all --inh-caps=-all --bounding-set=-all "$@"
      ' bash "$shard_fs" vp run --filter t3 test --shard "$shard/12" --pool.maxWorkers 1
  done
fi
if gate rust; then start rust rust; fi

result=0
for pid in "${pids[@]}"; do wait "$pid" || result=1; done
echo "T3 Code Linux CI finished in $((SECONDS - started))s (exit $result)"
exit "$result"
