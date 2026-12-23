# Peekaboo for T3 Code

This server companion lets an agent observe a selected Mac window and click a control in it. Enable it only on the Mac where T3 runs the agent. The companion exposes app names, window titles and screenshots to the agent. Use a trusted distribution and an account where the agent may see that information.

## Requirements

Use the signed Peekaboo CLI and Peekaboo.app with matching [4.9.12](https://github.com/openclaw/Peekaboo/tree/v4.9.12) interfaces. The CLI must be at `/opt/homebrew/bin/peekaboo` on Apple silicon or `/usr/local/bin/peekaboo` on Intel. The app's Bridge must already be running on its standard socket at `~/Library/Application Support/Peekaboo/bridge.sock`. Capture and click need the same snapshot producer. The companion pins that socket and never starts another host.

The execution Mac's Bridge must report Screen Recording, Accessibility and Event Synthesizing grants. The companion checks the grants and never requests or changes them. Missing or incompatible dependencies, denied grants and lost targets stop the operation.

## Install or update

Build from the repository root with `vp run --filter @t3tools/plugin-peekaboo build:federation`. Distribute the entire `packages/plugin-peekaboo/dist` directory. The build prints the SHA-256 of `federation-artifacts.json`. Verify the digest with the publisher through a trusted channel before enabling the release.

The Federated Plugin Stack workflow checks the installed distribution with a simulated Bridge and uploads the complete directory as `peekaboo-darwin-<commit>`. It includes both Intel and Apple silicon variants. Extract the archive before staging it. The pin identifies the manifest inside the directory. A workflow artifact alone does not add a trusted catalog entry or publish a release.

Use the host's companion controls if its trusted catalog includes Peekaboo. For a local distribution, use the normal feature commands with the same isolated profile throughout.

```sh
t3 plugins feature stage "$distribution" --manifest-sha256 "$pin" --base-dir "$profile"
t3 plugins feature enable "$distribution" --manifest-sha256 "$pin" --base-dir "$profile"
t3 plugins feature status --base-dir "$profile"
```

Restart T3 on that profile. Installing grants nothing. To update, repeat with the new distribution and pin. Updates keep the user's access choice. To turn the companion off, run `t3 plugins feature disable t3/peekaboo --base-dir "$profile"` and restart. Disabling keeps the files, and a rollback restores the entire previous selection and may re-enable Peekaboo. To delete the files and rule that out, choose **Uninstall** in **Settings → Tools → Feature companions** or run `t3 plugins feature uninstall t3/peekaboo --base-dir "$profile"`. Disabling, uninstalling or rolling back to a selection without Peekaboo removes saved access first, so reinstalling grants nothing. A command cannot reach a running server, which keeps its current access until you restart it. To stop access at once, use Settings. See [companion management](../../docs/operations/federated-provider-pilot.md) for the shared lifecycle.

## Turn on access

Your T3 Code connection needs **Change environment settings** (`settings:write`) to manage Peekaboo and **Control native previews** (`native:input`) to enable or restore full access. Default sessions omit `native:input`. With `settings:write` alone you can restrict or revoke access. These connection permissions are separate from the execution Mac's privacy grants. In System Settings > Privacy & Security, Event Synthesizing shares the Accessibility entry (Device Control and Data Access on macOS 27 or later).

In Settings > Tools > Peekaboo, choose Manage access on the execution Mac's environment. One action grants full access, which lets agents list apps and windows, capture the selected window and click in it. It lasts for that Mac and OS user across threads, reconnects, restarts and updates, until the user changes it. T3 does not ask again. The same dialog restricts access to observation, turns it off and lists only the missing macOS grants. Recheck reads them again. T3 never requests or changes them.

Turning access off or changing its level takes effect at once and acts as Stop. It ends every Peekaboo session and request, and no earlier frame can authorize input, even after access returns. The next user request continues with the new access. Thread permission modes, host policy, linked-caller denial and macOS privacy settings still apply. A copied or migrated profile gets no access on another Mac.

## Use from a thread

Ask explicitly for a Mac app UI task in a full-access thread in default interaction mode. The installed release provides MCP tools with the following suffixes. A client must support T3 MCP and image results. External clients and forwarded peer reads cannot drive the window.

1. Use `peekaboo_apps` and pass the desired `appId` to `peekaboo_windows`. Ask the user if the target is ambiguous.
2. Pass one returned `windowId` to `peekaboo_observe`. The choice expires after a minute, on a new listing, or when the request ends. Use the returned `handle` to refresh. The host publishes this session through the existing preview service.
3. Use `t3_feature_preview_click` with the handle's session ID and incarnation, the observation's media ID and integer window-local points. Divide image pixels by `geometry.pixelScale`. Choose a point inside the control that maps to whole logical coordinates. The snapshot retains the exact window bounds, including fractional origins and sizes. Viewer images give no input authority. Each agent observation permits one attempt within ten seconds. Capture again to verify the effect. Never replay an uncertain click.
4. Pass the handle to `peekaboo_stop` or use Stop in a connected preview client. Either action stops all Peekaboo windows in the thread. Thread Stop also ends other previews.

Stop cancels pending work and invalidates every outstanding choice and observation, including those for work already queued. Finishing a run also ends its session.

To use Peekaboo again after Stop, wait for the current run to finish, then send a new message from web or mobile in this thread. Steering or restarting the current run cannot restore access. A resumed provider session, agent message or scheduled task cannot reopen it either. In the new turn, select the window and observe it again.

## Integration and verification

The plugin ID is `t3/peekaboo`. The server loads `./feature` from the verified Node inventory. The preview ID is `window`. The host resolves installation in `peekabooSelection` and carries it through the provider session. `PeekabooAccess` keeps the user's grant in the server state directory, bound to the environment, OS user and hardware UUID. The host checks it at feature dispatch, session open, viewer capture and immediately before native capture or input. The release's `readiness` reports macOS grants without requesting them. Disabling the Peekaboo companion in Settings revokes access immediately. If the installer fails, access stays off. Retry Disable to finish updating the installed selection. If T3 reports an unsaved restriction, retry the save before restarting. Restart to load a newly enabled companion.

After building, run `node apps/server/scripts/check-peekaboo-companion.ts`. It verifies the distribution in temporary profiles, loads the installed remote and calls T3 MCP with a substituted CLI on a simulated Mac. It exercises the host permission checks, replay, Stop, and reauthorization after a new user request. It never requires a desktop or live credentials. For a separate packaged-product check, record the digest and provider, operate a disposable window at 1× and 2×, verify the changed control in a fresh image, then test Stop, restart and disable.
