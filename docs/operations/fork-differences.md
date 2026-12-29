# What this fork changes

`main` follows [upstream T3 Code](https://github.com/pingdotgg/t3code) and has to stay easy to merge. New features are plugins from the [plugin repository](https://github.com/ScriptedAlchemy/t3-plugins). Keep core changes limited to plugin support, bug fixes, the fork’s build and release setup, and native discovery of paired machines.

- Never remove a feature that upstream ships, even when a plugin does the same. Upstream's version stays the default, and an enabled plugin takes over.
- When upstream fixes a bug that is listed here, take upstream's fix and remove ours.
- Update this page when a merge adds or removes a difference.

## Plugin system

- Loading, installing, updating and rolling back plugins and vaults, with their permissions, workers and storage: `apps/server/src/plugins`, `packages/plugin-api`, `packages/provider-core`
- Plugin places in the web, desktop and mobile clients, including the permission switches that must stay outside a plugin
- `agentCommands`: a plugin answers a program, such as `gh`, for the agents T3 Code starts on this machine. The [Managed GitHub CLI plugin](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/managed-gh) uses it.
- The host side of model comparisons, external history, Peekaboo and project code questions. The host checks consent before each use.
- Hooks in delegation: model roles that plugins declare, the full model list that role setup reads, model comparison notes, and the thread policy that can refuse a task before it starts
- The host side of approving each use of a secret and filling approved browser fields: `ApprovedSecretUse.ts`, `SecretUsePolicy.ts` and the `BrowserCredential` files. Upstream's one-use value, kept for up to 24 hours, is the default. The **Approve each secret use** plugin only declares the stricter rule. The host enforces it, so a plugin can neither loosen access nor see a value.
- Codex session calls (`CodexSessionPlugins.ts`). A plugin can prepare a home before the first thread, list skills and add context to each turn. The Codex Computer Use plugin needs them. The host does not make them while Peekaboo is installed.

Delegation itself is upstream's code. The fork's changes to it are these hooks and the fixes for
agent tool calls, steering, Stop and restart below. They sit inside upstream's functions, so
reconcile each function instead of taking one side's file.

[pstack](../user/plugins.md#restore-pstack-after-an-update) owns its skills, roles and project note migration.
The host applies a saved opt-out before loading any plugin, on desktop launch, backend restart
and rollback. Offline commands that rewrite settings preserve the choice on disk until the
installer consumes it. When the selection lock is busy, the host keeps pstack off in memory and retries
the write on the next start. An unreadable selection still prevents loading any of its plugins.

The opt-out cannot move into the plugin. A plugin cannot read host settings, and an update can
start with a pstack release that predates any such rule. Nightly .452 was the first without
bundled pstack, but the old `pstackEnabled` switch still turned the plugin off through Nightly
.531. Updates go straight to the newest Nightly, so an install that skips versions can still
bring that setting. Remove the check only once T3 Code refuses direct updates from Nightlies
older than .587, the first that keeps the opt-out through a failed migration. No such limit
exists yet.

Installs from before the secret approval plugin always asked for each use. The host goes on asking
there until the plugin has run once, so an update leaves no gap. `tla/secret-use-handover.tla.ts`
checks the order. Updates can skip versions, so remove the hold in `SecretUsePolicy.ts` only once
T3 Code refuses direct updates from Nightlies that predate it.

## Reconnecting a paired machine

Keep local network discovery for [address changes](../user/remote-access.md).
The React Native app uses Bonjour or Android network service discovery. The Nitro app has no
scanner yet, like upstream. Electron runs a bounded scan through
its desktop bridge. These clients need to find the paired server before they can load a plugin
from it. Both verify the server through the shared client runtime. Ordinary browsers have no
native scanner.

## Build and release

- Rstest and Rsbuild in place of Vitest and Vite, with scripts that convert upstream's tests
- pnpm runs workspace scripts. Rslib and Rspack build the server and Electron bundles. Rstack manages Git hooks and runs Rslint. Standalone Oxlint and Oxfmt preserve upstream’s Effect checks and formatting.
- The upstream private test cache still needs its native Vite Task client. Only `test:cached` and the protocol smoke test invoke it.
- Nightly releases only, from this repository, with their own update feed
- CI on the owner's runners, federation checks and a Linux memory report

## Bug fixes

| Area                               | What we fixed                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Agent tool calls                   | A retried call finishes the same operation instead of repeating it.                                                                                                            |
| Steering                           | A steer is delivered once or reported as uncertain.                                                                                                                            |
| Stop                               | Stop names the attempt it stops, so a late Stop cannot end a retried setup or newer work. This also holds on linked machines and after a restart.                              |
| Restart                            | A prompt that may have been delivered is not sent again.                                                                                                                       |
| Scheduled tasks                    | An error after a run's launch was accepted no longer marks the task failed, loses its thread or leaves its prompt unsent.                                                      |
| Deleted projects and threads       | Late writes cannot bring them back.                                                                                                                                            |
| Rewind                             | A rewind changes the conversation that holds the target and keeps thread order.                                                                                                |
| Worktree cleanup                   | A worktree stays while its reflog has commits that no branch or tag holds.                                                                                                     |
| Shared worktrees                   | A branch switch no longer reorders threads.                                                                                                                                    |
| Browser preview                    | One session cannot remove or inherit the binding of another. A `tabId` in a script result does not change the agent’s tab.                                                     |
| Browser history                    | An address typed in a preview is saved only if its page was shown.                                                                                                             |
| Preview servers                    | On macOS, stopping a server that an agent started in a pipeline still finds the agent’s command.                                                                               |
| Desktop start                      | Another app on the same port cannot receive the desktop token.                                                                                                                 |
| SQLite                             | Short commands no longer exit with code 13 while the database closes.                                                                                                          |
| Device discovery                   | Local and SSH Macs list new iOS simulators even before first use. A failed simulator lookup leaves other devices available.                                                    |
| Device sessions                    | If the device list still shows the preboot ID, `device_open` returns the device ID from the opened session.                                                                    |
| Side questions on phones           | Closing the app while a side question is being sent no longer loses it. It comes back above newer text, so it stays private.                                                   |
| iOS menus                          | A removed or reordered row no longer runs its neighbour.                                                                                                                       |
| Settings                           | Saving a project no longer undoes a change made at the same moment.                                                                                                            |
| OpenCode                           | The T3 tools stay connected when credentials change, and answers stored in `session_part` are found.                                                                           |
| Pull requests by URL               | `pull_request_read` and `ci_logs` take the URL or host that their own errors ask for, and stay available in a project without a known remote. Upstream hides both tools there. |
| Projects with several repositories | `pull_request_create` takes the folder to open the pull request from, and PRs linked from any of them resolve by number.                                                       |
| Failed checks                      | `ci_logs` shows the error instead of the end of a long log.                                                                                                                    |
| Access changes                     | Merge back and Disconnect are no longer offered after access is revoked.                                                                                                       |
| Nitro settings                     | VoiceOver and TalkBack read rows as buttons and name text fields. After an error, the field you were typing in stays above the keyboard.                                       |

TLA-ts models cover the steering, Stop, restart and side question rules.

Keep the device discovery fix until `expo-device-hub` lists simulators that were never used. Version 0.26.1
hides them. Upstream’s `incompletePlatforms` cannot replace `iosDiscoveryIncomplete`: it drops the
simulators that the hub did list.

Codex homes work as they do upstream: a configured home that does not exist stays unavailable until
`codex login` creates it. The CLIProxyAPI plugin creates the home of its own accounts, which never log in.

Both iOS clients already match [upstream’s socket fix](https://github.com/pingdotgg/t3code/pull/58868). Keep the Rstest import when merging that change.

## Nitro client

`apps/mobile-nitro` follows upstream. It differs only for the plugin screens, thread policies and
provider connections, the fixes above, one-time secret approval and the Rstest setup. Neither
upstream nor `nitro-ui-renderer` 0.8.0 lets a view take an accessible name, so `T3UIKit` has
`setAccessibility` for that. Remove it once the renderer supports names and roles. Do not commit the
`Package.resolved` that Xcode writes into the project.

## Other exceptions

Keep these host responsibilities when taking upstream changes.

- Linked environments can use an SSH address (`ssh://user@host`). Some machines are linked only this way, so removing it cuts them off. Upstream accepts HTTP and HTTPS only.
- Mobile can forget a linked environment. Upstream offers this on web only.
- The web, desktop and React Native thread lists honor the saved offline filter. On mobile, selecting a machine shows its threads even when it is offline. A delegated task remains visible when its parent is outside the list.
- The host asks providers it starts to [disable optional telemetry](../user/telemetry.md#telemetry-from-providers). This has to happen before the provider process starts.
- GitHub reads share a limit on concurrent requests. A secondary limit pauses both REST and GraphQL. Exhausting one primary quota leaves the other available.

Linked environments otherwise use upstream's tools, access levels, address choice and thread moves.
Keep three additions when updating them. A plugin read checks the pairing again just before it is
sent. A linked write whose answer was lost is never sent again. A moved thread tells the agent there
only about prompts that were really delivered.

The composer and linked items panel use upstream controls. Keep the plugin slots, draft handling
and operator activity markers when updating those controls. `LinkedItemsViewSurface` wraps the
panel, and `useArrangedLinkedItems` applies the rows a plugin hides and the order it asks for. A
provider's interaction mode still applies to plugin requests and saved mobile drafts. Keep ordinary
thread search and paged reads available to plugin skills such as pstack recall. Database maintenance
and copying clear the old tool output index for compatibility with older releases. The Tool output
search plugin replaces that search and keeps its own index.

The context meter and the follow-up actions for a proposed plan are plugins. They read the thread
and start turns through `useComposerThreadHost.ts`. `PluginOfferNotice.ts` offers them to people who
had these features on. Remove it, with the retired `contextWindowMeterEnabled` setting, once
upgrades from builds with the old features end. Plan mode itself is still in the core, although
upstream removed it.

Phones cannot load a plugin's code, so the side question fix stays in both apps. Upstream clears the
saved draft before the send has an answer. `legacy-side-questions.ts` converts the questions that
nightlies before 2026-12-29 saved in their own format. Remove it once no such install is left.

Migration IDs differ from 68 onwards. See [Merging upstream](./upstream-merges.md#migrations).
To [archive facts from a closed backup](./fork-adoption.md), use the exporter from Nightly .606.

To list every changed file, run `git diff --name-status -M $(git merge-base origin/main upstream/main) origin/main`.
