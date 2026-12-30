---
name: author-t3-plugin
description: Design, build, review, or debug T3 Code Module Federation plugins and SDK hooks. Use for runtime discovery, extending native T3 calls, agent tools and skills, provider remotes, client contributions, packaging, or activation.
---

# Author a T3 Code plugin

Start with the action a user or agent already takes. Trace the caller to the service that owns the answer. Describe what the plugin adds to that call and what the caller sees when the plugin is absent.

## Check for overlap first

Compare the target T3 release with the fork, upstream, and the producer. Follow the action through renames and refactors. Check the removal commit before recreating missing code. Leave deliberate removals alone unless the user wants the behavior back. If T3 now covers the action, reuse it. Keep only the missing behavior in the plugin, as in [CPA account preparation](references/specialized-hosts.md#extend-a-model-provider).

## Choose the smallest contract

| Desired behavior                                                                                    | Start here                                                        |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Enrich an existing read, supply a selected implementation, or share functionality between plugins   | [Native services and SDK hooks](references/native-integration.md) |
| Read or change state, react to turns, supply agent context, use models or run a checkout worker     | [Server features](references/server-features.md)                  |
| Add settings, portable screens, menu entries, views, commands, composer actions or mobile UI        | [Client composition](references/client-composition.md)            |
| Expose a distinct agent action, deliver a skill pack, route threads or handle a program invocation  | [Agent integration](references/agents.md)                         |
| Add a model driver, adapt an existing account, read usage limits, supply a vault or extend previews | [Providers, vaults and previews](references/specialized-hosts.md) |
| Build, install, debug missing behavior, update or roll back                                         | [Release verification](references/verify-features.md)             |

## Extend the call through Module Federation

1. Trace authorization, storage, and rendering for each caller, including supported agent tools and scheduled tasks. T3 owns the original records, session, and grants. The remote owns its algorithm and derived state. Prefer a typed operation behind the existing action. Add a tool only for a distinct action.
2. Keep the implementation in [t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins) or the independent producer, such as [TraceDecay](https://github.com/ScriptedAlchemy/tracedecay/tree/master/plugin/t3). If the host lacks a hook, [add a reusable contract](references/native-integration.md#when-the-sdk-needs-a-new-hook) with a [host fixture](../../../examples/). Ship that contract before relying on it.
3. Check [release admission](../../../packages/plugin-api/src/featureRelease.ts), including `isHostedFeatureRelease`, and the target's [runtime exports](../../../packages/plugin-api/src/federation.ts). Discover compatible operations from active releases. Never hardcode a producer list in T3. Honor explicit user selections and host permission checks.
4. [Verify discovery](references/verify-features.md#prove-discovery-with-one-host-build) with a trusted build in an isolated home. Show that an unfamiliar plugin can extend the same call without shipping a new T3 build. Report the host and producer versions, observed result, fallback, and untested clients.

For a durable multi-thread workflow built with existing tools, see [t3-workflows](../../../skills/t3-workflows/SKILL.md).
