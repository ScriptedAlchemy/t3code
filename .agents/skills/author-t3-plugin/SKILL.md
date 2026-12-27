---
name: author-t3-plugin
description: Build, extend, or debug a T3 Code Module Federation plugin in t3-plugins using t3_api. Use for server features, automatic agent context, project workers, plugin tools, browser contributions, or provider remotes.
---

# Author a T3 Code plugin

Start with the user-visible behavior. Identify what triggers it, where it runs, and what should happen when the plugin is absent or disabled. Use the smallest existing host contract that covers those cases. For durable automation across threads, use [t3-workflows](../../../skills/t3-workflows/SKILL.md).

## Pick a working producer

| Need                                                         | Start here                                                                                                                                                                                                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Automatic agent feedback, a scoped tool, or a project worker | [TLA-ts](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/tla-ts) and the [server feature recipe](references/server-features.md)                                                                                                        |
| Server data plus a web or desktop control                    | [Thread Context](../../../examples/plugin-thread-context/src/release.ts) and its [paired installation](../../../docs/operations/federated-provider-pilot.md#install-a-paired-release)                                                                  |
| A screen or settings on every client, phones included        | [Archive example](../../../examples/plugin-thread-context/src/archiveServer.ts) and [host-drawn screens](../../../docs/operations/federated-provider-pilot.md#environment-operations-and-host-drawn-screens)                                           |
| A change for the whole machine, from a screen or an agent    | The archive example's commands and [environment commands](../../../docs/operations/federated-provider-pilot.md#change-something-for-the-whole-environment)                                                                                             |
| Browser-only UI                                              | [PR Lens](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/pr-lens) or [composer contributions](../../../docs/operations/federated-provider-pilot.md#composer-ui-composition)                                                           |
| A model provider or secret provider                          | Use the [provider contract](../../../docs/operations/federated-provider-pilot.md#publish-a-remote) or [secret provider contract](../../../docs/operations/federated-provider-pilot.md#secret-provider-plugins). Each has its own loader and selection. |

Work in [t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins) for official plugins. Follow its build and test instructions and the closest producer under `plugins/`. Reserve this repository’s `examples/` for host fixtures. Give new plugins unique IDs and container names. Preserve an existing plugin’s ID and change its release ID when publishing changed code.

## Connect the feature

- Check [feature release validation](../../../packages/plugin-api/src/featureRelease.ts), especially `isHostedFeatureRelease`. A decodable descriptor can still request capabilities the host cannot execute. Follow the [UI contract](../../../packages/plugin-api/src/uiRelease.ts) for browser-only plugins.
- Keep declarations and executable code in sync. Match the exposed module, identity, target, operation versions and contribution IDs against what the host loads. Import host modules through `t3_api/<name>`, for example `t3_api/ui` or `t3_api/feature-server`. Check [which modules are available on each target](../../../packages/plugin-api/src/federation.ts). Let the host load the implementation from its manifest. Static imports in the app bypass selection and add startup cost.
- Configure the standard Module Federation plugin in Rspack or Rsbuild with `t3_api@t3:plugin-api`. The app supplies it in memory. Outside the app, use the running host or set `T3_API_URL` to the matching published API base above `node/` and `web/`. Keep React and Effect shared as singletons. Verify the exposes, shares and remotes in `mf-manifest.json`.
- If the SDK lacks a capability, add a narrow, reusable hook. Keep scope, authorization, cancellation and release lifetime in the host. Keep product behavior in the remote. Exercise a host with no plugin selected.

## Prove the release

1. Build in t3-plugins and run the focused Rstest suite against the matching `t3_api`. For Node-only or paired features, use the [isolated install recipes](references/verify-features.md). Treat plugins as trusted executable code.
2. Load the emitted remote through the real host. Trigger a visible result, verify disable or unavailability, and check recovery. For UI changes, stage the browser artifacts and use [test-t3-app](../test-t3-app/SKILL.md). Check client support separately from server availability.
3. Run the app tests in t3-plugins against the target release. For changes to the host contract, also check the [federation workflow](../../../.github/workflows/federated-provider-pilot.yml) in this repository.
4. Document how to opt in, reproduce one result and turn the plugin off. Report the tested artifact and host, the surfaces exercised, and any missing coverage.
