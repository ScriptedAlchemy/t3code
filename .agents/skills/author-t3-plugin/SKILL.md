---
name: author-t3-plugin
description: Design, build, review or debug T3 Code Module Federation plugins and their host SDK hooks. Use for native feature integration, agent tools and skills, provider remotes, client contributions, settings, packaging or activation in T3 Code and external producers.
---

# Author a T3 Code plugin

Start with the action people or agents already take. Find the T3 service that answers it, the UI or tool that calls it and the authority that owns the data. State what the plugin adds, how it is selected, and what the same action does when the plugin is off. Use the current checkout and the producer’s target release. A fork can have hooks that upstream lacks.

## Choose the smallest contract

| Desired behavior                                                                                    | Start here                                                        |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Enrich an existing read, supply a selected implementation, or share functionality between plugins   | [Native services and SDK hooks](references/native-integration.md) |
| Read or change state, react to turns, supply agent context, use models or run a checkout worker     | [Server features](references/server-features.md)                  |
| Add settings, a screen, a view, a command, a composer action or mobile UI                           | [Client composition](references/client-composition.md)            |
| Expose a distinct agent action, deliver a skill pack, route threads or handle a program invocation  | [Agent integration](references/agents.md)                         |
| Add a model driver, adapt an existing account, read usage limits, supply a vault or extend previews | [Providers, vaults and previews](references/specialized-hosts.md) |
| Build, install, debug missing behavior, update or roll back                                         | [Release verification](references/verify-features.md)             |

## Work from the host out

1. **Trace one round trip.** Follow the native caller through authorization, storage or cache and response rendering. Check the server, WebSocket client, agent and scheduled task paths that actually exist. Compare the corresponding upstream path when changing the fork. Reuse T3’s identifiers, pagination, checkout selection and navigation.
2. **Separate ownership.** T3 owns grants, session lifetime, user choices, original records and platform controls. The remote owns its algorithm, derived state and presentation. Prefer a typed JavaScript operation behind the native action. Reserve a new agent tool for an independently useful action. A skill can teach a workflow, but it cannot register or authorize a capability.
3. **Build one vertical slice.** Start with the closest working producer. Keep official plugin code in [t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins) and an independently distributed companion in its own repository, such as [TraceDecay](https://github.com/ScriptedAlchemy/tracedecay/tree/master/plugin/t3). Use T3’s [examples](../../../examples/) for host fixtures. If the SDK lacks a hook, add the narrow reusable contract in T3 and exercise it with a fixture before depending on it in the remote.
4. **Match the running host.** Check [release admission](../../../packages/plugin-api/src/featureRelease.ts), including `isHostedFeatureRelease`, and [runtime exports by target](../../../packages/plugin-api/src/federation.ts). A valid manifest or a successful type import alone cannot prove the host will load the implementation. Preserve plugin IDs, give new containers unique names and publish changed code under a new release ID.
5. **Demonstrate the difference.** Use the [verification recipe](references/verify-features.md) with a trusted emitted artifact and an isolated home. Trigger the same native action with the plugin off, on, failing and restored. Verify the added result, the unchanged host behavior and the absence of duplicate calls. Include tested versions, surfaces, permissions, missing coverage and the disable or rollback path in the handoff.

For a durable multi-thread workflow built with existing tools, see [t3-workflows](../../../skills/t3-workflows/SKILL.md).
