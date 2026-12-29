# What this fork changes

`main` follows [upstream T3 Code](https://github.com/pingdotgg/t3code) and has to stay easy to merge. New features are plugins from the [plugin repository](https://github.com/ScriptedAlchemy/t3-plugins). Keep core changes limited to plugin support, bug fixes, the fork’s build and release setup, and native discovery of paired machines.

- Never remove a feature that upstream ships, even when a plugin does the same. Upstream's version stays the default, and an enabled plugin takes over.
- When upstream fixes a bug that is listed here, take upstream's fix and remove ours.
- Update this page when a merge adds or removes a difference.

## Plugin system

- Loading, installing, updating and rolling back plugins and vaults, with their permissions, workers and storage: `apps/server/src/plugins`, `packages/plugin-api`, `packages/provider-core`
- Plugin places in the web, desktop and mobile clients, including the permission switches that must stay outside a plugin
- The host side of model comparisons, external history, Peekaboo and project code questions. The host checks consent before each use.

[pstack](../user/plugins.md#restore-pstack-after-an-update) owns its skills, roles and project note migration.
The host applies a saved opt-out before loading any plugin. Keep that check on desktop launch,
backend restart and rollback until upgrades from bundled pstack end. When the selection lock
is busy, the host keeps pstack off in memory and retries the write on the next start. An
unreadable selection still prevents loading any of its plugins.

## Reconnecting a paired machine

Keep local network discovery for [address changes](../user/remote-access.md).
Phones use Bonjour or Android network service discovery. Electron runs a bounded scan through
its desktop bridge. These clients need to find the paired server before they can load a plugin
from it. Both verify the server through the shared client runtime. Ordinary browsers have no
native scanner.

## Build and release

- Rstest and Rsbuild in place of Vitest and Vite, with scripts that convert upstream's tests
- Nightly releases only, from this repository, with their own update feed
- CI on the owner's runners, federation checks and a Linux memory report

## Bug fixes

| Area                         | What we fixed                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent tool calls             | A retried call finishes the same operation instead of repeating it.                                                                               |
| Steering                     | A steer is delivered once or reported as uncertain.                                                                                               |
| Stop                         | Stop names the attempt it stops, so a late Stop cannot end a retried setup or newer work. This also holds on linked machines and after a restart. |
| Restart                      | A prompt that may have been delivered is not sent again.                                                                                          |
| Deleted projects and threads | Late writes cannot bring them back.                                                                                                               |
| Rewind                       | A rewind changes the conversation that holds the target and keeps thread order.                                                                   |
| Worktree cleanup             | A worktree stays while its reflog has commits that no branch or tag holds.                                                                        |
| Shared worktrees             | A branch switch no longer reorders threads.                                                                                                       |
| Browser preview              | One session cannot remove or inherit the binding of another.                                                                                      |
| Desktop start                | Another app on the same port cannot receive the desktop token.                                                                                    |
| SQLite                       | Short commands no longer exit with code 13 while the database closes.                                                                             |
| Device discovery             | Local and SSH Macs list new iOS simulators even before first use. A failed simulator lookup leaves other devices available.                       |
| Device sessions              | If the device list still shows the preboot ID, `device_open` returns the device ID from the opened session.                                       |
| iOS menus                    | A removed or reordered row no longer runs its neighbour.                                                                                          |
| Settings                     | Saving a project no longer undoes a change made at the same moment.                                                                               |
| OpenCode                     | The T3 tools stay connected when credentials change, and answers stored in `session_part` are found.                                              |
| Failed checks                | `ci_logs` shows the error instead of the end of a long log.                                                                                       |

TLA-ts models cover the steering, Stop and restart rules.

Both iOS clients already match [upstream’s socket fix](https://github.com/pingdotgg/t3code/pull/58868). Keep the Rstest import when merging that change.

## Features still in the core

These are neither fixes nor plugin support, and they make merges harder. Move each one to a plugin, offer it upstream or drop it. Do not add to this list.

| Feature                                                                    | Notes                                                            |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Side questions on phones that survive a restart                            |                                                                  |
| Approval for each use of a secret, and filling approved browser fields     | Replaces upstream's behaviour of storing the value for 24 hours. |
| Native Codex Computer Use and separate Codex homes                         |                                                                  |
| Follow-ups and new threads from a proposed plan                            | Upstream dropped this.                                           |
| Context meter                                                              | Upstream dropped this. Off by default.                           |
| Search, sort and unlink in the linked pull requests panel                  |                                                                  |
| Managed `gh` for agents, and pull requests by URL without a project remote |                                                                  |
| Agent links over `ssh://`                                                  |                                                                  |
| Search in tool output                                                      |                                                                  |

Migration IDs differ from 68 onwards. See [Merging upstream](./upstream-merges.md#migrations).
To [archive facts from a closed backup](./fork-adoption.md), use the exporter from Nightly .606.

To list every changed file, run `git diff --name-status -M $(git merge-base origin/main upstream/main) origin/main`.
