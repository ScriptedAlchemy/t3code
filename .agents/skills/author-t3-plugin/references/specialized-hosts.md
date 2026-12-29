# Providers, vaults and previews

Choose the loader by who owns the action. The feature SDK export covers feature development. Driver and vault implementations need their own public interfaces and compatible host fixtures.

## Extend a model provider

- **Change how an existing account starts.** Use a [format 2 provider release](../../../../packages/plugin-api/src/release.ts) with a [preparation](../../../../packages/plugin-api/src/providerPreparation.ts). Declare driver kinds, opt-in, order and the exact config fields and environment names used. Return a limited patch. T3 retains the saved configuration. Version 2 of the preparation supports settings and presets. Verify the [selected account](../../../../docs/operations/federated-provider-pilot.md#route-one-account-through-an-external-plugin), an unselected one and cancellation during startup. Keep secrets out of preset labels, errors and telemetry.
- **Add a driver.** Start from the [provider fixture](../../../../examples/provider-fixture/src/). Publish a matching Node driver and browser client as `providerPlugin` with one `provider.json`. Match the host API, Effect version, driver identity and ownership. A settings-only fixture proves discovery and persistence. For a working driver exercise send, stream, steer, stop, resume, failure and restart against a test account. Check [availability after disabling or changing a release](../../../../docs/operations/federated-provider-pilot.md#availability-saved-accounts-and-release-changes).
- **Show account limits.** Check the accepted `usageLimitSources` in the release schema first. Currently it permits `cliproxy`. The [reader contract](../../../../packages/plugin-api/src/usageLimitSource.ts) describes the data and lifetime. Keep unsupported sources explicit. Model generation by a feature uses the [host's generation service](server-features.md), which already has user policy and budgets.

Verify the [published manifests](../../../../docs/operations/federated-provider-pilot.md#publish-a-remote), every chunk, browser origin, target selection and restart. Pairing to a server does not authorize that server to load browser code on a client.

## Supply a vault

Use the [secret provider fixture](../../../../examples/secret-provider-fixture/) and [vault installation procedure](../../../../docs/operations/federated-provider-pilot.md#secret-provider-plugins). A Node-only `vault.json` declares public field and reference metadata. The [server implementation](../../../../packages/plugin-api/src/secretProviderServer.ts) supplies the driver. T3 resolves references. Keep values out of settings, thread messages, tool results, screenshots and logs.

Install in a disposable home using a trusted digest. Test with synthetic values, missing selection, a failed load, restart, disable and recovery. A provider kind retains its owner after removal. Check whether `T3CODE_SECRET_PROVIDER_PLUGINS` overrides the installed selection, even when empty.

## Extend a preview

- To act on a browser tab use the [existing toolbar, menu or panel](../../../../docs/operations/federated-provider-pilot.md#preview-browser-extensions) and host controller. Respect the control lease. For a navigation restriction declare canonical origins in `browser.navigation.deny`. Verify the [policy](../../../../packages/plugin-api/src/browserHostPolicy.ts) on the process that runs each browser, including redirects and a selected remote failing to load. A navigation policy does not filter every subrequest.
- For another preview target use the [feature preview interface](../../../../packages/plugin-api/src/featurePreview.ts). Bind the target and handle to one session. Recheck host authorization immediately before capture and dispatch. Distinguish viewer images from agent observations. A click requires the private receipt for that observation and window-local logical coordinates. End the handle on completion, cancellation or lost authority. Exercise stale receipts, changed targets and denied access without changing privacy grants.
