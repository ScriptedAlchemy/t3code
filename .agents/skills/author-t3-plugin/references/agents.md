# Reach agents through T3

## Start with the action

- A native T3 tool can call a federated JavaScript operation directly. For example, [project code](../../../../apps/server/src/mcp/toolkits/projectCode/handlers.ts) uses the selected reader. No separate plugin MCP connection or instruction to redirect the agent is needed. Keep an external product’s standalone transport independent.
- For a distinct read, declare a [feature tool](../../../../packages/plugin-api/src/featureRelease.ts) with `access: "read"` and the existing `operationId`. Register the handler once. For a change, use `access: "command"`, matching domain, command and version, and the correct effects. Environment commands require `effects: "host"`. Preserve confirmations and retry identity.
- Use a small set of operations an agent can distinguish. Describe the task, required inputs, defaults, ownership, important limits and what to do on incomplete results. Plugin names can be hashed in the [toolkit](../../../../apps/server/src/mcp/toolkits/features/toolkit.ts). Check the actual advertised names and descriptions under full and deferred discovery. Search by the user’s words and by plugin name, then execute a real call.
- For thread reads, grant `descendantRead` or `linkedEnvironments` only when the semantics survive that boundary. Check [peer reads](../../../../apps/server/src/mcp/toolkits/features/peerReads.ts). Project and environment tools require format 29 and cannot use those options or preview results. Test a child with omitted IDs, a wrong project, revoked access and a disconnected peer.
- To deliver context without a tool call, use [turn contributors and receipts](server-features.md). Count successful native contributions, standalone tool calls and automatic deliveries separately. A low count of manual calls does not measure a hook’s use.

## Decide whether instructions belong in a pack

Keep repository-specific development guidance in a repository skill. Supply a plugin `skillPack` when users need a discoverable workflow wherever the plugin runs. Follow [pstack](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/pstack) and [SkillPacks.ts](../../../../apps/server/src/skillPacks/SkillPacks.ts).

- Declare a unique prefix and project read operation. Match the host’s index, file chunks, paths, lengths and content hash. Keep the pack project-independent when the composer can request it through any active project. Verify the installed `prefix:skill` resolves its relative references.
- Describe tasks using the actual exposed API. Check the provider’s [pack contract](../../../../apps/server/src/skillPacks/providerContract.ts). Use `replacesNative` only for a deliberate same-prefix replacement. Check the disabled and missing-project cases. Declare model roles only for workflows that consume them and respect user selections.
- For a new thread kind or continuation policy, use [featureThreadPolicy.ts](../../../../packages/plugin-api/src/featureThreadPolicy.ts) and test routing, recovery and cancellation. For executable wrappers see [agent commands](../../../../docs/operations/federated-provider-pilot.md#agent-commands). Absolute paths and other machines can bypass wrappers, so enforce authority in T3 itself.
