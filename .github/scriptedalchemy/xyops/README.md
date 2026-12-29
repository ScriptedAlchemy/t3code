# Linux CI on xyOps

`t3forklinux` runs the Linux checks of Fork CI on ubuntu-main. Configure it as
a manual Shell Script event with [event.sh](event.sh) as its locked script, a
75-minute time limit that aborts the job, and the ubuntu-main server as its sole
target. The checks and each shard have 45 minutes of their own, so a hung test
fails with its log before the event's limit. Declare
`ref` as a full commit SHA and `merge` as the PR's base branch. The shared
TraceDecay bridge supplies those parameters for the owner's own, same-repository
PRs and cancels obsolete runs.

The worker fetches only branches in ScriptedAlchemy/t3code. It loads the job
script from main and merges the requested commit into its base in a fresh
checkout, then applies Fork CI's change detector. The build, affected-package
tests, and 4 Web and 12 Server shards share one dependency install. The event log
lists the change decisions, each job's elapsed time, and the tail of any failing
job's output. Each Web shard uses an OS-assigned browser port so the shards can
share the same checkout.

The worker needs Bash, Git, jq, curl, Node, Python 3 with PyYAML, the Ubuntu native
build and Chromium libraries used by Fork CI, and a stable Rust toolchain with
rustfmt. Vite+ and the project's Node version are installed into the worker's
tool directory. The event runs as the unprivileged xyOps worker with a clean
environment. GitHub credentials stay with the bridge.

## Native federation bundles

`t3nativebundles` checks the iOS and Android Hermes bundles from
native-federation-build.yml in one checkout. Configure it like `t3forklinux`,
one job at a time, with `profile=native-bundles` set before the `event.sh` body. The job reads
the commands and path filter from main's copy of that workflow, and exits early
when no matching path changed. Its status is informational. GitHub still runs
the same bundles, and the iOS and Android interaction jobs, under `run-ci`.

## iOS simulator interactions

`t3ios` runs [xyops-ios.sh](../xyops-ios.sh) on the MacBook Pro through the
isolated launcher in TraceDecay's `.github/tools/xyops`. It follows the
`ios-interactions` job of native-federation-build.yml, so change both together.
The simulator, its logs and the prepared dev client belong to the `xyops-ci`
account. Evidence stays there for 14 days under `~/cache/t3code/ios-evidence`.
When someone adds `run-ci` to the owner's pull request, the GitHub job `ios-xyops`
sets `t3-ios-ready`, waits for this result and removes the label. The bridge starts
the simulator only for that label, so Linux overflow cannot. GitHub still runs the
original job for manual dispatches and everyone else, so dispatch
native-federation-build.yml on the branch if the MacBook is unavailable.

`ios-xyops` counts only a status posted after its own request. The bridge runs a
finished commit again only after a retry request, described in TraceDecay's
`.github/tools/xyops/README.md`. Make that request before adding `run-ci` again.
Without a new run, the job fails after 10 minutes.

## Automatic Linux overflow

The bridge gives xyOps 90 seconds to start an owner PR's Linux job. Only a
full queue or an expired, unassigned job goes to GitHub. The bridge posts a
decision for the PR, head and base, then applies `t3-linux-ready` to trigger
Fork CI. A hosted decision runs the regular Ubuntu matrices. A local decision
must match a successful owner status for that exact xyOps job before Fork CI
can skip Linux tests. Both routes still require Fork Check, including affected
Mac jobs. The existing `run-ci` label remains a manual hosted run.

`Fork Check` is the required result for both routes. It verifies the
affected jobs in the same workflow. The bridge reads that result and
`Checks and build` directly for hosted builds. No separate workflow
needs to copy the result to a commit status.
