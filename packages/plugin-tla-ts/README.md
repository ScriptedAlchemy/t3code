# Get TLA-ts feedback in T3 Code

Enable this plugin on the T3 server that runs your thread. Put standalone [TLA-ts models](https://github.com/aidenybai/tla-ts) in the checkout’s `tla/` directory. When you start a turn or steer a running agent, T3 checks those models and includes new results in the agent’s context. A counterexample includes the failed rule and the actions that led to it.

A passing result covers only the behavior you modeled. TLA-ts does not infer a model from your application code. If the checker explores no states or finds no property to check, the result is **unknown**.

## Choose what to check

Enabling the plugin applies to every project on that server. Use the thread’s Git worktree when it differs from the project root. Each check uses the current files on disk, including local edits. Automatic checks skip starting the checker when the checkout has no `tla/` directory. The plugin suppresses an unchanged result once the provider accepts it in the same session.

- Save up to eight standalone models directly under `tla/`. For example, `tla/order_1.tla.ts` works. Use 1–64 letters or digits for the base name. After the first character you can also use hyphens and underscores.
- Keep each file at or below 64 KiB. The checker reads the first eight matching files in filename order. It reports a symlink or an unreadable file as invalid, and a model cannot import other files from your repository.
- Treat model filenames, property names, action names and action arguments as information your provider can see. The plugin sends up to 12 actions per counterexample, with their arguments when those are short plain values, and counts the remaining steps. It omits model source, raw state values and compiler messages.
- A new or edited model can take several seconds to check, and T3 does not hold your turn for it. The agent is told that the model is still being checked, which is not a pass, and gets the verdict on a later turn. Editing the model again replaces the running check.
- Finished verdicts survive restarts. A check that runs longer than 45 seconds is reported as inconclusive and tried again after the checker restarts. The checker stops after two minutes without a request.
- Feedback is optional. A checker that is still starting or a full context budget can leave it out of a turn. Silence does not establish a pass.

## Enable the plugin

Build on the platform and architecture that will run the server. Use a checkout of T3 Code that supports server-only feature companions. Only install plugins from a source you trust. T3 executes the federated feature in the server process and runs the model checker in a separate worker.

1. From the repository root, build the plugin.

   ```sh
   vp i
   vp run --filter @t3tools/plugin-tla-ts build:federation
   ```

2. Enable the release on your server. Use a trusted digest when you install someone else’s build. For your own build, calculate the digest locally.

   ```sh
   dist="$PWD/packages/plugin-tla-ts/dist"
   pin=$(shasum -a 256 "$dist/federation-artifacts.json" | cut -d ' ' -f 1)
   node apps/server/src/bin.ts plugins feature enable "$dist" --manifest-sha256 "$pin"
   node apps/server/src/bin.ts plugins feature status
   ```

3. Restart the server. If you use the desktop app as your server, quit and reopen it. Unset `T3CODE_FEATURE_PLUGINS` if you previously set it to override installed features.

## Reproduce a violation

1. In the Git checkout for your thread, save this file as `tla/control.tla.ts`.

   ```ts
   let clicked = false;
   let granted = false;
   let dispatched = false;

   export function click() {
     clicked = true;
   }

   export function grant() {
     if (clicked) granted = true;
   }

   export function consistent() {
     return !granted || dispatched;
   }
   ```

2. Start a turn and ask the agent to explain the model check. After `click` and `grant`, the model grants control but never dispatches the action. The invariant `consistent` fails.
3. In `grant`, replace the conditional with the following code.

   ```ts
   if (clicked) {
     granted = true;
     dispatched = true;
   }
   ```

4. Start another turn. The agent should receive the corrected result. To see current results even if nothing changed, ask the agent to run **Check TLA-ts models** (`tla_results`). The tool waits a few seconds for running checks, then lists unfinished models as `pending`. The read requires access to the thread and its files. It returns model revisions, verdicts, state counts, search depth and any counterexamples.

## Stop checks

Move the models out of `tla/` to stop checks in one checkout. To disable the plugin for the entire server, run the following command and restart T3.

```sh
node apps/server/src/bin.ts plugins feature disable t3/tla-ts
```
