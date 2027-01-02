# Reach agents through T3

## Start with the action

- If the agent already calls T3 for this result, [extend the service behind that call](native-integration.md). For example, [project code](../../../../apps/server/src/mcp/toolkits/projectCode/handlers.ts) uses the selected reader. Keep the existing tool name and arguments. Verify the extra result without installing a second MCP server, prompting the agent to switch tools, or requiring a skill mention.
- For a distinct read, declare a [feature tool](../../../../packages/plugin-api/src/featureRelease.ts) with `access: "read"` and the existing `operationId`. Register the handler once. For a change, use `access: "command"`, matching domain, command and version, and the correct effects. Use `effects: "data"` only for changes to the plugin’s own project collections or erasure of its context sources. These run without approval. Other effects and environment commands require `effects: "host"`. Enforce the caller’s full-access requirement and policy ceiling, confirmations and retry identity.
- Use a small set of operations an agent can distinguish. Describe the task, required inputs, defaults, ownership, important limits and what to do on incomplete results. The host [names tools](../../../../packages/shared/src/agentTools.ts) from stable plugin and local IDs. For example, `tracedecay/workspace` and `memory-search` produce `t3_p_tracedecay__workspace_memory-search`. The host limits names to 50 characters so Codex can add `mcp__t3-code__` without replacing the action with a hash. It rejects names that collide when a provider turns dashes into underscores. Discover bindings from the running host and never generate names from release or commit hashes. Check the actual advertised names and descriptions under full and deferred discovery. Search by the user’s words and by plugin name, then execute a real call.
- For thread reads, grant `descendantRead` or `linkedEnvironments` only when the semantics survive that boundary. Check [peer reads](../../../../apps/server/src/mcp/toolkits/features/peerReads.ts). Project and environment tools require format 29 and cannot use those options or preview results, except `linkedEnvironments` on an environment tool, which [reads a linked machine](#read-a-linked-machine). Test a child with omitted IDs, a wrong project, revoked access and a disconnected peer.
- To deliver context without a tool call, use [turn contributors and receipts](server-features.md). Count successful native contributions, standalone tool calls and automatic deliveries separately. A low count of manual calls does not measure a hook’s use.
- For a new thread kind or continuation policy, use [featureThreadPolicy.ts](../../../../packages/plugin-api/src/featureThreadPolicy.ts) and test routing, recovery and cancellation. For executable wrappers see [agent commands](../../../../docs/operations/federated-provider-pilot.md#agent-commands). Absolute paths and other machines can bypass wrappers, so enforce authority in T3 itself.

## Read a linked machine

When the answer belongs to the other machine and not to a thread there, declare an operation with `scope: "environment"` and mark its read tool `linkedEnvironments: true`. A thread read that an agent's running turn calls then uses [`listPeers` and `readPeer({ environmentId, toolId, input })`](../../../../docs/operations/federated-provider-pilot.md#read-the-plugins-copy-on-a-linked-machine). Never ask the agent for a thread ID there.

- `listPeers` gives each link's `status` and `access`, expired links included. Report those too. `readEnvironment` gives this machine's ID and label. All three are optional members, so handle their absence.
- Read several machines at the same time. A read ends after eight seconds and the calling operation after ten.
- The live link session is the access check, because every link access allows reads. T3 also requires the same release on both machines and a tool declared read-only and for links, and a read takes one hop. The remote handler gets no project data, history or evidence. [The reasons](../../../../docs/internals/05_remote.md#peer-links).

A failed read has `reason: "unavailable"` and, when T3 knows the cause, a [`peerFailure`](../../../../packages/plugin-api/src/featureServer.ts). Keep the machine in the result and say what helps:

| `peerFailure`      | Tell the agent                                                   |
| ------------------ | ---------------------------------------------------------------- |
| `unreachable`      | Check that the machine is on and T3 Code runs there              |
| `expired`          | The link needs a new pairing code                                |
| `not-enabled`      | Install or enable the plugin there                               |
| `other-version`    | Update the plugin so that both machines run the same release     |
| `thread-not-found` | The named thread is absent, deleted or archived there            |
| `refused`          | The link no longer allows the read. Link the machine again       |
| `timed-out`        | The machine took the read but did not finish it. Try again later |
| absent             | The cause is unknown. Do not guess one                           |

## Ship a skill pack to T3 providers

Pick a distinctive prefix matching `^[a-z][a-z0-9-]{0,31}$`. The first available plugin owns it. Use the same prefix and operation ID in the release and the Node remote. The default ID for `example` is `example-pack`.

In `t3-plugins`, [target an API release](verify-features.md#build-an-official-plugin) that exposes `feature-skill-pack`. Keep `src/release.ts` as plain data. Node runs `rslib.config.ts` before bundling, so use [the build loader](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/rslib.shared.ts) there. Pass the resulting [format 29 release](../../../../packages/plugin-api/src/featureRelease.ts) to each platform variant.

```ts
import { featureVersions, loadApi } from "../../rslib.shared.ts";
import { release as base } from "./src/release.ts";

const { defineFeatureSkillPack } = await loadApi("feature-skill-pack");
const pack = defineFeatureSkillPack({ prefix: "example" });
const release = {
  ...base,
  ...featureVersions,
  skillPack: pack.skillPack,
  operations: [...base.operations, pack.operation],
};
```

In the bundled Node remote, import the helper through Module Federation. Return `reader` alongside the other handlers in `featurePlugin.activate`.

```ts
import { defineFeatureSkillPack } from "t3_api/feature-skill-pack";

const pack = defineFeatureSkillPack({ prefix: "example" });
const review = `---
name: review
description: Check a diff for changes that break callers.
---
Find callers of each changed function and report incompatible calls.`;
const reader = pack.implement({ version: "1", skills: { review } });
```

If you build against a pinned feature SDK, import `defineFeatureSkillPack` from `@t3tools/plugin-api/feature-skill-pack` in a module shared by the release and Node remote. Use `featureHostCompatibility` from `@t3tools/plugin-api/feature-sharing` for the release versions.

The key `review` becomes `$example:review`. Use `files` for references or a complete pack tree. Each file takes a relative `path`, string or byte `content`, and optional `executable` flag. The SDK handles hashing and chunking.

[T3 loads the pack](../../../../apps/server/src/skillPacks/SkillPacks.ts) through an active project with `orchestration:read`. Serve only trusted, project-independent build files. Keep secrets out. Change `releaseId` when contents change. The host caches by plugin ID and release ID across restarts.

### Check provider delivery

[The composer](../../../../packages/client-runtime/src/providerSkills.ts) merges `pluginSkills` with each provider's skills. Pack entries take precedence for matching names. **Native plugins coexist by default.** Only list providers in `skillPack.replacesNative` when replacing the whole native plugin. For example, `["codex", "claude"]` requests [launch overrides](../../../../apps/server/src/skillPacks/nativePlugins.ts) for matching `prefix@marketplace` plugins on both providers. Saved settings stay intact.

Verify a user mention on [start](../../../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts) and [steer](../../../../apps/server/src/orchestration-v2/ProviderTurnControlService.ts). Check that the provider can read the [expanded path](../../../../apps/server/src/skillPacks/composer.ts) and relative references. Naming the prefix alone gives a locator. Unrelated prompts stay unchanged. Declare `modelRoles` only for workflows that use them. They require T3 orchestration tools and respect user selections. Test a cold start without a project, first project creation and disablement with a native skill present.
