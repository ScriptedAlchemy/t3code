# Server features and automatic feedback

Use the [TLA-ts package](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/tla-ts) for a Node-only feature. Substitute the new plugin’s operation and data. A cheap read can run directly in a handler. Add a worker when processing needs isolation, cancellation or reuse.

## Choose the trigger

- To extend T3's [thread search](../../../../docs/operations/federated-provider-pilot.md#contribute-sources-to-thread-search) or [code queries](../../../../docs/operations/federated-provider-pilot.md#serve-code-queries-from-a-plugin), implement the existing server operation. Test the native call with the plugin enabled and disabled. These hooks need no additional agent tool.
- For an explicit read, define the input, output, typed errors, scope and access with `defineFeatureOperation`. Register the handler through `implementFeatureOperation` in `featurePlugin.activate`. Use `requiresCheckout` for checkout reads. For a distinct agent action, bind a read tool to the same operation ID. See [operation.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tla-ts/src/operation.ts) and [server.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tla-ts/src/server.ts).
- For automatic feedback, declare a contributor for the required phases in [release.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tla-ts/src/release.ts) and supply `collect` and `revalidate`. T3 calls these during turn delivery. Federation load hooks run at module load time. Choose optional delivery for advisory results and bound the time, bytes and tokens.
- For persistent changes, follow [feature domains](../../../../packages/plugin-api/src/featureDomain.ts). Keep read operations free of mutations. For live updates, check the [subscription contract](../../../../packages/plugin-api/src/featureSubscription.ts) before introducing polling.

## Keep the result current

Use [host evidence](../../../../packages/plugin-api/src/featureEvidence.ts) for the thread’s workspace. A Git worktree can differ from the project root. A workspace revision alone misses uncommitted file edits. Derive source revisions from the inputs that affect each result, then revalidate the selected items immediately before dispatch.

Give items unique local IDs and stable source IDs. To suppress repeats, consult [delivery receipts](../../../../packages/plugin-api/src/featureContext.ts) for that source, native session and continuity epoch. Suppress only if coverage is complete and the newest row is an accepted, unerased delivery of the same revision. A cache hit does not establish delivery. Test a failure, its correction and the same failure again.

## Isolate expensive work

Follow the [worker contract](../../../../packages/plugin-api/src/featureProjectWorkers.ts) and [build recipe](https://github.com/ScriptedAlchemy/t3-plugins#build). Declare evidence and a `query-v1` worker for context queries. Declare `query-v2` instead if the worker reads T3’s file index of the checkout. Hosts without that index refuse the release. Send bounded JSON through the host-provided `queryProjectWorker`. The host supplies the checkout. Avoid caller-supplied paths or starting a process per turn. Keep the worker registration alive until cancellation. Check the cheap opt-in signal before starting expensive work.

For a server-only companion, follow the format 29 release in TLA-ts and check the host’s supported subset. Omit `artifacts.web`, `targets.web` and the web files. Keep the Node manifest and declared resources in the verified inventory. Package it with `t3 plugins pack`, which hashes the files and writes one manifest for every platform. See the [`feature.json` format](../../../../docs/operations/federated-provider-pilot.md#package-a-provider-for-offline-use). T3 verifies the inventory and serves the Node entry. Keep remote consumption enabled so the plugin can import `t3_api`.

Test an empty checkout, two worktrees, an edit while a result is pending, a tight context budget, timeout and cancellation. Verify the actual text delivered or the tool response. Report an inconclusive check separately from a successful one.
