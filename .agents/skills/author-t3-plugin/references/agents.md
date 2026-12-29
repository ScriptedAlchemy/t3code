# Reach agents through T3

## Start with the action

- If the agent already calls T3 for this result, [extend the service behind that call](native-integration.md). For example, [project code](../../../../apps/server/src/mcp/toolkits/projectCode/handlers.ts) uses the selected reader. Keep the existing tool name and arguments. Verify the extra result without installing a second MCP server, prompting the agent to switch tools, or requiring a skill mention.
- For a distinct read, declare a [feature tool](../../../../packages/plugin-api/src/featureRelease.ts) with `access: "read"` and the existing `operationId`. Register the handler once. For a change, use `access: "command"`, matching domain, command and version, and the correct effects. Use `effects: "data"` only for changes to the plugin’s own project collections or erasure of its context sources. These run without approval. Other effects and environment commands require `effects: "host"`. Enforce the caller’s full-access requirement and policy ceiling, confirmations and retry identity.
- Use a small set of operations an agent can distinguish. Describe the task, required inputs, defaults, ownership, important limits and what to do on incomplete results. The host [names tools](../../../../packages/shared/src/agentTools.ts) from stable plugin and local IDs. For example, `tracedecay/workspace` and `memory-search` produce `t3_p_tracedecay__workspace_memory-search`. The host limits names to 50 characters so Codex can add `mcp__t3-code__` without replacing the action with a hash. It rejects names that collide when a provider turns dashes into underscores. Discover bindings from the running host and never generate names from release or commit hashes. Check the actual advertised names and descriptions under full and deferred discovery. Search by the user’s words and by plugin name, then execute a real call.
- For thread reads, grant `descendantRead` or `linkedEnvironments` only when the semantics survive that boundary. Check [peer reads](../../../../apps/server/src/mcp/toolkits/features/peerReads.ts). Project and environment tools require format 29 and cannot use those options or preview results. Test a child with omitted IDs, a wrong project, revoked access and a disconnected peer.
- To deliver context without a tool call, use [turn contributors and receipts](server-features.md). Count successful native contributions, standalone tool calls and automatic deliveries separately. A low count of manual calls does not measure a hook’s use.
- For a new thread kind or continuation policy, use [featureThreadPolicy.ts](../../../../packages/plugin-api/src/featureThreadPolicy.ts) and test routing, recovery and cancellation. For executable wrappers see [agent commands](../../../../docs/operations/federated-provider-pilot.md#agent-commands). Absolute paths and other machines can bypass wrappers, so enforce authority in T3 itself.

## Ship a skill pack to T3 providers

Use the Node Federation module `t3_api/feature-skill-pack` to deliver one skill or a pack. Pick a distinctive prefix matching `^[a-z][a-z0-9-]{0,31}$`. The first available plugin owns it. For example, a TraceDecay skill can teach [T3 code queries](../../../../apps/server/src/mcp/toolkits/projectCode/tools.ts) and use the current thread’s checkout.

```ts
import { defineFeatureSkillPack } from "t3_api/feature-skill-pack";

const pack = defineFeatureSkillPack({ prefix: "tracedecay" });
const releaseFields = { skillPack: pack.skillPack, operations: [pack.operation] };
const reader = pack.implement({
  version: "1",
  skills: { "exploring-code": markdown },
});
```

In the [format 29 release](../../../../packages/plugin-api/src/featureRelease.ts), add `releaseFields.skillPack` and append its operation to existing operations. Return `reader` alongside other handlers in `featurePlugin.activate`. Bundle the Markdown, including YAML `name` and `description`, with the Node remote. The key becomes `$tracedecay:exploring-code`. Use `files` for references or a complete pack tree. Each file takes a relative `path`, string or byte `content`, and optional `executable` flag. The SDK handles hashing and chunking.

[T3 loads the pack](../../../../apps/server/src/skillPacks/SkillPacks.ts) through an active project with `orchestration:read`. Serve only trusted, project-independent build files. Keep secrets out. Change `releaseId` when contents change. The host caches by plugin ID and release ID across restarts.

### Check provider delivery

[The composer](../../../../packages/client-runtime/src/providerSkills.ts) merges `pluginSkills` with each provider's skills. Pack entries take precedence for matching names. **Native plugins coexist by default.** Only list providers in `skillPack.replacesNative` when replacing the whole native plugin. For example, `["codex", "claude"]` requests [launch overrides](../../../../apps/server/src/skillPacks/nativePlugins.ts) for matching `prefix@marketplace` plugins on both providers. Saved settings stay intact.

Verify a user mention on [start](../../../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts) and [steer](../../../../apps/server/src/orchestration-v2/ProviderTurnControlService.ts). Check that the provider can read the [expanded path](../../../../apps/server/src/skillPacks/composer.ts) and relative references. Naming the prefix alone gives a locator. Unrelated prompts stay unchanged. Declare `modelRoles` only for workflows that use them. They require T3 orchestration tools and respect user selections. Test a cold start without a project, first project creation and disablement with a native skill present.
