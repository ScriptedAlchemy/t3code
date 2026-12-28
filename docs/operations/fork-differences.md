# What this fork changes

`main` follows [upstream T3 Code](https://github.com/pingdotgg/t3code). Features of this fork are plugins that people install from the [plugin repository](https://github.com/ScriptedAlchemy/t3-plugins). When upstream and the fork solve the same problem, take upstream's version unless the difference is listed here. Update this page when a merge adds or removes one.

## Plugin host

- Loading, installing, updating and rolling back plugins and vaults, with their permissions, workers and storage: `apps/server/src/plugins`, `packages/plugin-api`, `packages/provider-core`
- Plugin places in the web, desktop and mobile clients, including the permission switches that must stay outside a plugin
- The host side of model comparisons, external history, Peekaboo and project code questions. The plugin supplies the feature. The host checks consent before each use.

## Build and release

- Rstest and Rsbuild in place of Vitest and Vite, with scripts that convert upstream's tests
- Nightly releases only, from this repository's GitHub releases, with their own update feed
- CI on the owner's runners, federation checks, and a Linux memory report

## Behaviour kept on purpose

| Area                           | Difference                                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delegation and linked machines | A retried agent tool call finishes the same operation. A cancel or Stop is sent once, survives a restart and never ends newer work. SSH links keep the remote server running. |
| Steering and Stop              | A steer is delivered once or reported as uncertain. Stop names the attempt it stops. TLA-ts models cover these rules.                                                         |
| Restart recovery               | A prompt that may have been delivered is not sent again.                                                                                                                      |
| Deleted projects and threads   | Late writes cannot bring them back.                                                                                                                                           |
| Worktree cleanup               | A worktree stays while its reflog has commits that no branch or tag holds.                                                                                                    |
| Secrets                        | T3 saves the approval, not the value. Filling a browser field needs approval for that exact field.                                                                            |
| Phones on the local network    | Discovery with proof of the server's identity before a credential is sent.                                                                                                    |
| iOS connections                | Each WebSocket has its own session and starts to receive after it opens, so a network change does not break the next connection.                                              |
| Side questions on phones       | Saved IDs stop a retry or restart from asking twice.                                                                                                                          |
| Agent search                   | Tool output is searchable, and message search has paging and provenance.                                                                                                      |
| Pull requests                  | Agents can name a pull request by URL without a project remote. Failed checks show the error instead of the end of the log.                                                   |
| Codex                          | Native Computer Use, and separate Codex homes per account.                                                                                                                    |
| Plans                          | Follow up on a proposed plan or implement it in a new thread.                                                                                                                 |
| Context meter                  | Optional and off by default.                                                                                                                                                  |
| Upgrades                       | Migration IDs differ from 68 onwards. See [Merging upstream](./upstream-merges.md#migrations).                                                                                |

To list every changed file, run `git diff --name-status -M $(git merge-base origin/main upstream/main) origin/main`.
