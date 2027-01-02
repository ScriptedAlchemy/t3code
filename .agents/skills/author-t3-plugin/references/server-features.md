# Server features and automatic feedback

Use the [TLA-ts package](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/tla-ts) for a Node-only feature. Substitute the new plugin’s operation and data. A cheap read can run directly in a handler. Add a worker when processing needs isolation, cancellation or reuse.

A Node remote runs inside T3’s server. Workers can access files as the host user. Scopes constrain the [host APIs](../../../../docs/internals/04_environment-auth.md), but cannot isolate arbitrary JavaScript. Only load [trusted releases](../../../../docs/operations/federated-provider-pilot.md) and verify their origin and inventory.

## Bind one owner

Choose scope before writing the handler. Pass identifiers resolved by T3. Keep one operation for all callers of the same read.

| Scope       | Invocation                                                                         | Use                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Thread      | [FeatureInvocation](../../../../packages/plugin-api/src/featureServer.ts)          | A conversation, its active worktree, linked work, a domain snapshot or an authorized checkout query       |
| Project     | [FeatureServiceInvocation](../../../../packages/plugin-api/src/featureServices.ts) | A registered repository, active project threads, project collections or the project's open issues and PRs |
| Environment | `FeatureServiceInvocation`                                                         | A machine-wide setting or service. No thread evidence, worker or checkout is available.                   |

Declare the evidence flags and versions needed in the release. Check optional methods before use. A project handler that requests the thread-only service will fail even when a project contains one thread. For another thread in the same project, declare `projectThreads` with evidence v3 and use `FeatureProjectEvidence.thread`. Recheck membership and archived or deleted state. Treat an empty result, partial coverage and denied access separately.

## Choose the trigger

- To extend T3's [thread search](../../../../docs/operations/federated-provider-pilot.md#contribute-sources-to-thread-search) or [code queries](../../../../docs/operations/federated-provider-pilot.md#serve-code-queries-from-a-plugin), implement the existing server operation. Test the native call with the plugin enabled and disabled. These hooks need no additional agent tool.
- For an explicit read, define the input, output, typed errors, scope and access with `defineFeatureOperation`. Register the handler through `implementFeatureOperation` in `featurePlugin.activate`. Set `requiresCheckout: true` only on thread operations that need a checkout. Project and environment operations must omit it or the loader rejects the plugin. Project operations use [FeatureServiceInvocation](../../../../packages/plugin-api/src/featureServices.ts) and its optional `queryProjectRoot` or `queryProjectRepository` for a registered repository. Handle a missing method or unavailable checkout. For a distinct agent action, bind a read tool to the same operation ID. See [operation.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tla-ts/src/operation.ts) and [server.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tla-ts/src/server.ts).
- For automatic feedback, declare a contributor for the required phases in [release.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tla-ts/src/release.ts) and supply `collect` and `revalidate`. T3 calls these during turn delivery. Federation load hooks run at module load time. Choose optional delivery for advisory results and bound the time, bytes and tokens.
- For persistent changes, follow [feature domains](../../../../packages/plugin-api/src/featureDomain.ts). Keep read operations free of mutations. For live updates, check the [subscription contract](../../../../packages/plugin-api/src/featureSubscription.ts) before introducing polling.

## Choose the host evidence

- For [execution evidence](../../../../docs/operations/federated-provider-pilot.md#read-canonical-execution-evidence), bind all pages to one revision. Follow returned cursors and text offsets. Restart on stale evidence. A workspace change feed is an invalidation signal. It can coalesce events. Rebuild after a required resync. A worker can wait for changes within its lifetime.
- Use [project reads](../../../../packages/plugin-api/src/featureServices.ts) for repositories, linked worktrees, plain folders and open forge work. Check the [release requirements](../../../../packages/plugin-api/src/featureRelease.ts) for each flag. For instance, open issues and open PRs use evidence v3. Respect incomplete and unavailable folders. Keep repository IDs scoped to the invocation. A workspace containing several repositories may have no implicit checkout.
- For a contributing plugin, distinguish `start` and `steer` from a session transition or handoff. Implement the declared [context callbacks](../../../../packages/plugin-api/src/featureContext.ts). Cite original items and revalidate immediately before delivery. Only an explicitly required policy may block a turn. Test stale, erased and already delivered evidence.
- For CPU, memory, disk and pressure of the machine, declare `hostResources: "1"` in the release and read [`FeatureHostResources`](../../../../packages/plugin-api/src/featureServer.ts) in an operation of any scope. Do not measure them again with Node. The snapshot has no GPU, load average, operating system or architecture, so read only those yourself. Null and `unknown` mean not measured, never free. To compare machines, [read each linked one](agents.md#read-a-linked-machine).
- Two format 29 flags have reserved owners. Only `t3/external-history` can declare `historySearch`, and only `t3/model-evaluations` can use `modelEvaluation` consent. For native T3 history use [the existing reads](native-integration.md).

## Persist and react

- For plugin-owned state, choose [domains](../../../../packages/plugin-api/src/featureDomain.ts) for commands, events and tasks, or [project collections](../../../../packages/plugin-api/src/featureProjectStorage.ts) for revisioned records. Separate source evidence from derived state. Define stable keys, version migrations, conflict handling, replay and retention. Confirm what happens on opt-out, deletion, downgrade and reinstallation.
- A write belongs to a declared command with a stable invocation ID. Validate its input and current owner on the server. Plan external effects through the supported task lifecycle. Check [featureState](../../../../packages/plugin-api/src/featureState.ts) and the [recovery example](../../../../docs/operations/federated-provider-pilot.md#feature-state-and-recovery) before retrying an interrupted command.
- Use [finalizations](../../../../packages/plugin-api/src/featureFinalization.ts) for completed work. For model use, declare a generation task and honor [host policy, budget and provider selection](../../../../packages/plugin-api/src/featureGeneration.ts). An ordinary read of saved evidence should never enable generation, create a new summary or incur a model charge.
- Use declared subscriptions or collection watches for live data. Dispose resources at activation end. Resume from a validated cursor and recover after a revision conflict. Distinguish rejected work, stale data, missing provider and transient failure in the response.

## Wake a thread

A plan can give a thread another turn with the [`thread.wake`](../../../../packages/plugin-api/src/featureDomain.ts) intent. Declare `threadWake: "1"` in the release. Return the intent from a command or a task, next to the write that makes the turn necessary. T3 saves both in one commit, so a crash loses neither and sends nothing twice.

- The thread must be in the same project. One `key` wakes one thread once, so derive it from the revision you save. T3 forgets a key some time after it sent the wake.
- T3 queues the wake and never interrupts a turn. The agent reads that the plugin sent it and that it is not the user speaking. Write facts and the next step, not permission.
- T3 drops a wake without an error when a run is already queued in the thread, when the thread is archived, deleted or a subagent's, and after 32 plugin wakes with nothing else between. That run sees your saved state anyway, so derive the work from storage and not from the wake's text.
- After a person's Stop, a wake from a task or an agent's command is dropped. A command that a signed-in person sends in a T3 client still goes through, unless they press Stop after it.

### Never leave work without a turn

A plugin that coordinates agents must ask for a turn whenever a run ends with work left and no turn is coming. Count only real turns as coming. A worker's delivery record can stay claimed after its turn has ended, and trusting it left Foreman plans stuck. Foreman guards this in four steps:

1. A [finalization](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/foreman/src/release.ts) runs a task after every run in the project, whether it completed, failed, or was interrupted or cancelled.
2. The task [reads the thread's runs](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/foreman/src/host.ts) with `activeOnly` and ignores a queued one with `queueHeld`, which cannot start by itself.
3. After a failed run with only queued turns left, [the task fails on purpose](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/foreman/src/server.ts) so that T3 retries it. T3 can hold the queue just after it reports the failure.
4. [The wake](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/foreman/src/wake.ts) is keyed by the saved revision, and every turn starts from the saved board. An extra wake therefore does no harm.

Stop after a few turns in a row that change nothing, and after a person's Stop.

### Know who acted

To learn who answered a question, read its `runtime-request` [evidence record](../../../../packages/plugin-api/src/featureEvidence.ts). `respondedBy` is `{ type: "person" }` or `{ type: "agent", thread? }`. T3 leaves it out when it does not know, and older records have none. Count only `"person"` as a person. In a command, `principal.threadId` names the calling agent's thread. It is also absent for a client outside T3, so its absence proves nothing.

## Keep the result current

Use [host evidence](../../../../packages/plugin-api/src/featureEvidence.ts) for the thread’s workspace. A Git worktree can differ from the project root. A workspace revision alone misses uncommitted file edits. Derive source revisions from the inputs that affect each result, then revalidate the selected items immediately before dispatch.

Give items unique local IDs and stable source IDs. To suppress repeats, consult [delivery receipts](../../../../packages/plugin-api/src/featureContext.ts) for that source, native session and continuity epoch. Suppress only if coverage is complete and the newest row is an accepted, unerased delivery of the same revision. A cache hit does not establish delivery. Test a failure, its correction and the same failure again.

## Keep standing context small

Every turn of every thread carries an instruction that `collect` always returns. Write a sentence or two, set a low `maxTokens`, and return nothing for threads it does not concern, as Foreman does for all but its coordinator.

T3 sorts contributors by `order`, lowest first. A plugin's words about the thread's own work come before general advice. In use: Cua Driver 0, TraceDecay recall 30, Foreman 40, TLA-ts 200, Machines 300.

## Keep decisions pure

Put the state machine in functions that take the saved state and an event and return the next state and intents. Handlers, the agent and the host do the I/O. Foreman's [rules.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/foreman/src/rules.ts) and [wake.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/foreman/src/wake.ts) work this way.

Check each invariant with a [TLA-ts](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/tla-ts) model that imports the shipped function where it can. Add a variant with the guard broken and see it fail. A model that cannot fail proves nothing.

## Isolate expensive work

Follow the [worker contract](../../../../packages/plugin-api/src/featureProjectWorkers.ts) and [build recipe](https://github.com/ScriptedAlchemy/t3-plugins#build). Declare evidence and a `query-v1` worker for context queries. Use `query-v2` for T3’s checkout file index. Use `query-v3` when the worker also needs checkout bytes, as TraceDecay does. Verify the host supports that protocol. For both v2 and v3, cancel the matching request on `{ id, cancel: true }` and reply once with that ID and null. Send bounded JSON through the host-provided `queryProjectWorker`. The host supplies the checkout. Avoid caller-supplied paths or starting a process per turn. Keep the worker registration alive until cancellation. Check the cheap opt-in signal before starting expensive work.

For a bounded helper in a domain task, use a [declared script resource](../../../../packages/plugin-api/src/featureResources.ts) with platform, architecture, digest, time and I/O limits. Keep worker resources distinct. In a query-v2 or query-v3 worker, check the advertised [checkout search](../../../../packages/plugin-api/src/featureCheckoutSearch.ts) and [Git](../../../../packages/plugin-api/src/featureCheckoutGit.ts) protocols. Use search frames only after `ready`.

For a server-only companion, follow the format 29 release in TLA-ts and check the host’s supported subset. Omit `artifacts.web`, `targets.web` and the web files. Keep the Node manifest and declared resources in the verified inventory. Package it with `t3 plugins pack`, which hashes the files and writes one manifest for every platform. See the [`feature.json` format](../../../../docs/operations/federated-provider-pilot.md#package-a-provider-for-offline-use). T3 verifies the inventory and serves the Node entry. Keep remote consumption enabled so the plugin can import `t3_api`.

Test an empty checkout, two worktrees, an edit while a result is pending, a tight context budget, timeout and cancellation. Verify the actual text delivered or the tool response. Report an inconclusive check separately from a successful one.
