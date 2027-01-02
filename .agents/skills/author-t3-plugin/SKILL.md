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

## Rules learned the hard way

- **Test with every plugin installed.** One plugin's standing context reaches every thread, so it can break another plugin's tests while its own pass. [Build all, run all app suites](references/verify-features.md#test-with-every-plugin-installed).
- **Keep standing context to a sentence or two.** Every turn pays for it. Give general advice a [late `order`](references/server-features.md#keep-standing-context-small).
- **Prefer a host hook to a workaround, and break the API when that gives the right shape.** Nobody else writes plugins yet, so add no fallback for an older host and no format bump for compatibility. Change the hook, [update our plugins and ship the host first](references/native-integration.md#when-the-sdk-needs-a-new-hook).
- **Leave upstream's files alone.** Each edit there makes the next sync harder. Use an extension point, such as [citations for thread search](references/native-integration.md#add-evidence-to-thread-search).
- **Never leave work without a turn.** A second wake is harmless, a missed one leaves the plan stuck. [Count real turns](references/server-features.md#never-leave-work-without-a-turn).
- **Keep decisions pure and model-check them.** The agent or the host does the I/O, so a model can import [the rule that ships](references/server-features.md#keep-decisions-pure).
- **Look at the built plugin in a real host.** A panel has [less room than the window suggests](references/client-composition.md#design-for-the-real-size).
- **A merge to `main` in t3-plugins publishes.** Change the `releaseId` with the plugin, then [confirm the release](references/verify-features.md#release-an-official-plugin).

For a durable multi-thread workflow built with existing tools, see [t3-workflows](../../../skills/t3-workflows/SKILL.md).
