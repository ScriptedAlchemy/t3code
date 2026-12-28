#!/bin/bash
# xyOps Shell Script event. Always load the job code from the fork's main branch.
set -euo pipefail
# Wait for room on ubuntu-main. TraceDecay installs this check.
if [[ -x /usr/local/bin/ci-admit ]]; then /usr/local/bin/ci-admit 900 || true; fi
exec /usr/bin/env -i HOME="$HOME" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
  ref="${ref:-}" merge="${merge:-main}" profile="${profile:-fork}" JOB_ID="${JOB_ID:-manual}" /bin/bash -euo pipefail <<'BOOTSTRAP'
[[ $ref =~ ^[0-9a-f]{40}$ && $JOB_ID =~ ^[a-zA-Z0-9_-]+$ ]]
git check-ref-format "refs/heads/$merge"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
mirror="$HOME/cache/git/t3code.git"
mkdir -p "${mirror%/*}"
# TraceDecay uses this mirror too. Only fetch branches from the trusted fork.
(
  flock 9
  [[ -d $mirror ]] || git init --quiet --bare "$mirror"
  git -C "$mirror" fetch --quiet --no-tags --prune https://github.com/ScriptedAlchemy/t3code.git \
    '+refs/heads/*:refs/heads/*'
) 9>"${mirror%.git}.lock"

trusted=$(mktemp -d)
trap 'rm -rf -- "$trusted"' EXIT
git -C "$mirror" archive refs/heads/main .github/scriptedalchemy/xyops | tar -x -C "$trusted"
git -C "$mirror" archive refs/heads/main .github/workflows/fork-ci.yml \
  .github/workflows/native-federation-build.yml .github/scripts/ci-changes.cjs | tar -x -C "$trusted"
bash "$trusted/.github/scriptedalchemy/xyops/linux.sh" "$mirror" "$trusted"
BOOTSTRAP
