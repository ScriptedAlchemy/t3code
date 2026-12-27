# Linux CI on xyOps

`t3forklinux` runs the Linux checks of Fork CI on ubuntu-main. Configure it as
a manual Shell Script event with [event.sh](event.sh) as its locked script, a
one-hour timeout, and the ubuntu-main server as its sole target. Declare
`ref` as a full commit SHA and `merge` as the PR's base branch. The shared
TraceDecay bridge supplies those parameters for the owner's own, same-repository
PRs and cancels obsolete runs.

The worker fetches only branches in ScriptedAlchemy/t3code. It loads the job
script from main and merges the requested commit into its base in a fresh
checkout, then applies Fork CI's change detector. The build, affected-package
tests, and 4 Web and 8 Server shards share one dependency install. The event log
lists the change decisions, each job's elapsed time, and the tail of any failing
job's output. Each Web shard has an independent loopback interface so browser
servers can bind the same test port from the shared checkout.

The worker needs Bash, Git, jq, curl, Node, Python 3 with PyYAML, unprivileged
network namespaces and iproute2, the Ubuntu native
build and Chromium libraries used by Fork CI, and a stable Rust toolchain with
rustfmt. Vite+ and the project's Node version are installed into the worker's
tool directory. The event runs as the unprivileged xyOps worker with a clean
environment. GitHub credentials stay with the bridge.
