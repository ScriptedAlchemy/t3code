# Providers, vaults and previews

Choose the loader that owns the action. Check each driver's or vault's public interface and host fixture.

## Extend a model provider

CPA 3.2.0 prepares an existing Codex or Claude Code account to use CLIProxyAPI. T3's [usage service](../../../../apps/server/src/usage/UsageLimitSources.ts) reads hub limits and handles reset credits. Check that the target host has the built-in reader before upgrading. Keep the routing key separate from the hub management key. Verify hub usage with CPA disabled, then enable CPA and verify that only the selected account changes route.

- **Change how an existing account starts.** Use a [format 2 provider release](../../../../packages/plugin-api/src/release.ts) with a [preparation](../../../../packages/plugin-api/src/providerPreparation.ts). Declare driver kinds, opt-in, order and the exact config fields and environment names used. Return a limited patch. T3 retains the saved configuration. Version 2 of the preparation supports settings and presets. Verify the [selected account](../../../../docs/operations/federated-provider-pilot.md#route-one-account-through-an-external-plugin), an unselected one and cancellation during startup. Keep secrets out of preset labels, errors and telemetry.
- **Add a driver.** Start from the [provider fixture](../../../../examples/provider-fixture/src/). Publish a matching Node driver and browser client as `providerPlugin` with one `provider.json`. Match the host API, Effect version, driver identity and ownership. A settings-only fixture proves discovery and persistence. For a working driver exercise send, stream, steer, stop, resume, failure and restart against a test account. Check [availability after disabling or changing a release](../../../../docs/operations/federated-provider-pilot.md#availability-saved-accounts-and-release-changes).
- **Supply a usage reader.** Only claim `usageLimitSources` if replacing the host reader is the goal. The [release schema](../../../../packages/plugin-api/src/release.ts) accepts only `cliproxy`. A claim needs a matching Node [implementation](../../../../packages/plugin-api/src/usageLimitSource.ts). Check [loading](../../../../apps/server/src/plugins/providerPlugins.ts) and the failure path. An enabled claim that fails to load leaves the reader unavailable.

Verify the [published manifests](../../../../docs/operations/federated-provider-pilot.md#publish-a-remote), every chunk, browser origin, target selection and restart. Pairing to a server does not authorize that server to load browser code on a client.

## Supply a vault

Use the [secret provider fixture](../../../../examples/secret-provider-fixture/) and [vault installation procedure](../../../../docs/operations/federated-provider-pilot.md#secret-provider-plugins). A Node-only `vault.json` declares public field and reference metadata. The [server implementation](../../../../packages/plugin-api/src/secretProviderServer.ts) supplies the driver. T3 resolves references. Keep values out of settings, thread messages, tool results, screenshots and logs.

Install in a disposable home using a trusted digest. Test with synthetic values, missing selection, a failed load, restart, disable and recovery. A provider kind retains its owner after removal. Check whether `T3CODE_SECRET_PROVIDER_PLUGINS` overrides the installed selection, even when empty.

## Extend a preview

- To act on a browser tab use the [existing toolbar, menu or panel](../../../../docs/operations/federated-provider-pilot.md#preview-browser-extensions) and host controller. Respect the control lease. For a navigation restriction declare canonical origins in `browser.navigation.deny`. Verify the [policy](../../../../packages/plugin-api/src/browserHostPolicy.ts) on the process that runs each browser, including redirects and a selected remote failing to load. A navigation policy does not filter every subrequest.
- For another preview target use the [feature preview interface](../../../../packages/plugin-api/src/featurePreview.ts). Bind the target and handle to one session. Recheck host authorization immediately before capture and dispatch. Distinguish viewer images from agent observations. A click requires the private receipt for that observation and window-local logical coordinates. End the handle on completion, cancellation or lost authority. Exercise stale receipts, changed targets and denied access without changing privacy grants.
