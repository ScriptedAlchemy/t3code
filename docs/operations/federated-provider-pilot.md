# Federated provider plugins

## Add a remote to the stock app

Register a remote only if you trust the publisher and its artifact hosts. The plugin runs with the privileges of the T3 server and browser. The publisher can change the code at the same URLs after registration.

In **Settings → Plugins**, select the environment, click **Add source**, and paste the publisher’s `provider.json` URL. Restart T3 Code on that machine, then reload any connected browsers. Use **Add provider** to create an account. For a plugin that prepares existing accounts, open the account and choose a profile under **Connection**.

The page lists the saved releases. **Roll back** acts on the entire selection. Each change takes effect after restart. Changing plugins requires permission to operate terminals, manage providers, and maintain the selected environment. Managing another environment changes its saved plugins. To load the corresponding client on your desktop, add the same release to its local environment.

To try the [fixture](../../examples/provider-fixture), run these commands from the repository root with the [development toolchain](./00_development.md) and dependencies installed. Leave the fixture server running.

```sh
pnpm --filter @t3tools/provider-fixture run build:federation
pnpm --filter @t3tools/provider-fixture run serve:federation
```

Paste the printed URL into **Add source** or run the printed `add` command in another terminal, then check the selection. For your own plugin, substitute its release URL.

```sh
t3 plugins add http://127.0.0.1:3102/provider.json
t3 plugins status
```

Expect `Reference Provider (t3/reference-provider) fixture-v1 enabled`. Quit and reopen T3 Code Desktop, or restart the server and reload its web app. In **Settings → Providers → Add provider**, expand the list and choose **Federation fixture**. Save an account and reopen it to check the saved fields. The fixture needs no model service and does not support chat.

`add` registers or updates one remote by `pluginId`. It keeps other remotes and the local distribution. If the local distribution already contains that ID, `add` fails. To **replace the entire selection** with one remote, use `install` instead.

```sh
t3 plugins install http://127.0.0.1:3102/provider.json
```

Run the CLI on the machine that runs T3 Code. Use `--base-dir <home>` on each command to select a specific T3 home. Register the same release on each desktop that needs its controls. The browser loads the selection from the origin that serves the app. A paired server cannot choose executable code for the client. The hosted web app at `app.t3.codes` and mobile clients do not load these plugins.

## Publish a remote

Build a Node driver and a browser client with the public `@t3tools/plugin-api/server` and `@t3tools/plugin-api/client` interfaces. The host manages provider instances, scopes, settings, RPC, and the Effect runtime. API version `1` requires the host's exact Effect version. Build both targets against the T3 revision you plan to support.

The example’s `build:federation` writes `dist/federation/provider.json` next to `node/` and `web/`. Upload that directory together. The two `mf-manifest.json` files come from Module Federation. T3 uses the top-level file to identify the plugin and locate both targets.

For your own build, publish one [`ProviderPluginRelease`](../../packages/plugin-api/src/release.ts) as JSON. The [fixture release](../../examples/provider-fixture/src/release.ts) shows how to generate the descriptor with the installed Effect version. Settings shows the optional `title` and `description` alongside the plugin ID. The CLI shows the title and ID.

```json
{
  "format": 1,
  "pluginId": "t3/reference-provider",
  "releaseId": "fixture-v1",
  "hostApiVersion": "1",
  "effectVersion": "4.2.0",
  "title": "Reference Provider",
  "description": "Example federated provider used to verify T3 Code plugin loading end to end.",
  "providers": [{ "localId": "fixture", "driverKind": "federationFixture", "driverOrder": 100 }],
  "artifacts": {
    "node": { "entry": "./node/mf-manifest.json", "expose": "./provider" },
    "web": { "entry": "./web/mf-manifest.json", "expose": "./provider" }
  }
}
```

1. Use your own plugin and release IDs. Each exposed module must export `providerPlugin` with the matching identity, target (`node` or `web`), and provider declarations. Supply the driver on Node and the client definition on the web. Use format `2` for [provider preparations](#route-one-account-through-an-external-plugin).
2. Upload both complete build directories, including each manifest, `remoteEntry.js`, and its chunks. The example uses `node/` and `web/` beside `provider.json`. T3 resolves relative entries against the descriptor URL. Each target can also use an absolute URL on a separate CDN. Keep browser scripts on the web entry's origin. Packaged desktop allows remote scripts from the exact origins of enabled web entries.
3. Enable CORS for the browser manifest and scripts. The [fixture server](../../examples/provider-fixture/scripts/artifacts.ts) sends `Access-Control-Allow-Origin: *` for its public files. Serve JSON as `application/json` and JavaScript as `text/javascript`.
4. Serve `provider.json` directly, without a redirect. Use public HTTPS URLs for the descriptor and artifacts. HTTP works on loopback for development. Omit credentials, secrets, fragments, and wildcard hosts. Give operators the URL of `provider.json` for `t3 plugins add`.

## Publish a registry

A registry is one JSON file that lists plugins. T3 Code reads it when someone opens the plugin list and installs a verified copy, so you cannot change code that people already installed. Serve the registry and its files over HTTPS without redirects. Plain HTTP works only on loopback.

These commands publish the [fixture](../../examples/provider-fixture) from the repository root and serve it on this machine.

```sh
pnpm --filter @t3tools/provider-fixture run build:federation
mkdir -p /tmp/registry/fixture
t3 plugins pack examples/provider-fixture/dist/federation /tmp/registry/fixture/v1 | sed -n 's/^SHA-256 //p' > /tmp/registry/sha256
cat > /tmp/registry/registry.json <<JSON
{
  "format": 1,
  "name": "My plugins",
  "plugins": [
    {
      "pluginId": "t3/reference-provider",
      "kind": "provider",
      "title": "Reference Provider",
      "description": "Example provider.",
      "publisher": "Me",
      "releaseId": "fixture-v1",
      "hostApiVersion": "1",
      "effectVersion": "4.2.0",
      "platforms": ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"],
      "url": "fixture/v1/lock.json",
      "sha256": "$(cat /tmp/registry/sha256)"
    }
  ]
}
JSON
python3 -m http.server 3103 --bind 127.0.0.1 --directory /tmp/registry
```

An entry can have an `icon`: a square SVG or PNG as a base64 data URL of at most 32 KB. T3 Code refuses a registry over 1 MB as a whole, icons included, so keep them small. T3 Code rounds its corners. It ignores web addresses, so that opening the list never tells a publisher who is looking.

In another terminal, add the registry and install the plugin. Restart T3 Code to load it.

```sh
t3 plugins registry add http://127.0.0.1:3103/registry.json
t3 plugins get t3/reference-provider
```

- `url` names the release's lock, relative to the registry. `sha256` is the SHA-256 of that file. The lock pins every other file, which must stay beside it.
- To add a feature, put its release in `feature.json` beside `web/` and `node/`, pack it the same way, and list it with `kind` set to `feature`. If its package has a `federation-artifacts.json`, use that file as the `url`.
- To list a companion that lives on npm as one package per platform, add `archives`, an object that maps entries of `platforms` to HTTPS `.tgz` addresses on any host. Every package must hold the same `federation-artifacts.json`, because `sha256` pins that one file for all of them. T3 Code uses the package for its own platform and falls back to `url` when there is none. Older versions ignore `archives` and always use `url`, so point it at a served copy of the manifest and its files.
- Give each release a new `releaseId` and a new directory. If the digest of a published `releaseId` changes, T3 Code warns people who installed it instead of offering an update.
- `hostApiVersion` and `effectVersion` must match the host. T3 Code lists a plugin it cannot run, with the reason.

A fork sets its own official registry with `T3CODE_PLUGIN_REGISTRY_URL` at build time.

## Update, disable, or roll back

T3 saves the resolved descriptor at registration. At startup, the server and browser use that saved descriptor to fetch the remote manifests, entries, and chunks. T3 does not copy those files into the local store. Remote URLs have no distribution lock, so the CLI rejects `--lock-sha256` for them.

Publish each release at versioned artifact URLs and keep previous files available for rollback. Run `t3 plugins add <url>` again to pick up descriptor changes, including a new release ID, URLs, or permissions. Restart desktop or restart the server and reload the web app after each change. A failed registration leaves the previous selection in place.

These commands work without contacting the publisher.

Accounts are saved by provider type, so a plugin from another registry, publisher, address or local copy could otherwise use an existing account and its key. A local copy with other files counts as another one, and installing the same files again does not. T3 does not load such a plugin until the user allows it. In **Settings → Plugins** it is marked **Needs confirmation**. Open it, choose **Allow accounts** and restart. On the command line, `get`, `add`, `install`, `enable` and `rollback` refuse and change nothing until you pass `--allow-accounts`. Refusing deletes nothing. An update from the same registry and publisher asks only when it adds a provider type that already has an account. Disabling a plugin keeps its permission, and enabling it again does not ask. Only uninstalling removes it.

T3 allows a source by itself while there is no account to protect. That holds for accounts added while the source runs. If another account is there at a start, such as one made while an older T3 Code ran another source, T3 asks.

T3 counts the accounts in `settings.json`, those an administrator's policy adds, keys a plugin saved itself, and credentials in its environment whose names start with the provider type, such as `CURSOR_API_KEY` for `cursor`. It cannot see sign-ins kept elsewhere, such as the files of a provider's own command line tool. So it also asks whenever another source was allowed before, unless you uninstalled that one. After an uninstall it asks only if one of the accounts above remains.

The permission is in `provider-account-sources.json`. If that file is damaged, or missing after T3 has used it once, nothing is allowed and T3 asks again.

This protects against a changed source, not against a plugin you allowed. Provider code runs inside the server and in the page, with full access, and could send the **Allow accounts** request for another plugin itself.

- `t3 plugins status` checks the saved selection and local files. It cannot confirm remote availability or tell you what a running process has loaded.
- `t3 plugins disable <plugin-id>` pauses one local or remote plugin and all its drivers. Use the plugin ID from `t3 plugins status`, for example `t3/reference-provider`.
- `t3 plugins enable <plugin-id>` reactivates the saved release without fetching a new descriptor. Use `add` to refresh a remote release instead.
- `t3 plugins disable` disables the whole selection and preserves provider ownership and account settings.
- `t3 plugins rollback` swaps the current selection with the previous one, if available. It can undo a disable. It cannot restore remote files that a publisher replaced or removed.

Before downgrading to a T3 version that only understands local installs, use `install` to replace any remote selection with a local distribution. Disabling remote plugins keeps their descriptors.

An explicit `T3CODE_PROVIDER_PLUGINS` overrides installed releases, even when empty. Unset it to return to the installed selection. A browser build made with a nonempty pilot selection keeps using that selection. Use the stock build for installation checks.

## Package a provider for offline use

Use the `t3` command from the release you plan to support. The packer marks bundles as portable across all supported platforms. Use it for platform-independent JavaScript providers only.

Put `provider.json`, `node/`, and `web/` in one directory. In the descriptor, set the entries to `./node/mf-manifest.json` and `./web/mf-manifest.json`. The packer skips `mf-stats.json` and dotfiles in both targets. Remove other private files before packaging. T3 serves the packaged contents of `web/` to clients.

Run these commands from the T3 repository root to try the reference provider. For your own provider, you need only the second command with your build directory. Choose a new output directory.

```sh
pnpm --filter @t3tools/provider-fixture run build:federation
t3 plugins pack examples/provider-fixture/dist/federation ./store
```

The packer runs the installer's checks for both targets and prints the SHA-256 digest of `lock.json` with the install command. It does not run the plugin. Install the package in a test environment and confirm that the server and browser load the declared exports. An `enabled` status alone only confirms selection.

Send the whole output directory to the operator. Share the digest through a separate trusted channel.

`t3 plugins pack` also packages features. Put the release in `feature.json` instead of `provider.json`. A format 29 release needs a build for each platform, so list them all in one `feature.json`. Each `files` value names a subdirectory that contains that platform's `node/`, `web/` and `resources/`. Linux variants also need `libc`, either `glibc` or `musl`.

```json
{
  "variants": [
    { "platform": "darwin", "architecture": "arm64", "files": "darwin-arm64", "release": {} },
    {
      "platform": "linux",
      "libc": "glibc",
      "architecture": "x64",
      "files": "linux-x64",
      "release": {}
    }
  ]
}
```

Replace each empty `release` with the full release for that platform.

## Install a local distribution

`t3 plugins install` replaces the provider selection, including remotes. To replace only the local distribution, pass `--keep-remotes`. T3 keeps the saved remote descriptors and their enabled or disabled states without contacting publishers. A duplicate plugin ID or unreadable selection stops the update. Use `t3 plugins rollback` to restore the previous selection.

```sh
t3 plugins install ./store --keep-remotes --lock-sha256 "$TRUSTED_LOCK_SHA256"
```

To start fresh, install the directory first, then add each remote. This example assumes `./store` does not include the fixture.

```sh
t3 plugins install ./store
t3 plugins add http://127.0.0.1:3102/provider.json
```

The directory contains `selection.json`, `lock.json`, and `installed/<inventory-sha256>/` with an inventory and both Node and web files. Keep credentials out of the distribution. Anyone who can load the app can read the browser selection and web files. Local plugins need no artifact server.

T3 verifies the local files against the distribution lock. To pin the lock too, obtain the expected SHA-256 of `lock.json` separately from a trusted publisher. A matching digest does not authenticate the publisher. A mismatch leaves the previous selection in place.

```sh
t3 plugins install ./store --lock-sha256 "$TRUSTED_LOCK_SHA256"
```

Reinstall a trusted distribution to upgrade or repair damaged files or an unreadable selection.

### Import another remote from a plugin

Declare dependencies in the plugin's Module Federation build. For example, a feature plugin can import the running app's API and a child bundled with its distribution.

```ts
const remotes = {
  t3_api: "t3_api@t3:plugin-api",
  tools: "example_tools@./tools/mf-manifest.json",
};
```

```ts
import { defineFeatureOperation } from "t3_api/feature";
import { read } from "tools/read";
```

T3 supplies `t3_api` in memory on Node and in the browser. Import `t3_api/<name>` for any name that [`appModules`](../../packages/plugin-api/src/federation.ts) marks `host` for the target. Names marked `published` exist only for builds, tests and types, so an installed plugin can't load them. A provider can import `t3_api/provider-host`. A feature can import `t3_api/feature-server` on Node and `t3_api/feature-client` in the browser. Keep Effect and React in `shared`. TypeScript still needs declarations at build time. The in-memory entry has no type download URL, but a running T3 Code [serves the types](./feature-types.md).

Build `example_tools` with an expose named `./read`. Put its manifest, entry and chunks in `tools/` beside the importing manifest and include them in the same target's inventory. Each `./` path resolves from the manifest that declares it. Give every container a unique name. Local installs reject cycles, external child URLs, missing exports and files outside the verified tree.

## Run the environment-based pilot with Grok Build

[Grok Build](../../packages/provider-cursor) (`cursor`) replaces the built-in implementation and keeps the same accounts. This development pilot pairs it with the fixture. Use an isolated checkout and the [pinned development toolchain](./00_development.md).

Install dependencies with `pnpm install`, then build the Node and browser containers and stage both complete browser subtrees:

```sh
pnpm -r --workspace-concurrency 1 --filter @t3tools/provider-cursor --filter @t3tools/provider-fixture run build:federation
pnpm --filter @t3tools/provider-cursor --filter @t3tools/provider-fixture run stage:federation
```

In separate terminals, keep the independent Node artifact servers running before starting T3:

```sh
pnpm --filter @t3tools/provider-cursor run serve:federation
```

```sh
pnpm --filter @t3tools/provider-fixture run serve:federation
```

They bind loopback ports `3101` and `3102`. Both accept a positional port override. The pilot uses the Node manifest at the root of each server. The fixture also serves its release descriptor and both targets for URL registration.

`stage:federation` copies the browser builds into `grok/` and `fixture/` under `apps/web/public/federation/`. The app serves both directories from its own origin. Preserve each directory's layout so the relative paths to manifests and chunks still work. Git ignores the staged files.

Generate the same selection used by the packaged checks and start with an isolated development home:

```sh
export T3CODE_PROVIDER_PLUGINS="$(node scripts/provider-plugin-smoke-selection.ts)"
pnpm run dev --home-dir /tmp/t3-provider-plugin-pilot
```

Use a new directory name if that home already contains data. The selection is read by the server at startup and captured by the Rsbuild configuration at build or development-server startup. The browser uses the derived `VITE_T3CODE_PROVIDER_PLUGINS` value; operators configure the common `T3CODE_PROVIDER_PLUGINS` input.

To update an earlier Grok Build-only pilot checkout, rebuild and stage its Node and browser artifacts with the updated host, remove the previous Grok-specific environment settings, and keep just the `t3/builtin` entry in the selection. The provider instance ID and saved settings stay the same.

The generated selection contains two entries:

| Plugin and release                     | Contribution                                     | Node entry                               | Browser entry                          |
| -------------------------------------- | ------------------------------------------------ | ---------------------------------------- | -------------------------------------- |
| `t3/builtin` / `grok-build-v1`         | Grok Build (`cursor`), exposed as `./plugin`     | `http://127.0.0.1:3101/mf-manifest.json` | `/federation/grok/mf-manifest.json`    |
| `t3/reference-provider` / `fixture-v1` | New `federationFixture`, exposed as `./provider` | `http://127.0.0.1:3102/mf-manifest.json` | `/federation/fixture/mf-manifest.json` |

The loader validates each contribution against its release descriptor. A plugin cannot claim a built-in driver slot unless it uses the reserved built-in owner, and a different plugin cannot take an already owned provider ID.

In Settings → Providers → Add provider, expand the provider list and choose **Federation fixture**. It has an Endpoint, Model, and Account note form supplied by the remote client schema. Save an account with a recognizable name and configuration. The fixture publishes its configured model and resolves the host's `ProviderHost` service; it is a conformance provider without chat sessions or text generation. Grok Build still requires its usual sign-in for an actual conversation. Historical Grok ACP threads remain readable; this release does not reactivate the retired driver.

## Route one account through an external plugin

Install a format 2 release that declares provider preparations and set its options on its page in **Settings → Plugins**. A plugin that declares no options there documents its own setup. Format 1 driver releases still work.

Open **Settings → Providers** and choose a profile under **Connection** on one account. For CPA, use an unmanaged Codex or Claude Code account without manual routing overrides. Check the endpoint number, model count and provider status. The catalog uses the endpoint's exact IDs. A successful catalog read does not verify generation.

Accounts that used the retired CLI proxy stay unavailable until you choose a profile or **Direct**. T3 does not send old credentials to the plugin. **Direct** restores the account's saved launch settings, including any manual overrides. Picker preferences follow the account across profiles for matching model IDs. Missing profiles never fall back to Direct. Changes to a plugin's options on its page in **Settings → Plugins** need no restart.

Refresh models to update the selected endpoint's IDs and labels without interrupting sessions. If discovery fails or returns a different endpoint, credentials or launch settings, T3 keeps the last working catalog. To deliberately pick up a route change, disable and re-enable the account after its sessions finish.

T3 reads CLIProxyAPI hubs and handles reset credits. The [CPA plugin](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/cpa) prepares accounts and discovers models. Starting with CPA 3.2, it leaves usage to T3. Upgrading from 3.1 keeps hub settings and management keys in **Settings → Providers → Usage sources**.

A format 2 release that declares `usageLimitSources` for `cliproxy` replaces the built-in reader for every hub. Use that contract only for a deliberate replacement. An enabled reader that fails to load leaves its hubs unavailable. Disable the reader and restart to restore T3's reader.

## Availability, saved accounts, and release changes

The server reports selected plugin identities and availability in the initial server configuration. The client compares that announcement with its loaded browser release for each connected environment, including subsequent provider updates. A mismatch parks the provider and reports **“The client and device need the same provider plugin release.”** A selected server artifact that is missing or invalid reports **“This provider's plugin is unavailable on this device.”** Other providers and existing threads remain available.

An incompatible account stays visible with its existing instance ID, display name, and configuration. Its remote settings schema is hidden, its controls are disabled, and the Add provider dialog excludes that provider until the releases agree. Existing account configuration is not rewritten to match a missing or incompatible schema. Provider ownership survives removal from the selection so another plugin cannot silently reinterpret a saved provider ID after a restart.

To test an outage in the environment-based pilot, stop the fixture server and restart T3. You can also set the fixture selection's `enabled` field to `false` or point its Node entry to a missing manifest. Save an unrelated setting while the provider is unavailable. Restore the descriptor and artifact, then restart T3. The saved account and model should become usable again with their original values.

To test the handshake, leave the browser build on `fixture-v1` and select server `releaseId: "fixture-v2"` with Node `expose: "./provider-v2"`. The second Node release must load successfully while the browser retains the account and prevents editing it.

For the environment-based pilot, restart the server and rebuild the browser or restart its development server after changing the selection. Each load has a deadline, and an artifact that misses that deadline cannot later publish a contribution. Module evaluation itself is not rolled back; plugins are trusted code and must acquire resources through the provider instance scope.

## Automated verification

[The workflow](../../.github/workflows/federated-provider-pilot.yml) runs when a maintainer applies `run-ci` to relevant PRs targeting `main`, `original-base` and `codex/federated-provider-pilot`, including changes to the public API, fixture, registries, handshake, and packaged checks.

The first job typechecks affected packages, builds the provider fixtures and stages pinned browser releases from [t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins), and runs focused compatibility, ownership, server registry, usage, client registry, and bootstrap tests. Its real Chromium checks load manifests, entries, and chunks through the normal browser loader. The fixture check proves the provider is absent before loading, registers its new ID, and gives the host a schema it can decode. The Grok check continues to cover replacing an existing contribution.

The standalone fixture checker serves the actual Node build on an owned ephemeral port and calls the production generic loader:

```sh
node apps/server/scripts/check-provider-federation.ts
```

It creates an account through the real persisted settings service, then starts fresh settings and registry scopes against the same on-disk home in five states: selected, disabled, missing, valid Node release v2, and restored v1. Each phase verifies the saved instance ID and complete configuration, including an environment value, while unrelated settings are written. Available phases construct the independently loaded driver, read the configured model, and verify that its maintenance path came from the supplied host `ProviderHost` service. The v2 phase also proves that the second Node expose is valid before the packaged browser mismatch check uses it. The checker also launches fresh processes against an installed fixture. It verifies pin rejection, upgrade, repeat installation, rollback, disable, and recovery after damage to a browser file or the activation record. It needs no provider account or model API.

The existing Grok Build artifact checker remains available while the Grok artifact server is running:

```sh
pnpm --filter t3 run check:federation:grok \
  --entry http://127.0.0.1:3101/mf-manifest.json
```

It loads the selected release through the Node host and verifies host service identity, the remote schema, and maintenance resolution through Node built-ins. It does not sign in or make a provider request.

For the actual browser artifact checks, install Chromium once and run the explicit test configuration:

```sh
node apps/web/node_modules/playwright/cli.js install --with-deps --only-shell chromium
cd apps/web
pnpm exec rs test run -c test/federation.rstack.config.ts
```

Ordinary web tests do not require a federation build. The explicit configuration checks both real producers after staging their artifacts.

### Delegated Stop and recovery

The federation workflow exercises the server's Stop and recovery suites with controlled providers. The Stop cases verify that cleanup preserves later child work, that a legacy Stop without a saved scope cannot interrupt the current child, and that a captured source run that cleanup stops or marks cannot delegate locally or start a remote follow-up afterwards. They also verify that a workspace preparation the user retries after the Stop is neither interrupted nor kept from delegating once cleanup finishes. A finished child with no later work and nothing left to stop is skipped by cleanup and gets no marker, so the suite makes no claim about it. The replacement cases exercise exact child interruption after the routing plugin unloads and owned execution recovery after SQLite reopens. These cases run inside the host test harness and use no live provider calls.

### Packaged desktop evidence

The packaged workflow builds both the pilot and stock Linux app. The pilot selects both provider releases and the composer UI fixtures at build time. It uses the actual application archive and native dependencies, and runs four isolated launches:

1. Grok available on both sides.
2. Grok's Node manifest missing while the fixture remains available.
3. The new fixture available on both sides.
4. Valid fixture Node release `fixture-v2` against browser release `fixture-v1`, while Grok remains available.

Every launch opens a copied historical thread database, confirms the seeded thread renders, requests the selected browser manifest/entry/chunks through `t3code://app`, and checks the desktop script policy retains `self` without `unsafe-eval`. It opens the existing saved account in Settings and checks the supplied fields and saved values, or checks the unavailable reason, disabled controls, and omitted schema. The Add provider dialog must offer matching contributions and exclude unavailable ones. Structured server spans prove that available releases construct their driver and a missing artifact does not. The mismatch launch requires successful loading and driver construction for server v2, proving the client guard handles two valid but different releases. The other selected provider must construct successfully in every launch.

Screenshots of the saved account and the available Add flow, plus JSON asset, settings, and server-trace evidence, are uploaded as `federated-provider-packaged-linux`. The smoke modes are `--federated-grok`, `--federated-grok --grok-server-unavailable`, `--federated-provider-fixture`, and `--federated-provider-fixture --provider-release-mismatch`. The smoke helper owns the fixture artifact server on port `3102`; keep the Grok server on port `3101` running separately.

The Grok launch that runs `--feature-transaction-smoke` also takes `--preview-origin-rules`. It adds a `browser.navigation.deny` rule at launch, so the renderer's build-time selection does not contain it and the desktop process must enforce it. Two loopback origins that differ only by port serve the pages. The allowed one must load, redirect and open a popup. Direct navigation, a redirect and a popup to the denied one must all fail without a request reaching it. The evidence is `preview-origin-rules.json`.

Build the fixture before running these checks against a stock package. The packaged CLI installs fixture v2 locally in the first check and adds a publisher URL in the second. Each launch uses a new temporary home. The remote check verifies live web requests, desktop script policy and the Plugins page. CI uploads the evidence as `federated-provider-stock-linux`.

```sh
node scripts/smoke-desktop-app.ts --executable "$APP_EXECUTABLE" --installed-provider-fixture
node scripts/smoke-desktop-app.ts --executable "$APP_EXECUTABLE" --remote-provider-fixture
```

### Policy recovery across launches

This check opens a stock package three times with one temporary home. A thread's routing plugin is available in the first launch, missing in the second and restored in the third. Stop and Decline must work without the plugin. Approval must wait for it, then start the original request once. The provider and plugin are fixtures and call no model.

```sh
pnpm --filter @t3tools/provider-fixture run build:federation
pnpm --filter @t3tools/plugin-thread-context run build:policy-recovery
pnpm --filter @t3tools/plugin-thread-context run build:context
pnpm --filter @t3tools/plugin-thread-context run build:conversation
pnpm --filter @t3tools/plugin-thread-context run build:request-navigation
pnpm --filter @t3tools/plugin-thread-context run build:index
node scripts/smoke-policy-recovery.ts --executable "$APP_EXECUTABLE" --artifacts-dir policy-recovery-check
```

A fourth launch runs one conversation through the app's own controls with five of six other plugins, installed first. Two add context to each prompt, one delegates a review and proposes follow-ups, one adds text to the draft, and one indexes from the composer. Partway through, the index plugin loses its helper; the rest must carry on. The check compares each accepted context plan with the stored user text and the input the provider reports.

The sixth plugin opens pending approvals by keyboard from its project page and its thread panel. The check covers a request in the same project, one owned by a child's child and one in another project, first in the packaged window and then in Chromium paired with the same server. Opening a request must focus it without answering it. A request that another client answers while it is opening must be refused, with focus left on the page. The host's own buttons then answer it, and the held provider turn ends only when that answer arrives. Install Playwright's Chromium first.

The artifacts directory holds the public state compared at each stage, screenshots and the process IDs of each launch. CI includes it in `federated-provider-stock-linux`. The fixture cannot resume a session, so this does not cover turns that continue after a restart.

## Composer UI composition

Web and desktop builds can load optional composer plugins independently of provider selection. The staging script builds the Composer layout and Draft action demos from [plugins/](../../plugins/). It downloads the published build of Follow from [t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins) and verifies its lock and files before staging them. When changing the host API or React version, test a compatible Follow build and update its pin and [test release](../../apps/web/test/uiReleases.ts) together.

```sh
node scripts/stage-composer-federation.ts
export T3CODE_UI_PLUGINS="$(node scripts/composer-plugin-smoke-selection.ts)"
pnpm run dev --home-dir /tmp/t3-composer-plugin-pilot
```

To work offline, pass `--demos-only` to the staging script. It builds the two demos and leaves any staged copy of Follow alone.

Use a fresh temporary home. The selection enables the layout's `frame` decorator and `compact` replacement, plus a toolbar action and a validator from a second plugin. Choose **Insert fixture draft** in an editable composer. Add `[fixture-block]` to reject a send, then remove it to allow the message. Add `[fixture-crash]` to trigger a render failure in the decorator. The editor, attachments, send controls, toolbar action and validator stay available.

Only trusted plugins should run here. The browser checks the declared UI API and React versions before loading a remote. Each remote consumes the host’s React, JSX runtime and composer controller. Replacements must declare both auxiliary controls and toolbar slots. If a view is missing or incompatible, the composer uses the remaining contributions and falls back to its built-in footer. The host owns the draft, Send, Stop, and authorization checks. The built-in editor stays active unless you explicitly select an editor contribution.

To try the plain-text editor in the staged example, set `selectedEditor` to `t3/composer-layout/plain-editor` in the UI selection. Remove that field to return to the built-in editor. Attachments, inline references and pending answers use the built-in editor. If the remote fails or unloads, the draft stays in the composer.

A composer controller can also choose the model and plan mode for the draft it was given. Its snapshot has `interactionMode`, `modelSelection` and `availableModels`, which lists only the models the user could pick there. `requestInteractionMode` and `requestModelSelection` return `false` when the host refuses. It refuses without `orchestration:operate`, while the user answers a question, while a message waits to send or is being sent, for a model outside `availableModels`, for plan mode when the chosen provider does not support it, and after the draft changes or the plugin unloads. A started thread keeps its usual model restrictions, and a draft set to several models takes no single model choice. `requestSubmit` returns `false` until the snapshot shows the accepted choices.

For asynchronous edits, check `actions.supportsExpectedRevision` before starting. Older hosts ignore revision options. Pass `{ expectedRevision: snapshot.revision }` as the last argument to any composer action to refuse it if the published snapshot has changed. Read the new snapshot before deciding whether to retry. The revision tracks rendered snapshots, so it cannot distinguish edits within a single render.

The synchronous `composer.intent.validate` hook checks new drafts before dispatch, including drafts submitted to the queue and dictation that finishes after navigation. A missing required validator, an exception, or an asynchronous result blocks the send and keeps the draft. A validator that requires a service of another plugin blocks the send until that service has started. It does not wait for services its own plugin provides. Pending answers, Resume with an empty draft, and dispatch of previously queued work stay under host control.

A client plugin can provide services to other client plugins. The host starts each provider when a view opens, after the providers it declares as dependencies. Providers that do not depend on each other have no guaranteed start order, so declare every service a provider needs. The host waits 10 seconds for each plugin's services to start, not counting the wait for its dependencies. After that, calls to it return `unavailable`, and plugins that require it are reported as unavailable. The same attempt continues in the background for up to 2 minutes in total. If it succeeds, the plugin and those that require it start, and their extensions appear without a reload. A plugin that uses it optionally has already started without it, so resolve an optional service where you use it instead of keeping the answer from the start. If the attempt fails, is withdrawn or reaches the limit, the host closes whatever it had opened. It tries again once the last view of that thread or project closes and a new one opens. The server starts its own plugins with the same two limits, and there a failed plugin can also be started again from Settings.

To return to the stock composer, unset `T3CODE_UI_PLUGINS` and rebuild the browser or restart the development server. The provider installer and installed release selection are independent of this build setting. Native mobile clients do not load browser UI plugins.

After staging, run the browser check separately from ordinary tests.

```sh
cd apps/web
pnpm exec rs test run -c test/composer-ui.rstack.config.ts
```

The Chromium check uses the real browser loader and verifies that a corrected draft dispatches once. The packaged Linux job adds `--composer-plugins` to its available Grok launch to check the independent JavaScript and CSS requests, desktop script policy, keyboard and button validation, and draft and attachment retention after a view fails.

### Feature views

A feature can declare a `view.contribution`, `view.decorator`, or `view.replacement` on a browser view surface. Contributions render alongside the built-in content. Decorators receive `Original` to render the next admitted decorator or selected replacement. At the end of the chain, `Original` renders the built-in view.

A custom build can select one replacement per surface through `selectedViews` in `VITE_T3CODE_UI_PLUGINS`, for example `{"file.preview": "example/review/source"}`. The host falls back to the built-in view when the selected replacement is unavailable or fails to render. A preview extension receives source only while the current environment admits its release and the host can verify the file and its owner.

Around `thread.linked-items`, a decorator can pass `Original` an `arrangement` with the ids of rows to hide and the order to show them in. The host ignores unknown ids and keeps the layers of a stack together. Hidden rows from several plugins add up, and the outermost plugin that orders rows decides the order. When a view fails, its arrangement goes with it.

In read-only workspace previews, `file.preview` supplies a checkout-relative `path`. In thread attachment previews, `path` is the uploaded file's display name and carries no checkout location. The editable file panel (`FilePreviewPanel`) accepts additive `file.preview` contributions and `file.preview.actions` with saved source. The host owns the editor and its draft.

The browser shows a plugin's view only when the environment lists that plugin as running. A browser-only release is not listed, so a plugin with views needs a Node entry, even one that does nothing.

### Agent commands

A format 29 feature can name programs in `agentCommands` and export a script for each one in `agentCommands.programs`. Agents that T3 Code starts on this machine then run the script instead of their own program. The script gets the agent's arguments, environment and folder. To run the real program, it searches `PATH` without the folder in `T3_AGENT_COMMANDS_DIR`.

When a plugin stops, T3 Code removes its launchers from the agent's command folder. The caller owns each running process. A script that has already loaded can still read input, write output and finish after the plugin stops or is replaced. Handle the loss of any plugin resources the script uses.

`reviewShellCommand` can also refuse a Claude shell command before it runs, with a reason for the agent. If it throws, the command runs.

Commands named by full path, scripts that replace `PATH` and agents on other machines are not covered. Do not use this as a sandbox. Two enabled plugins cannot answer the same program.

## Install a browser-only plugin

The feature installer also accepts one browser-only release. The [PR Lens instructions](https://scriptedalchemy.github.io/t3-plugins/) show how to install a review layout without rebuilding the host. Pass the packer a selection with one enabled UI plugin and a build directory containing only `web/`. The packer pins the target Effect version. The host serves the verified browser files and loads no server code for that release.

Browser-only and paired releases share one feature selection and one rollback history. `t3 plugins feature add` installs a release alongside the others, while `install` replaces them all. To use an installed footer replacement, run `t3 plugins feature footer <plugin-id>/<replacement-id>`, or turn it on from the plugin's page in **Settings → Plugins**, then restart and reload. `t3 plugins feature footer default` restores the built-in footer. The editor is a separate choice, and a custom build's explicit `selectedReplacement` takes precedence.

Before downgrading to a host without footer selection, run `t3 plugins feature footer default` on the newer host. Older hosts reject the saved footer field even when its plugin is disabled. Resetting the footer keeps the selected editor. The previous selection still contains the footer, so avoid `t3 plugins feature rollback` on the older host until another feature change replaces that selection.

### Choose an installed editor

An installed plugin can offer a plain-text editor. Installing it leaves the built-in editor in place. The [Composer layout demo](../../plugins/composer-layout/src/client.tsx) shows how to write one. After installing such a plugin, select its editor against the same T3 home.

```sh
t3 plugins feature editor <plugin-id>/<editor-id>
```

Restart the server and reload the page, or quit and reopen desktop. Use **Send** to submit from the plain-text editor. Run `t3 plugins feature editor default` and restart to restore the built-in editor. A custom build's explicit `selectedEditor` takes precedence.

### Follow agent work

The Follow plugin adds a **Follow** panel that shows what the agent is working on now: the file it read or changed, the browser tab or device it drove, or the PR it touched. Browser tabs and devices are watched, not controlled. Scrolling, clicking or typing in the panel pauses it, **Pin** keeps the current view while the agent moves on, and **Resume** returns to the latest work. A paused view can be attached to the draft.

Install **Follow** from **Settings → Plugins** on the host or use the [published instructions](https://scriptedalchemy.github.io/t3-plugins/).

Restart the server and reload the page, or quit and reopen desktop. Open **Follow** from the right panel's add menu or the command palette. Run `t3 plugins feature disable t3/follow` and restart to remove it. On a phone, open it from a thread's menu under **Workspace panels**.

A `workspace.panel` contribution on web or desktop can reveal a pending approval or question with `actions.openResource({ kind: "runtime-request", environmentId, threadId, requestId })`. Pass the request's canonical owning thread. A provider-native child's request can belong to the root thread even when the execution node points to the child. [Workspace resource contract](../../packages/plugin-api/src/activity.ts)

A panel can open a pending request in its own thread or a descendant in Activity. If the active release declares a project worker with `evidence: { version: "2" }`, the panel can also look up an unloaded thread in the same project, including a sibling outside Activity. For archived projects, that worker must set `includeArchived: true`.

For an unloaded owner, `actions.canOpenResource` indicates that the host can attempt a lookup. Opening checks the live session and `orchestration:read`. The host verifies both threads belong to the project before and after loading the owner, then checks that the exact approval or question is still pending.

The host reveals the existing composer controls. Responding still requires `orchestration:operate` and a live response capability, so a pending `not_resumable` request can be viewed with responses disabled.

### Keep a scene across panels, pages and projects

A page or panel that draws an expensive scene can avoid rebuilding it when the user moves. Both features are optional. Hosts that predate them ignore the flag and omit the prop, so the plugin must still work after an ordinary remount. The UI API version is unchanged.

- `presentation` is the same opaque object for a release's `workspace.panel` and `navigation.page` in one window and environment. Use it as a `WeakMap` key to hand a renderer from the mount that closes to the one that opens. Clear all project data from the renderer first. The host replaces the object when the session, its permissions, the registration or the release generation changes, and about a minute after the last surface closes. A thread pop-out receives none.
- `retainAcrossProjects: true` on the executable `navigation.page` contribution keeps the component mounted when only the project changes. The release manifest does not change. The host refuses the old project's client as soon as the route moves, then delivers the new `scope`, client, `projectNavigation` and `actions` in one render. Reads still in flight resolve as `cancelled`.

A retained component keeps its own React state. Drop everything read from the previous project when `scope.projectId` changes, and call `useFeatureClient()` in render instead of storing the client. Thread-scoped pages, search results, a replaced checkout, a lost permission, a reload and a disabled plugin still unmount the page. [Page contract](../../packages/plugin-api/src/ui.ts)

### Use the host from any component

A component below a `navigation.page`, `settings.page` or `workspace.panel` can call hooks instead of taking those surfaces' props. The hooks return what the surface's own props hold, with the same limits.

```tsx
import * as T3 from "@t3tools/plugin-api/ui";

function OpenElsewhere({ source }: { source: T3.WorkspaceSourceLocation }) {
  const { projectId } = T3.usePluginScope();
  const projects = T3.usePluginProjectNavigation()?.getSnapshot() ?? [];
  const actions = T3.usePluginActions();
  const listed = projects.some((project) => project.projectId === source.projectId);
  if (!actions?.openSource || !listed) return null;
  return (
    <button onClick={() => void actions.openSource?.(source)}>
      {source.projectId === projectId ? "Open" : "Open from another project"}
    </button>
  );
}
```

Keep `@t3tools/plugin-api/ui` in `shared` with `import: false`, as [the sharing configuration](../../packages/plugin-api/src/uiSharing.ts) does. A nested remote can import the same instance from `t3_api/ui`. Do not add an `exposes` entry to the host for this: Module Federation gives an exposed module its own runtime, so a plugin would get a second copy with its own React contexts.

- `openSource` and `openRuntimeRequest` accept a `projectId` from the current `projectNavigation` snapshot. The file or thread opens over the plugin page, which stays mounted, and closing it returns focus. The title names the other project. A later `openSource` or `openRuntimeRequest` replaces one that is still opening, which then resolves as `inactive`. From a panel, a request opens in the side panel, and the release must declare project execution evidence. Other projects are refused with `scope-mismatch`.
- What a hook returned stops working when the plugin, its release, the session, the permission, the project or the page visit ends. Call the hooks in render rather than storing their results.
- A hook throws outside those three surfaces. That includes a file view that another plugin's panel displays.
- An older host lacks the hooks. Check `"usePluginScope" in T3` before rendering a component that calls them, and pass props instead. A host with the hooks also opens other projects' files and requests.

## Scoped feature queries

The optional thread-context example pairs a composer action with a read-only server operation. It can run alongside installed providers and UI plugins. It does not register a provider.

For automatic model checks, [enable the server-only TLA-ts plugin](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/tla-ts). It sends the thread’s agent a bounded result for models in the current checkout, including the actions that caused a violation.

### Contribute sources to thread search

Declare the project read [`ThreadSearchEvidence`](../../packages/plugin-api/src/featureEvidence.ts) in the release operations and register its handler with `implementFeatureOperation`. The host calls this JavaScript operation directly. A browser `search.source` contributes separate palette entries.

For an unquoted search scoped to one project, the host can fill unused slots on a single page with related messages. The operation receives `{ query, limit }`. Return `{ matches: [{ threadId, messageId, digest }] }` in relevance order. Compute the lowercase SHA-256 hex digest of the UTF-8 bytes of `JSON.stringify(message.text)`. Respect the project's recall settings. Search existing records only.

T3 asks up to four providers concurrently with a 250 ms deadline each. It checks the project, message visibility and digest, then returns the original message snippet with `relatedBy` set to the plugin ID. The agent's explicit `source=messages` and `source=threads` searches, linked agent requests and paginated results keep their native behavior. A missing or failed provider adds no results.

### Add evidence to native reads

The [authoring skill](../../.agents/skills/author-t3-plugin/SKILL.md) maps native actions to SDK contracts. Register read operations from [featureEvidence.ts](../../packages/plugin-api/src/featureEvidence.ts) on the Node feature. No new agent tool is needed for these hooks.

- `thread-read-evidence` v1 receives up to three run IDs for the first messages page. Each summary supplies its run, text and message IDs with the same digest as thread search. T3 returns at most one per run, with the citing plugin and original item IDs. Only complete local messages on that page qualify. Exact items, activity, continuations and the original page budget take precedence.
- `linked-work-evidence` v1 receives a linked issue key or a PR identity with head SHA, check counts and up to twenty review paths. The caller must own the active linked thread and have project code and orchestration access. The hook may return up to five file observations with turn item and run references. A thread observation cannot establish which files were merged or tested.
- Both hooks are optional local reads with a 250 ms deadline. A disabled, stale or failed provider leaves the native answer intact. No new forge or model request is needed.
- The selected code provider can implement `code-lineage` v1 for file history. T3 uses the thread and optional repository ID with a 1.5 second deadline. It keeps checkpoint observations separate from recorded edits. Only matched hunks in a verified checkout can contribute current symbol names. In web and desktop, open **Prior work** in a file or **Code index** in thread details for read-only graph statistics.

### Register a skill pack from a feature plugin

Choose a unique prefix for your [format 29 release](../../packages/plugin-api/src/featureRelease.ts). With the prefix `example`, [`defineFeatureSkillPack`](../../packages/plugin-api/src/featureSkillPack.ts) declares a project read named `example-pack` by default.

In `t3-plugins`, point `T3_API_URL` at a release that publishes `feature-skill-pack`, or use a running host that serves it. Node cannot resolve static `t3_api` imports in `rslib.config.ts`. Use [`rslib.shared.ts`](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/rslib.shared.ts) to load the helper and set the versions for each [platform variant](#package-a-provider-for-offline-use).

```ts
import { featureVersions, loadApi } from "../../rslib.shared.ts";

const { defineFeatureSkillPack } = await loadApi("feature-skill-pack");
const pack = defineFeatureSkillPack({ prefix: "example" });
const release = {
  format: 29,
  pluginId: "example/reviews",
  releaseId: "reviews-v1",
  ...featureVersions,
  skillPack: pack.skillPack,
  operations: [pack.operation],
  contributions: [],
  artifacts: { node: { entry: "node/mf-manifest.json", expose: "./feature" } },
} as const;
```

In the bundled Node module exposed as `./feature`, import the helper through the [host remote](#import-another-remote-from-a-plugin). Match the release's prefix and operation ID. Include YAML frontmatter in each skill. Paths in `files` are relative to the pack root.

```ts
import * as Effect from "effect/Effect";
import { defineFeatureSkillPack } from "t3_api/feature-skill-pack";

const pack = defineFeatureSkillPack({ prefix: "example" });
const review = `---
name: review
description: Check a diff for changes that break callers.
---
Review the diff using checklist.md in this directory.`;
export const featurePlugin = {
  pluginId: "example/reviews",
  releaseId: "reviews-v1",
  hostApiVersion: "1",
  target: "node",
  activate: Effect.succeed([
    pack.implement({
      version: "1",
      skills: { review },
      files: [{ path: "skills/review/checklist.md", content: "Which callers need updates?" }],
    }),
  ]),
} as const;
```

If you build against a pinned feature SDK, import `defineFeatureSkillPack` from `@t3tools/plugin-api/feature-skill-pack` once and share the pack definition between the release and the Node remote. Use [`@t3tools/plugin-api/feature-sharing`](../../packages/plugin-api/src/featureSharing.ts) for the release's `featureHostCompatibility` and the remote's `featureNodeShareKeys`.

[Package the feature](#package-a-provider-for-offline-use), [enable it](#install-a-paired-release), and restart T3 Code. Once the environment has a project, T3 writes `skills/review/SKILL.md` beside the checklist and lists `example:review` in the composer. Send `$example:review` to point the selected provider at the skill.

T3 caches the files by plugin ID and release ID. Change `releaseId` in both modules when the files change. Disabling or uninstalling the plugin removes its skills from the composer after restart.

T3 leaves native plugins unchanged by default. To disable a native plugin named `example` when Codex and Claude sessions start, add `replacesNative: ["codex", "claude"]` to each call to `defineFeatureSkillPack`.

### Serve code queries from a plugin

T3 Code asks you to choose a plugin for code queries if none is selected.

Install and enable a feature release on the server that owns the checkout. Declare the thread read operation `code-query` at version `1`. T3 calls the JavaScript handler directly. If the selected release also declares a matching agent tool, T3 exposes only its built-in `t3_project_code_query`. The operation receives the [project code query](../../packages/contracts/src/projectCode.ts) and returns a `ProjectCodeQueryResult` for that operation and checkout. For TraceDecay, use a release with a matching native engine for the server platform.

For TraceDecay, [enable the paired release](#install-a-paired-release) for `tracedecay/workspace`. T3 calls its federated services directly. No standalone TraceDecay MCP server is needed.

Open the installed release in **Settings → Plugins**, turn on **Code search in drafts and threads** and restart. Operators can override the saved choice with `T3CODE_PROJECT_CODE_PLUGIN=tracedecay/workspace` and a restart.

Inside a T3 thread, omit both IDs to query its own checkout. Queries with only a project ID, such as those from drafts, go to the `project` worker's `engine` resource as `{ projectCode: query }` at the registered project root. T3 checks the physical checkout and project before and after the read. Checkpoint file history stays in T3.

A project or task folder can hold several repositories without being one. A query there fails and lists the registered repositories by name and ID. Pass the chosen ID as `repositoryId`. T3 reads that repository through the plugin's `project` worker, for threads too, and checks its ownership before and after. An ID works only for the project or thread it was listed for. T3 never picks a repository itself, and an ID it does not recognize reads nothing. The apps cannot send an ID, so they name the repositories to open as projects.

Run `t3_project_code_query` with a project ID and a symbols query for a known function. Repeat with a saved thread ID and check the returned symbol and checkout. A thread may have its own worktree. Repeat after restart. The same settings apply to WebSocket queries.

The caller needs both `filesystem:read` and `orchestration:read`. With a current peer link that carries both permissions, pass the linked server's `environmentId` to `t3_project_code_query`. The linked server runs the query with its selected plugin against the registered project or worktree. Direct plugin tools keep their own access rules. A provider session can query its own thread or the root of its own active project. An archived project or thread, a missing plugin, a timeout after 18 seconds, or a reply over 64 KB fails the query. T3 rejects a mismatched checkout or operation. T3 does not read or delete the `code-index` folder an earlier version left in its data directory.

If T3 cannot read `feature-artifacts/intelligence.json`, the Plugins page stays available. For invalid contents, **Reset** moves the file to a new `intelligence-backup-*` folder beside it. Restart to use the defaults or make new selections first. For a filesystem error, repair access to the file and refresh the list. Server environment overrides still apply.

To exercise a local TraceDecay distribution before deployment, run the following command in a T3 checkout.

```sh
node apps/server/scripts/check-installed-intelligence.ts --distribution "$COMPANION" --pin "$MANIFEST_SHA256"
```

The check installs the pinned companion in a temporary profile, saves the code choice, and starts fresh processes for each phase. It checks the server RPC handlers against a project and its separate worktree, unreadable settings, turning code search off, disabling the plugin, and rollback. The RPC client runs in process. Keep the actual client and network checks above separate.

### Open a request from a project page

On web and desktop, a `navigation.page` opened for a project can take the user to a pending approval or question in any thread of that project. Call `actions.openRuntimeRequest({ kind: "runtime-request", environmentId, threadId, requestId })` with the request's canonical owning thread. The thread does not have to be loaded or appear in Activity. [Page contract](../../packages/plugin-api/src/ui.ts)

`actions` is present only while the connection has `orchestration:read` and its server is running the page's exact release. Pages without a project and browser-only releases do not receive it, so handle its absence. No project worker or execution evidence is required.

Before and after loading the owner, the host confirms with the server that it belongs to the page's project. A page that also has a thread scope needs that thread in the same project. The host then opens the exact request in the owner's thread or its pop-out. The promise resolves to `completed` once the request has focus, to `refused` with a reason when the host will not open it, or to `failed` if opening it throws. For example, the host refuses when the request is no longer pending, or when the page, release or connection has changed. Opening never answers the request. The user responds with the host's controls, which still require `orchestration:operate`.

### Read canonical execution evidence

Set the feature release manifest to `format: 29` and declare `evidence: { version: "3" }` to read `node`, `subagent`, `runtime-request` and `provider-thread` records from the admitted thread. Keep the kind and filters fixed when following a query cursor. Read record chunks at the returned revision, follow `nextOffset` and restart the read if it goes stale. Earlier evidence versions keep their existing reads. A read that starts a snapshot includes the steps that changed at least 5 seconds ago, with their nodes. Streaming text, and steps of a thread another plugin is reading, can trail by up to 10 seconds. [Evidence API](../../packages/plugin-api/src/featureEvidence.ts)

Use recorded identities and relationships to count actors. An execution node and a subagent record can describe the same actor, and provider background work can include commands and monitors. `activeOnly` uses a predicate for each record kind, including provider threads with pending background tasks. A completed root run can still have active descendants or pending background work. A provider thread belongs to its explicit app thread when present, or to its owner node's thread otherwise.

For the same reads in a project worker, declare `evidence: { version: "2" }` on the worker in the format 29 release. Treat execution changes as coalesced hints to refresh affected owners, including previous owners after a move and owners changed by another thread's stream. Pass the returned project cursor back intact so paging preserves ties between owners at the same sequence. Changes beyond the fixed watermark arrive in the next window. On `resync-required`, such as when a cursor predates complete execution coverage, rebuild from current state before persisting the replacement cursor.

### Read worktrees, plain folders and open pull requests

Server plugins load into T3's own process, and workers run as the user with no file restrictions, so a plugin can open any file the user can. Hiding means T3 never hands a plugin another project's data. It is not a sandbox.

Cross-project filtering for existing reads is opt-in. Without `projectFolder`, repository lists and worker inventories use Git's checkout resolution alone. A release can see another project's repository discovered inside its own folder. A listed ID does not by itself authorize a worker query. Pull request and issue reads require proof of the repository for every release. The separately declared worktree and open pull request lists have their own rules below.

With `projectFolder`, the host uses the same folder decision for project operations, thread checkouts, worker inventories and processes, automatic context, workspace evidence and committed files sent to a model. T3 checks the folder and its Git directory again before delivery. A change of ownership or checkout during a read makes the answer unavailable. Each contribution on a shared surface gets the client for its own plugin.

A project's own thread history stays available, including files, commands and output from work done in another project's repository. Pull requests the user linked to those threads also stay available. A page's `projectNavigation` intentionally lists project names. These records do not grant access to a live checkout.

A project-scoped operation can read Git worktrees linked to the project's repositories, list the files of a project folder that is not in a Git repository, and list the project's open pull requests. Declare each capability you use in a format 29 release:

```ts
evidence: { version: "3", projectWorktrees: true, projectFolder: true, openPullRequests: true },
```

`projectWorktrees` and `projectFolder` also need a declared project worker. The host adds these members to `FeatureServiceInvocation`:

```ts
const { readProjectWorktrees, queryProjectWorktree, readProjectFolder, readOpenPullRequests } =
  yield * FeatureServiceInvocation;
if (readProjectWorktrees && queryProjectWorktree) {
  const { worktrees } = yield * readProjectWorktrees;
  for (const { id } of worktrees) yield * queryProjectWorktree("worker", "engine", input, id);
}
const folder = readProjectFolder ? yield * readProjectFolder : undefined;
const open = readOpenPullRequests ? yield * readOpenPullRequests : undefined;
```

Treat a missing member as unavailable. Worktree and folder reads need the caller's `filesystem:read` scope, and linked callers get none of these. A host that predates a declaration refuses the whole release, so publish a release without it for those hosts. [Service API](../../packages/plugin-api/src/featureServices.ts)

A command declared with `scope: "project"` runs without a thread, from a project page, an agent tool or an outside MCP client. It keeps no domain state: `implementFeatureProjectCommand` saves to project collections and can erase what it saved. It cannot queue jobs or publish notices, because both belong to a thread. An agent tool takes its scope from its operation or command. A thread's agent can use a project tool only in its own project, and linked environments cannot use one. For a change that belongs to no project, use an [environment command](#change-something-for-the-whole-environment). [Command API](../../packages/plugin-api/src/featureDomain.ts)

Declare a tool that changes only the plugin's own data as `effects: "data"`. Agents can then run it in every mode without an approval. Its plan can write the plugin's project collections and use `context-source.erase`; any other intent or a job is refused. T3 keeps each command's result in a receipt that `context-source.erase` does not touch, so return an ID or a status, never the saved text. To answer "no such record", name the records a command needs in `reads` and check `records` in `decide`. Older hosts leave `records` undefined.

`projectThreads: true` provides `FeatureProjectEvidence` to operations and context, for any thread of the same project. It has no thread list, so keep thread IDs with the records that cite them or collect them in a project worker. Context that read a thread is dropped if that thread changes before the prompt is sent.

- A linked worktree and its repository must name each other. A moved worktree may need `git worktree repair`. T3 also recognizes submodules and checkouts placed by Android's `repo` tool. A separate Git directory can be reached through a Git file or a symlink. Git need not record which folder owns that directory. For scoped reads and remote lookups, set `core.worktree` to the checkout path when there is no other link back. Editing, replacing or adding files cannot establish or remove that link.
- Worktrees T3 records under another project are left out without notice: those at or inside its registered root, its task folders or the folders it tracks. The innermost recorded folder decides, and a project's root or task folder counts before a project that only tracks the same folder. A project registered around this one therefore does not claim what sits in this project's folder. A worktree is also left out when only other projects were opened in, or track, a folder somewhere below its root, or when only other projects' threads work in it. Archived threads count and deleted threads do not. One thread of this project working there outweighs other projects' threads, but not their folders. Read the rest through their own project.
- Another project's repository can sit in this project's folder. Its worktrees are listed only where this project's own task folders or threads work in them, unless someone added the repository to this project by hand. Opening a linked worktree of another project's repository grants that checkout and the worktrees used by this project's tasks and threads. The checkout itself appears in the repository list. Adding a repository by hand or keeping a separate clone makes it available. Saving the list of folders preserves automatic discovery. Use `trackFolders` to add one explicitly. Deleted projects claim nothing through roots, tracked folders, tasks or threads.
- The host decides who owns each worktree before it reads one and again before it answers. If that changed, or another folder took its place, the read fails with `unavailable` and can be tried again.
- Deleted and pruned worktrees are left out, as are main checkouts and repositories the project already registers. A locked worktree is listed while its folder exists.
- `partial` on a worktree list means one of the project's folders is missing, has a repository Git cannot read, or has one the folder cannot prove is its own, or that a worktree this project may see could not be read. A timed-out check of a worktree the project uses also sets `partial`. A row with `branchUnknown: true` has no branch information. A null branch without that mark means detached HEAD. The list never reports worktrees withheld for another project. Any entry in a pull request list's `failures` means a repository or row is missing. In both cases, do not treat what is absent as removed. `truncated` means the host stopped at its limit.
- Worktree IDs are opaque. An ID is refused once its checkout is removed, replaced or moved, or its repository leaves the project. List again after an `unavailable` query. Your worker receives the checkout as `repositoryRoot`, as it does for `queryProjectRepository`.
- `queryProjectRoot`, `queryProjectRepository` and `queryProjectWorker` fail with the reason `unproven-checkout` when the check finished and the folder's repository does not name it back. The folder is the project's own root, one of its repositories or the thread's checkout. The reason lasts until someone repairs the folder, so offer to check again. Settings shows the folder and the repair in the project's **Repositories** section once a plugin has been refused. Timeouts, Git failures, folders that belong to another project and all worktree reads stay `unavailable`. With `projectFolder`, `readProjectRepositories` and the worker inventory keep the project's own main folder if Git cannot prove the link. The row has `checkoutUnavailable: true`. Its ID cannot select a checkout, even after repair. Read the list again for a usable ID. Other unproven folders are omitted. The service array carries `incomplete: true` for missing, unproven or unreadable repositories. JSON drops this array property, so copy it before serialization. Keep a default branch for reasons you do not know.
- The host checks a checkout before your worker runs and again before returning the reply. A checkout still replaced at the second check yields nothing. The worker reads by path, so the host cannot detect a folder that is swapped and put back while it runs. Do not treat a reply as an atomic snapshot of one checkout.
- `readProjectFolder` serves only a folder that no Git repository contains. `queryProjectRoot` still reads checkouts and nothing else, so a plugin that expects Git never receives a plain folder. The host lists the folder itself and returns names and sizes, because a worker reads by path and would see what T3 withholds. It fails with `unavailable` for a checkout, a folder with a broken or unreadable `.git`, and a folder replaced or turned into a checkout during the read. It also refuses the user's home folder, the folders around it, and hidden or application data folders inside it, however the path is spelled. It stays on the project folder's volume and leaves out other volumes without notice. The personal-folder restriction applies only to this plain folder listing. Workers and threads can use managed checkouts under `~/.t3/worktrees` and `~/.t3/scratch`.
- A plain folder has no `.gitignore`, so hidden names, `node_modules`, links and names that look like credentials are left out without notice. This is a list of well-known names. It cannot recognize a secret in an ordinary file name.
- Folders registered as another project's are left out of the listing without notice. The host decides who holds each folder it reads and decides again before it answers. Any change fails with `unavailable`. With `projectFolder` declared, `readProjectRepositories` also leaves out repositories found in the project folder that another project holds, whatever the project folder is.
- Another project holds a repository through the innermost recorded folder at or around it. This project keeps one that someone added to it by hand. A worktree of it in one of this project's task folders does not make the repository this project's: `readProjectWorktrees` shows that worktree and nothing else of it. What another project opens below a repository, or its threads working there, does not take the repository away. A worker that reads the repository can still read that subfolder, because it reads by path.
- Pull request reads use the host's credentials and rate limits. Reads with the same proven checkouts and remote repositories can share a request. `observedAt` is when the code host was read for the oldest row.
- Repositories found in the project folder that T3 records as another project's are left out of the pull request list without notice, whether or not `projectFolder` is declared. The host does not ask the code host about them, so they add nothing to `failures` or `truncated`. A repository also stays listed when another folder of this project is a checkout of it. A project opened at a linked checkout or a subfolder tracked in Git's index can read that repository's open pull requests and issues, even if another project is registered at its root. This gives no wider file listing and no access to sibling worktrees. A surrounding checkout with no entries under the project's folder supplies no remote. A separately connected issue tracker can still answer in full, just as for a plain folder.
- The list follows the Git remote each project folder is configured with, so whoever can edit that configuration chooses which repository is listed, within what the host's credentials can read. T3 looks the remote up again on every read. It can reuse the app's cached open list when every repository and folder matches the proof and the page has no errors. An unreadable repository of this project contributes nothing and adds `failed`. A changed proof makes the read unavailable. For a project in a subfolder, the host locates the enclosing checkout and reads the remote from its proven Git directory. Plain folders cannot resolve a Git remote. A change made and undone between the decision and the recheck can go undetected, including during a worker or generation call.
- Every release using `readOpenIssues` must prove the repository of the project's own folder, including its enclosing checkout. If the folder cannot prove its repository, only trackers connected in Settings answer and `partial` is true. With none connected, the read fails with `unavailable`.
- An empty pull request list with `failures` means nothing could be read. `rate-limited`, `unauthenticated` and the other named reasons come from the code host. `failed` means the cause is not known, such as being offline. The read itself fails with `unavailable` when access ended, the project changed, the code host took over 30 seconds or the project has no repository on a code host.
- `headSha` is null when the code host's list does not report a full commit. No link to a thread or worktree is implied. A fork can reuse a branch name, so do not match a worktree on `headBranch` alone.

To check these reads from an emitted plugin, run:

```sh
pnpm --filter @t3tools/plugin-thread-context run build:project-reads
node apps/server/scripts/check-feature-project-reads-runtime.ts
```

### Install a paired release

A stock self-hosted web app or bundled desktop client can load a feature from its local installation. Both halves run as trusted code. For a distribution from someone else, obtain the SHA-256 of `lock.json` independently from a publisher you trust. A digest bundled with the files only checks consistency.

To try your own build, run these commands from the repository root. The packer takes a selection with one enabled feature, its emitted `node/` and `web/` directories under a common root, and a new output directory. It prints the lock digest.

```sh
work=$(mktemp -d)
pnpm --filter @t3tools/plugin-thread-context run build:federation
node scripts/feature-plugin-smoke-selection.ts > "$work/feature.json"
pin=$(node scripts/pack-feature-plugin.ts "$work/feature.json" examples/plugin-thread-context/dist/federation "$work/release")
node apps/server/src/bin.ts plugins feature install "$work/release" --lock-sha256 "$pin" --base-dir "$work/home"
node apps/server/src/bin.ts plugins feature status --base-dir "$work/home"
pnpm run dev --no-seed --home-dir "$work/home"
```

Open a saved thread and choose **Insert thread context**. The project and thread titles appear in the draft. The server reads its installed copy, so you can move the distribution after installation.

To verify a native companion locally, run `t3 plugins feature stage <directory> --manifest-sha256 <digest>`. Supply a trusted digest of `federation-artifacts.json`. T3 selects the execution host’s platform, architecture, libc and Node-API version and verifies the selected inventory and its files. Staging leaves the current feature selection and rollback history unchanged. To add or update the verified companion, run `t3 plugins feature enable <directory> --manifest-sha256 <digest>` with the same digest. Other installed features stay selected. Both commands also take an HTTPS address: a directory, its manifest, or an npm package ending in `.tgz`. T3 unpacks a package of up to 128 MiB (256 MiB unpacked) in memory and installs only files that the digest covers. The host refuses unsupported capabilities before loading any code from the release.

Some paired features run files from a companion without enabling it. After you add the feature, run `t3 plugins feature companion <plugin-id> <directory> --manifest-sha256 <digest>`. T3 keeps the verified copy and your digest in the T3 home, apart from the feature selection and its rollback history. If the feature had failed to start, choose **Try again** in **Settings → Plugins** or restart. Replacing the companion of a running feature needs a restart. Run the command again to repair or replace the companion, or `t3 plugins feature forget-companion <plugin-id>` to stop using it. Enabling the same companion as a feature also satisfies the paired feature. The saved digest is a permission: T3 forgets it when the paired feature leaves or joins the selection, or its files come from another source. Uninstalling the paired feature also deletes a companion copy that nothing else uses. Uninstalling the companion as a feature keeps files that a saved digest still needs.

A paired feature names its companion in `node/t3-companion.json` with the companion's `pluginId` and the `environment` variables that override it. The file cannot carry a digest. Older T3 versions ignore both this file and the saved digest and still load every installed feature, so a downgrade needs no preparation. There, a paired feature runs only with its variables set.

To offer approved companions in **Settings → Plugins**, set `T3CODE_FEATURE_COMPANION_CATALOG` in the execution host's launch environment to a JSON array. Supply an HTTPS artifact directory, manifest or npm package (`.tgz`) URL and its trusted manifest digest for each release. A package belongs to one platform, so give each host its own. Until a package is installed, the first plugin list after a start downloads it to read its name. Connected clients can enable the releases listed by their selected host, and disable or uninstall the ones it has installed. The plugin list shows them as a read-only registry.

```json
[
  {
    "title": "Example companion v1",
    "source": "https://releases.example.org/companions/v1/",
    "manifestSha256": "0000000000000000000000000000000000000000000000000000000000000000"
  }
]
```

For an existing installation, run the CLI against the same T3 home as the app. Provider plugins have separate history.

- `t3 plugins feature add <directory> --lock-sha256 <digest>` installs or updates one feature by plugin ID, re-enables it if it was disabled, and keeps the others. To run [PR Lens](https://scriptedalchemy.github.io/t3-plugins/) alongside a paired feature, use `add`.
- `t3 plugins feature install <directory> --lock-sha256 <digest>` replaces the entire feature selection.
- `t3 plugins feature status` shows the saved selection and whether a previous one exists.
- `t3 plugins feature disable [plugin-id]` turns off one feature, or every feature when you omit the ID.
- `t3 plugins feature uninstall <plugin-id>` removes one feature from the current and previous selections and deletes its files. Rollback cannot restore it. Feature data stays. Whenever a plugin leaves the selection, T3 first removes what the user allowed it: model use and Codex tools allowed for a project. A reinstall starts without them. Updating from the same registry and publisher, or disabling, keeps them. Files from another source count as a new plugin. Removing the last feature also clears the rollback selection.
- `t3 plugins feature rollback` restores the entire previous selection. It preserves feature data and respects its minimum reader version. It uses the copy T3 saved at installation, so it works after the publisher removes that release. Uninstalling deletes the copy.

[t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins) keeps only the three newest published builds of each companion. A rebuild for a new plugin API or Effect version counts as a build. A release therefore goes offline three builds after it. A host that already has it can still roll back to it, but no other host can install it. The host pins no published plugin build, so a plugin release needs no change here.

Restart the server and reload the browser after changes. On desktop, fully quit and reopen the app. The hosted web client does not load locally installed UI code. The mobile apps run it in an isolated page from the server, for the [surfaces they host](../../packages/plugin-api/src/surfaceParity.ts).

### Package a companion with the standalone CLI

A standalone `t3` archive can carry companions, so an offline host needs no artifact server. Pass each companion directory and its trusted manifest digest to the archive builder. Repeat both flags for more companions.

```sh
node scripts/build-cli-archive.ts --platform mac --arch arm64 --version "$VERSION" \
  --feature-companion ./companion --feature-companion-sha256 "$TRUSTED_MANIFEST_SHA256"
```

The builder selects the variant for the archive's platform and architecture. Linux archives use glibc, and Node-API comes from the Node that builds the executable. The standalone executable and Electron run plugin scripts and workers with their bundled Node, so native addons must support its Node-API version. It verifies the variant's inventory and files and copies only that variant to `feature-companions/<digest>/` beside the executable. The build fails if no variant matches, the digest differs, or a file has changed. Without these flags, the archive is unchanged.

Packaged companions stay inactive until an operator enables one with the publisher's digest. `t3 plugins feature bundled` lists those that verify on this host. The digests it prints come from the archive, so compare each with the publisher before you trust it.

```sh
t3 plugins feature enable --bundled --manifest-sha256 "$TRUSTED_MANIFEST_SHA256"
```

`--bundled` resolves the companion from the real path of the running executable, not from the working directory. `stage` accepts it too. Enabling copies the verified files into the T3 home. Restarts and upgrades then use that copy, even after the archive is removed. An explicit `T3CODE_FEATURE_PLUGINS` and `t3 plugins feature disable` still take precedence.

Inventory the license texts and notices that the companion's code and native libraries require beside the files they cover, for example in the worker's resource directory, so they travel with the verified copy. For macOS distribution, sign native libraries before inventorying them. The archive builder does not re-sign companion files, because that would change the pinned bytes.

### Run the explicit feature pilot

Use the environment-based pilot to develop against a running artifact server. An explicit server selection overrides the installed one. An explicit web selection takes effect at build time. Unset `T3CODE_FEATURE_PLUGINS` for both processes to return to the installed selection.

Build the feature containers and stage the browser files from the repository root.

```sh
pnpm --filter @t3tools/plugin-thread-context run build:federation
node scripts/stage-feature-federation.ts
```

Serve the Node artifact in a separate terminal.

```sh
pnpm --filter @t3tools/plugin-thread-context run serve:federation
```

Select the paired release before launching the web app and server with a fresh home directory.

```sh
export T3CODE_FEATURE_PLUGINS="$(node scripts/feature-plugin-smoke-selection.ts)"
pnpm run dev --home-dir /tmp/t3-feature-plugin-pilot
```

The action uses labels saved on the connected environment. It needs no model or provider credentials.

Each call requires `orchestration:read` on the connected environment. The server checks that the environment matches, the project and thread still exist, and the thread belongs to that project. The client checks the release, operation version and activation generation advertised by that session. Editing the draft, navigating away, losing permission or replacing the session cancels outstanding work.

To check the unavailable state, change the server selection's Node entry to `http://127.0.0.1:3103/missing.json` and restart only the server. To check a release mismatch, select `thread-context-v2` with expose `./feature-v2` on the server while the browser still uses `thread-context-state-v2`. In both cases the action stays disabled and the draft remains intact.

Both artifacts run as trusted code. Acquire resources inside activation or invocation scopes so the host can finalize them on failure, deadline or shutdown.

The Nightly workflow uses the packaged CLI to install a pinned TLA-ts release and verify a counterexample from its worker. This step reports a warning if the published plugin is unavailable or incompatible.

The pull request check packages and installs both local thread-context releases alongside a provider fixture. It reopens a temporary database after each upgrade and rollback and checks that retrying a failed import preserves unknown fields. The browser checks use the staged feature and both staged composer examples.

```sh
pnpm -r --workspace-concurrency 1 --filter @t3tools/provider-fixture --filter @t3tools/plugin-thread-context run build:federation
node scripts/stage-composer-federation.ts
node apps/server/scripts/check-feature-federation.ts
cd apps/web
pnpm exec rs test run -c test/feature-ui.rstack.config.ts test/feature-ui.browser.test.tsx
pnpm exec rs test run -c test/feature-ui.rstack.config.ts test/feature-layout.browser.test.tsx
```

The packaged Linux checks use `--feature-plugins` for a matching release, `--feature-server-unavailable` for a missing artifact and `--feature-release-mismatch` for a different release. The checks capture the loaded browser assets, composer screenshots and server spans.

### Policy composition and process loss

This check loads two built plugins into one host: one routes messages and one continues finished runs. It needs no provider account.

```sh
(cd examples/plugin-thread-context && pnpm exec rslib build --config rslib.policy-composition-node.config.ts)
node apps/server/scripts/check-policy-composition.ts
```

It covers approvals, a missing plugin and its return, in both plugin orders. It also kills four hosts with `SIGKILL` and reopens their database. Three kills follow a SQLite commit and come before the worker or caller gets a result. The fourth lands while a worker holds leases on decisions it has not committed. The next host must wait for those leases to expire, reclaim each once and refuse the dead worker's claims.

A killed process is not a power loss. Provider workers stay off and the check ends runs itself, so it proves nothing about live delivery. The check sets the host clock to reach a lease's expiry, so it does not measure real waiting.

### Wait for every project's worker

A worker sees only its own project. When one has to hear from the others first, for example before it takes something they share, wait for `projectsStarted` in its `run`:

```ts
const { projectsStarted } = yield * FeatureProjectWorker;
if (projectsStarted) yield * projectsStarted;
```

It succeeds once this plugin's workers have begun for every project T3 had at start-up. Archived projects count for a worker that declares `includeArchived`. Projects T3 will not start are not waited for, and projects added later do not reopen the wait. "Begun" means the worker's `run` is under way, not that it has finished reading its data. A worker that began and then failed counts as begun. Let each worker report its own readiness after that.

A temporarily missing project folder can start with an empty repository list so the worker can still process thread history. Inventory and checkout timeouts use the worker's configured retries and backoff. A worker that exhausts those attempts counts as having given up. `projectsStarted` fails with `unavailable` when a worker could not begin after all its attempts, or when start-up failed or ended. Then not everyone is there, and T3 does not say who is missing. An older host has no such member, so keep a fallback.

### Project worker evidence

Workers that declare canonical project evidence can read inactive threads without a client opening them. T3 owns the transcripts, thread relationships and linked pull requests. Keep source references in derived indexes and hydrate through scoped host reads. A move or deletion invalidates evidence selected through the old project. Use the query page’s whole-thread revision when reading all chunks of a record.

With `projectFolder`, a worker's `worktrees()` page keeps the thread ID and archive state even when its checkout is missing or refused. The row has `checkoutUnavailable: true`, null path and branch, and no repositories. Keep the thread's activity when rebuilding from that row. A thread can use a plain folder or an ordinary checkout inside the project root. A plain folder, including a **No project** thread's scratch folder, keeps its path and has an empty repository list. A linked worktree can be outside the project root. A thread path alone grants no access if another project holds the folder or its common Git directory, including a separate Git directory. T3 checks the distinct folders used by the page together and checks them again before delivery. The worker's project title and archive state follow project changes.

T3 reads each distinct checkout on a page from disk, which starts Git processes. When a worker only needs to know which threads the project has, pass `checkouts: false`:

```ts
const { worktrees } = yield * FeatureProjectWorker;
const page = yield * worktrees({ limit: 64, checkouts: false });
```

Its items hold `threadId` and `archived` and nothing about checkouts, so a missing or withheld checkout is not reported there. Order, paging and the checks that the project is still current are the same. A host without this option ignores it and returns the full page, so the same call still gives the right threads but costs what it did before.

Capture the project cursor before enumerating current worktrees. When a page reports `resync-required`, rebuild derived sources before saving the replacement cursor. Drain pages through the fixed watermark, including empty intermediate pages. Once caught up, use the interruptible wake hint and resume from the last cursor. Catch-up scans bounded windows of the shared application log per worker, and coalesced wake hints may concern unrelated activity. Measure that scanning cost when choosing concurrency across many projects.

Linked PR detail, activity and checks are separate observations from the host’s provider service. Each can be unavailable, stale or truncated. A changed link, workspace or worker lifetime invalidates in-flight results. Attribute code to explicit Git revisions, since the provider may omit the exact base SHA or return checks from a different head.

The Node check above loads the emitted Thread Context container, binds the scoped host service over temporary SQLite, reads a canonical message across chunks, and resumes from the original cursor after a committed edit. The federation workflow also runs the host evidence, linked-PR race, worker lifecycle and project-change suites. Those tests use controlled provider responses.

### Suggest a default thread type

A `T3CODE_FEATURE_PLUGINS` selection with `format: 2` can declare a `defaultThreadPolicySelection`: the `kind`, `configVersion` and `config` of a thread kind that one of its enabled releases declares. The server refuses to start with a default that no enabled release matches, or with a default in a `format: 1` selection. Installed features (`t3 plugins feature`) cannot declare one.

Declaring a default changes nothing by itself. Someone must choose **Distribution default** under **Settings → Threads → Default thread type**, for the environment or one project. That needs both `settings:write` and `orchestration:operate`. New threads then save the resolved kind, so changing the distribution later does not affect existing threads. While the declared kind cannot run, new threads that use the default are refused rather than started as ordinary chats, and the setting says so.

### Thread policy recovery

Run the format 29 Node example from the repository root. It serves the emitted artifact on loopback and uses a temporary SQLite database. It needs no provider credentials.

The example builds into `examples/plugin-thread-context/dist/thread-policy/node`. The [paired release](#install-a-paired-release) requires exactly `node` and `web` under `dist/federation`. If you built the policy example there with an older checkout, start with a clean build directory before rebuilding the paired release.

```sh
pnpm --filter @t3tools/plugin-thread-context run build:thread-policy
node apps/server/scripts/check-thread-policy-runtime.ts
```

The check binds the review kind, changes its configuration and forks a thread with independent history. It checks page limits and verifies that shell and projection reads omit configuration. On the first reopen, the loader simulates an unavailable plugin. History stays readable, the accepted command replays and a new send fails. On the next reopen, a new activation accepts a revision-checked change. A second database and a saved settings file check a declared default across reopens, including a plugin that fails to start and is retried. Look for `Thread policy passed` on success.

### Check thread routing and delegated work

Run the format 29 Node fixture from the repository root. It serves its own artifact on loopback and uses a temporary SQLite database. The check closes both resources on exit.

```sh
pnpm --filter @t3tools/plugin-thread-context run build:thread-routing
node apps/server/scripts/check-thread-routing-runtime.ts
```

The review policy uses `after-message-plan` to add a `related-work.create` intent. Its domain declares no public commands. The host commits both start requests with the domain event and receipts. The child uses built-in chat. This part leaves provider and continuation workers off.

Expect an unavailable-plugin warning when the check reopens the database without the remote. The accepted command still replays and Stop remains available. The host skips routing for a stale follow-up. The next release records a new review.

A second database checks replacement, where one owned child runs the message instead of its own thread. The child waits while the plugin is missing, and Stop still cancels it. When the plugin returns, a scripted provider sees exactly one start, and another reopen adds none. The check moves its own clock past the 30-second wait. Look for `Thread routing passed` at the end.

### Check a thread continuation after restart

Run the Node fixture from the repository root. It serves only
`examples/plugin-thread-context/dist/thread-continuation/node/` on a temporary
loopback port. The check uses a temporary SQLite database and leaves provider
workers off.

```sh
pnpm --filter @t3tools/plugin-thread-context run build:thread-continuation
node apps/server/scripts/check-thread-continuation-runtime.ts
```

The [paired release](#install-a-paired-release) packer expects only `node/` and
`web/` in `dist/federation/`. If an older build left `thread-continuation-node/`
there, move the example's generated `dist/` aside and rerun `build:federation`
and `build:thread-continuation` for `@t3tools/plugin-thread-context`.

The check records two terminal runs, then reopens the database without the
plugin. Expect an unavailable-plugin warning. The worker parks both observations
without spending an attempt. Stop cancels one thread. When the plugin returns,
the other thread gets one planned follow-up. Its completion updates the domain
without routing the message again. The check closes the listener and removes
the database on exit.

If a follow-up is missing, check the observation status and the selected thread
kind. A lower continuation limit stays with the chain even after a later release
raises it. A new user run starts a new chain.

### Recover a thread policy change

The format 29 controls fixture calls `useFeatureClient().threadPolicy` from the composer. Run this opt-in check from the repository root with Chromium installed.

```sh
pnpm --filter @t3tools/plugin-thread-context run build:thread-policy-web
node scripts/stage-feature-federation.ts --thread-policy
(cd apps/web && pnpm exec rs test run -c test/feature-ui.rstack.config.ts --pool.maxWorkers=1 test/feature-thread-policy.browser.test.tsx)
(cd apps/server && pnpm exec rs test run --pool.maxWorkers=1 src/orchestration-v2/ThreadPolicyCommand.test.ts)
```

The browser test selects the emitted toolbar only for its own AppRoot and supplies controlled RPC replies. **Read policy** needs `orchestration:read`. Changing the selection or checking its receipt needs `orchestration:operate`. After a lost reply, **Check receipt** looks up the original request, even after navigating away and back. A missing receipt leaves the change unconfirmed. Only **Retry change** resends that same request. The server test checks rollback and exact replay in a temporary SQLite database after a later change, event compaction, and reopening without the policy plugin.

### Publish a notice and recover a command

The transaction example pairs a format 29 Node release with a composer action. It runs alongside Thread Context. The command requires `orchestration:operate` on the connected environment.

Run these checks from the repository root with the workspace dependencies installed.

```sh
pnpm -r --workspace-concurrency 1 --filter @t3tools/plugin-thread-context run build:federation
node scripts/stage-feature-federation.ts
node scripts/stage-composer-federation.ts
node apps/server/scripts/check-feature-transaction-runtime.ts
(cd apps/web && pnpm exec rs test run -c test/feature-ui.rstack.config.ts test/feature-transaction.browser.test.tsx)
```

The Node check loads both releases into the host with temporary SQLite storage. It verifies command replay, rejects a changed payload and a different session, then simulates a lost worker claim. It reopens the database without the plugin and restores the release to finish the task. A sibling thread then reads the project record that the first task saved. The check also calls the example's `remember` command tool over MCP, covering read-only access, stale revisions and replay after reopening. The browser test loads the emitted default and compact composer controls. It checks that Attach still works with a focused draft and an image, then simulates a lost reply, denied access and a command conflict before a successful retry.

To try the action, follow the paired release steps above. Select both plugins before you start the web app and server.

```sh
export T3CODE_FEATURE_PLUGINS="$(node scripts/feature-plugin-smoke-selection.ts --transaction)"
```

In an existing thread, type a draft, attach an image, and choose **Post notice**. Look for **Transaction 1 committed** and **Transaction 1 completed**. The draft and attachment stay in place. If the result is uncertain, choose **Retry notice**. The client reuses the command ID with a fresh request ID. It keeps that ID across thread navigation until confirmation. Reloading the page clears the in-memory ID. To turn off the example, omit `--transaction` and restart both processes with the new selection.

The packaged Linux job builds with both `--transaction` and `--scoring`. Its transaction launch adds `--feature-transaction-smoke` to `--federated-grok --composer-plugins --feature-plugins`. In the `available` artifact directory, inspect `transaction-before.png`, `transaction-after.png`, `feature-transaction.json`, and `feature-transaction-trace.json`. Expect two attributed notices, two journal events, two receipts, revision 2, and one successful task on attempt 1. The missing and mismatched server checks run without the transaction flag.

#### Keep records for a project

A format 23 or later release can declare `projectStorage` collections. The host stores their records per plugin and project, so every thread in the project reads the same ones. Disabling a plugin keeps its records. Deleting a project blocks access immediately and schedules removal of its collections, records and commit history, even for disabled or uninstalled plugins.

Every write names the collection revision it read, and a stale revision is refused. A command returns its writes in `projectWrites`. They commit with its state and receipt, or not at all. A task can also write through `FeatureProjectStorageWriter` while it holds its lease. That write commits before the task finishes, so a retry must reuse the same mutation ID and changes. The example's `settled` collection uses a task and `notes` uses a command.

#### Offer a command as an agent tool

A format 24 or later release can list a domain command in `tools` with `access: "command"`. T3 serves it over MCP.

- **Retry ID:** The caller supplies a `commandId`. The same caller gets the saved result by repeating that ID with the same input. Changed input is refused, and a new ID requests a new change. `expectedRevision` optionally refuses the call if the plugin's state for that thread has moved on.
- **Effects:** A `data` command may change only the plugin's own state and project records. T3 refuses its plan if it posts notices, queues tasks or asks for any other host action. Declare `host` for those.
- **Access:** Read-only MCP clients and linked environments cannot run command tools. A `data` command needs write access to the thread it targets. A `host` command needs full access.

### Run the index progress example

Build both releases and load the emitted artifacts together in a temporary installation.

```sh
pnpm --filter @t3tools/plugin-thread-context run build:federation
pnpm --filter @t3tools/plugin-thread-context run build:index
node apps/server/scripts/check-feature-index-runtime.ts
node scripts/stage-feature-federation.ts --index
(cd apps/web && pnpm exec rs test run -c test/feature-ui.rstack.config.ts test/feature-index.browser.test.tsx)
```

The build prints a SHA-256 pin for `examples/plugin-thread-context/dist/index-companion`. Use the [companion installer](#install-a-paired-release) with `plugins feature enable <directory> --manifest-sha256 <pin>` in a disposable home. Restart the host and select **Index fixture** in a thread. The example counts seven symbols in three fixed snippets. It never scans the project. Disable it with `plugins feature disable t3/index-progress` and restart.

Leaving the thread closes the observer. **Cancel index** commits cancellation. A host Stop interrupts work and preserves the last committed count. Confirm an uncertain command with the same receipt ID before starting again.

Helpers are trusted plugin code. A format 29 companion declares Node scripts in its release inventory. The host runs a private copy with bounded JSON input, output and a deadline. A feature selection supplied through the environment has no verified resource directory. The Linux smoke build copies the companion outside ASAR with `T3CODE_DESKTOP_INDEX_FIXTURE=true`. The packaged CLI still requires the original manifest pin.

### Score completed results

The same example builds a second paired release, `t3/result-scoring-fixture`. When a run completes and its checkpoint commits, a generation task sends the committed final answer to one configured model API with no tools, thread history or workspace files. The task stores the score in the plugin's domain. **Read result score** in the composer and the plugin's read-only MCP tool return the same stored result. The release's `clear` command empties the score and cancels a pending task, so a reply that arrives after Clear never lands.

One attempt of a task may run for up to 30 seconds. A task that declares `resourceClass: "generation"` and `lane: "maintenance"` may declare up to 10 minutes, and one of its requests may wait as long as the task does; a configured HTTP text generator still answers within two minutes. A `turn` task stays at 30 seconds because its thread's next turn, Stop and approvals wait for it. Two generation tasks of 30 seconds or less and two longer ones run at once across all plugins, so a third of either kind waits for one of its kind to end. A host from before the longer limit refuses a release that declares more than 30 seconds, so keep an older release at 30 seconds or less.

The release names the text generator `scoring-fixture-http`. Add an OpenAI-compatible text generator with that ID in **Settings → Providers** before you enable the release, or every task fails as unavailable. Then turn on `t3/result-scoring-fixture` under **Settings → Plugins → Plugin model use**. While it is off, paused or at its daily limit, each task ends without a model request and is not retried later. The task never falls back to a provider session.

To run both features in the explicit pilot, generate the selection with `node scripts/feature-plugin-smoke-selection.ts --scoring`. Omit `--scoring` to return to Thread Context alone. Each plugin needs its own compiled containers. On port 3103, Thread Context uses `/mf-manifest.json` and scoring uses `/scoring/mf-manifest.json`. The browser loads scoring from `/federation/result-scoring-fixture/mf-manifest.json`.

The Node check loads both releases in one host and recovers a ready checkpoint from a temporary copy of the desktop fixture. It checks the loopback request, receipts, event, notice and both plugin reads. It also covers duplicate capture, edits after capture, missing code, matching UI and MCP reads, disable, a refused model call and Clear during generation. The browser check loads both actions in a narrow composer.

The packaged Linux pilot builds with `node scripts/feature-plugin-smoke-selection.ts --transaction --scoring` and checks scoring in its own launch with `--feature-scoring-smoke`. The transaction check runs in a separate launch because each one expects a single settled task. The smoke runner seeds a pending checkpoint task in a disposable copy of the launch database and configures a loopback text generator with a fixture key. The packaged worker must send one request with the committed answer, save 87/100 with trigger and completion receipts, and publish a scoring notice. The composer must read the saved score while keeping the draft, attachment and submit control. Look for `scoring/feature-scoring.json` and the before and after screenshots in the `federated-provider-packaged-linux` artifact.

```sh
pnpm --filter @t3tools/plugin-thread-context run build:federation
node scripts/stage-feature-federation.ts
node apps/server/scripts/check-feature-scoring-runtime.ts
cd apps/web
pnpm exec rs test run -c test/feature-ui.rstack.config.ts test/feature-scoring.browser.test.tsx
```

### Feature state and recovery

Use release format 2 for a stateful feature and format 1 for a stateless feature. The selection itself stays at format 1. Each enabled stateful feature reserves a namespace for its plugin ID on the connected environment. The host stores one JSON document of up to 256 KiB per namespace. The thread-context example saves its project label in version 1 and adds a thread label in version 2.

The host commits the document and its migration records in one SQLite transaction before activation. A failed or interrupted migration rolls back both. If activation then fails, the upgraded document remains. For rollback, choose a release whose schema version meets the stored minimum reader version. The host checks this before loading the artifact. A compatible reader can use its known fields without removing newer ones. Changing the minimum reader version requires a new migration.

Disabling a feature, removing it or losing its artifact preserves the document and namespace. An import requires an explicit mapping to a versioned snapshot. Stop the feature before using the host's cleanup service because each activation holds an immutable snapshot. Cleanup clears the document and migration records but retains ownership and the import receipt to prevent takeover or accidental reimport.

### Verify provider context delivery

Run these commands at the repository root. They build separate format 29 Node containers for an optional project note and a required project policy.

```sh
pnpm --filter @t3tools/plugin-thread-context run build:context
node apps/server/scripts/check-feature-context-runtime.ts
```

The fixtures build under `examples/plugin-thread-context/dist/context/`. The [paired release](#install-a-paired-release) packer accepts only `node/` and `web/` under `dist/federation/`. If an older build left context fixtures there, move the example’s generated `dist/` aside and rebuild both targets from clean output.

Look for `Verified both Node containers`. The missing policy warning is expected. The check loads both manifests on loopback and uses a temporary SQLite database. It removes each source during preparation and checks the text that reaches a simulated provider. Only the required policy can block delivery. The check also steers a turn and reopens the database with both plugins disabled. Accepted and uncertain messages must stay blocked even if the native target changes.

The check removes its temporary data on exit. It leaves your plugin selection unchanged. To check how an agent discovers a plugin tool, run the [offline feature cases](../../evals/mcp-tool-use/README.md#federated-feature-tools).

## Preview browser extensions

A format 29 feature release can declare `browser.toolbar`, `browser.menu` and `browser.panel` contributions. They appear in the preview's address row, its extensions menu and a panel region above the page, on web and desktop for both native and streamed tabs. Each one receives a controller scoped to the current tab lifetime. It exposes the observed state plus navigation and reload. The host rechecks the tab, connection, operate permission and control lease when an action runs, and shows every result itself. Both mobile apps run these contributions in an isolated page from the server.

Build the [browser toolbar fixture](../../examples/plugin-browser-action) and run it in Chromium:

```sh
pnpm --filter @t3tools/plugin-browser-action run build:federation
cd apps/web
pnpm exec rs test run -c test/browser-toolbar.rstack.config.ts
```

The test host serves the emitted manifest and chunks from the fixture's `dist/federation/web` and mounts **Open test page** and **Reload test page** in the preview toolbar. The test replaces the browser transports and withdraws the fixture before the test ends.

A release can also declare `browser.navigation.deny` with canonical HTTP(S) origins (64 per rule, 1,024 per distribution). The web or desktop renderer checks its selected releases before forwarding address-bar entries, resolved discovered-server addresses or extension navigation. It matches the destination’s scheme, host and port. The rules remain effective if the selected remote fails to load. Disable the release to remove its rules. The Chromium fixture exercises a rule for `https://blocked.example` alongside the toolbar, menu and panel.

Each browser engine enforces the independently selected rules of its owning process. Configure `T3CODE_FEATURE_PLUGINS` or install the feature on the environment that runs the browser. The renderer check supplements the engine’s navigation rules, authorization and control checks.

| Execution site                | Enforced behavior                                                                                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop Electron guest        | Refuses direct navigation, page and frame navigation, server redirects and popup destinations. Permission requests from a denied origin fail. Denied downloads cancel. |
| Server-owned headless browser | Checks document navigations at each redirect. Closes popups at denied origins and cancels and deletes denied downloads.                                                |

When rules are active, the server bypasses service workers for the tab and denies clipboard, location, notification, camera and microphone permissions to listed origins. The rules apply to document navigation. They do not filter every request a page makes.

If the desktop or server cannot read its feature selection, it blocks preview navigation. Run `t3 plugins feature status` on the host that runs the browser and correct the selection before restarting it. A host with no selection has no plugin restrictions.

Agents can ask for one approved fill in the server-owned browser. `preview_prepare_credential`
captures the field, `request_secret` shows the user the website and field the browser host observed,
and `preview_fill_credential` writes the value once without submitting. The page gets one `input`
event and may react to it. Tabs drawn by the desktop app
refuse the capture. Browser snapshots are not redacted, so an agent can read a filled text or email
field back, and can read any field through a script. Submitting stays an ordinary browser action with
no separate approval.

Check it against a synthetic page in Chromium:

```sh
node apps/server/scripts/check-browser-credential.ts
```

See the [browser and secret provider boundary](../internals/01_architecture.md#browser-and-secret-provider-extensions).

## Secret provider plugins

The server loads Node secret-provider artifacts before Settings, from the vaults installed with
`t3 plugins vault` or from a format-1 selection in `T3CODE_SECRET_PROVIDER_PLUGINS`. The selected
release supplies the public field and reference metadata, and its Node artifact supplies
the driver. Settings and clients use the existing transport, the resolver calls the loaded driver
directly, and provider IDs and references keep their format. Selection changes take effect on
restart. An unavailable or disabled release keeps its saved instances, private configuration and
references.

A set variable wins over the installed vaults, even when it is empty. Its selection has no artifact
digest, so whoever controls the manifest URL controls code on the server. Installed vaults are pinned:
the server verifies the saved copy at every start and loads it over loopback. The plugin registry,
Settings and packaged desktop defaults carry provider and feature plugins only. Setup is in
[Install another vault](../user/secrets.md#install-another-vault).

An artifact that fails to load only makes its vault unavailable. A malformed variable or an ownership
conflict in it stops the server from starting. The same trouble with installed vaults leaves the server
running without them. Ownership outlives the selection: once a release has claimed a
provider kind, another plugin ID cannot use that kind in the same T3 home, even after the variable is
removed. Try a new plugin in a disposable home first.

To package a vault, put its release in `vault.json` beside `node/`. There is no `web/`. Install the
result with the digest that `pack` prints:

```sh
pnpm --filter @t3tools/secret-provider-fixture run build:federation
t3 plugins pack examples/secret-provider-fixture/dist/federation ./vault
t3 plugins vault install ./vault --lock-sha256 "$TRUSTED_LOCK_SHA256" --base-dir <disposable-home>
```

An installed vault cannot use the `t3/builtin` owner. Replacing the bundled 1Password driver still
needs the variable. T3 versions without `t3 plugins vault` ignore the installed vaults.

Build and exercise the independent vault fixture with:

```sh
pnpm --filter @t3tools/secret-provider-fixture run build:federation
node apps/server/scripts/check-federated-secret-provider.ts
```

The checker uses synthetic credentials, isolated settings and the real provider instance registry
through selected, disabled, missing, incompatible and restored artifacts.

### 1Password Node artifact

Build with `pnpm --filter @t3tools/secret-provider-onepassword run build:federation` and serve the
contents of `packages/secret-provider-onepassword/dist/federation/node` from a trusted artifact
host. Use the manifest URL to generate the release selection before starting the server.

```sh
export T3CODE_SECRET_PROVIDER_PLUGINS="$(node --input-type=module - 'https://artifacts.example.com/mf-manifest.json' <<'JS'
import { onePasswordRelease } from './packages/secret-provider-onepassword/src/release.ts';
console.log(JSON.stringify({
  format: 1,
  plugins: [{ enabled: true, release: onePasswordRelease(process.argv[2]) }],
}));
JS
)"
```

The `t3/builtin` owner can select a replacement for `one_password` using the same local ID.
Selections from third-party owners cannot claim that slot. Add the release to the existing `plugins`
array if the server already selects other secret plugins. The artifact runs code on the server.

The existing [1Password setup](../user/secrets.md#connect-1password) applies. The slot keeps its
Settings form, saved provider IDs, and references. If the selection omits `one_password`, the
bundled driver runs. If the selected release is disabled or its artifact is missing or incompatible,
the slot is unavailable and retains its saved settings. Remove the release and restart to use the
bundled driver again.

The federation workflow runs `node apps/server/scripts/check-federated-onepassword.ts` against the
emitted artifact using a temporary `op` executable at an absolute path. Build the secret provider fixture too to exercise
release mismatch.

To check a real vault, make a test item with a field that holds exactly
`t3-federated-vault-canary-v1`. On a computer where `op` is signed in, build the plugin and read that
one field:

```sh
pnpm --filter @t3tools/secret-provider-onepassword run build:federation
node apps/server/scripts/check-live-vault.ts --account my.1password.com --reference 'op://Private/T3 canary/credential'
```

The command prints `PASS` or a reason, never the value. It reads nothing else and uses temporary T3
data. To check the unlock prompt too, lock the 1Password app first and note whether it asks you to
approve. A pass alone does not show that a prompt appeared.

The fixture and 1Password checks cover read-only vault drivers. The approved-delivery broker
currently supports MCP servers, scheduled tasks, private files, and one captured browser field. Keep writable credentials in
the current store. External vault writes and rotation would require an explicit provider
capability and separate verification.
LastPass and Chrome extension compatibility are outside the pilot. Verify compatibility against
the exact packaged browser and extension before claiming support.

## Export the feature build inputs

A plugin author can build a feature release without a T3 Code checkout. Give them the feature SDK, which holds the public contracts, the plugin API and the exact installed versions of the build tools. It has no running host, native addon or credentials, and it does not cover provider or secret-provider development.

After a full `pnpm install`, run these at the repository root on the same platform the author builds on. `$OUTPUT` must be outside the checkout, and `sdk-archive` must not exist yet.

```sh
node scripts/pack-feature-sdk.ts "$OUTPUT/sdk-archive" --revision "$(git rev-parse HEAD)"
node scripts/check-feature-sdk-archive.ts "$OUTPUT"/sdk-archive/*.tgz
```

The first command writes a tarball and `SHA256SUMS`. The second extracts the tarball, type-checks every module that `plugin-api`, `contracts` and `shared` export with only the SDK installed, builds a remote from two different locations and fails if the results differ or an import reaches outside the SDK. CI does not run either command, so run both before you share an archive.

The author checks the hash and extracts the tarball with `tar -xzf`. `npm install` drops the links it needs. For a plain directory instead of a tarball, use `node scripts/export-feature-sdk.ts "$OUTPUT/feature-sdk"`. Make a new export when the host API, runtime versions, patches or target platform change.

Linux SDK package and archive names include the build machine's libc, for example `@t3tools/feature-sdk-linux-x64-glibc` or `@t3tools/feature-sdk-linux-x64-musl`. The companion execution target is independent of this choice. Darwin and Windows SDKs omit libc.

Before importing native tools, read `feature-sdk.json` and call `featureSdkTargetProblem(descriptor, currentFeatureSdkTarget(process))` from the extracted SDK's `feature-sdk-target.mjs`. Stop if it returns a diagnostic. A matching build machine returns `undefined`. Reject older Linux descriptors without libc and hosts that cannot identify their libc. The [isolated consumer](../../scripts/fixtures/feature-sdk-consumer/build.mjs) shows the import order.

The host uses the same libc check when it selects a companion build. It refuses to install or load a companion on a Linux host it cannot identify.

## Environment operations and host-drawn screens

An operation declared with `scope: "environment"` runs without a project or a thread, for data that belongs to the whole machine, such as conversations found outside T3. Call it with `{ type: "environment", environmentId }`. The handler gets `FeatureServiceInvocation` with that scope, and can read the environment's own part of the declared `projectStorage` collections. It has no evidence, worker or checkout. Each scope reaches only operations that declare it. The caller needs `orchestration:read`. An agent tool for the operation takes no project or thread. Every local agent can call it, so return only what any of this environment's clients may see. Delegated reads cannot. Linked environments can only when [its tool says so](#read-the-plugins-copy-on-a-linked-machine). An operation only reads. Make changes with a command.

One release has a further read. An environment operation of a release that declares `historySearch` gets `FeatureHistory`, which answers like the client's own history request, with the same opt-in, ownership and digest checks. It works only until the operation ends, and its source labels carry no paths.

### Read the plugin's copy on a linked machine

A thread read that an agent's running turn calls gets `listPeers` and `readPeer` on [`FeatureInvocation`](../../packages/plugin-api/src/featureServer.ts) while this machine has linked environments. To read something that belongs to the other machine and not to a thread there, declare an environment operation and mark its tool `linkedEnvironments: true`. An older T3 refuses a release that does.

```ts
operations: [
  { localId: "survey", version: "1", scope: "thread", access: "read" },
  { localId: "load", version: "1", scope: "environment", access: "read" },
],
tools: [
  { localId: "survey", operationId: "survey", access: "read", title, description },
  { localId: "load", operationId: "load", access: "read", title, description, linkedEnvironments: true },
],
hostResources: "1",
```

The `survey` handler names the machine and the tool. Omit `threadId` for an environment tool. A thread tool still requires a thread on that machine.

```ts
const { listPeers, readPeer, readEnvironment } = yield * FeatureInvocation;
if (!listPeers || !readPeer) return { here: yield * measureHere };
const peers = yield * listPeers(); // { environmentId, label, status, access }
const reading = readPeer({ environmentId: peers[0].environmentId, toolId: "load", input: {} }).pipe(
  Effect.catchTags({
    FeatureDomainReadError: ({ peerFailure }) =>
      Effect.succeed({ unknown: peerFailure ?? "unavailable" }),
  }),
);
```

- Both machines must run the same release. The handler there gets no project data, history, evidence or peer reads, so a read takes one hop. [Who may read](../internals/05_remote.md#peer-links) does not depend on the plugin.
- `peerFailure` is `unreachable`, `expired`, `not-enabled`, `other-version`, `thread-not-found`, `refused` or `timed-out`. Handle its absence too: the cause may be unknown. `reason` stays `unavailable`.
- `listPeers` includes expired links, and waits up to three seconds for machines that do not answer.
- A peer read ends after eight seconds, before the calling operation's own ten. Read several machines at the same time.
- `readEnvironment` gives this machine's ID and current label.

`hostResources: "1"` lets operations of any scope read the machine's load from the source `t3_environment_read` uses:

```ts
const resources = yield * FeatureHostResources;
const load = resources && yield * resources; // cpuCount, availableMemoryBytes, pressure.cpu, ...
```

It is undefined without the declaration. It carries no agents, threads or mount paths.

### Open a screen from Settings and host menus

Declare `screens` on the format 29 feature release. Web, desktop, React Native and Nitro draw the returned [sections and controls](../../packages/contracts/src/pluginScreens.ts) themselves. A Node artifact with `contributions: []` is enough. Connecting to a remote environment does not load its JavaScript on the client.

Spread `...archivePages` into the [archive release](../../examples/plugin-thread-context/src/archiveMetadata.ts) in place of its `operations` and `screens`. Use type-only imports to keep the release metadata readable at build time.

```ts
import type { PluginScreenDeclaration } from "t3_api/feature";

export const archiveRead = { localId: "read-archive", version: "1", scope: "environment" } as const;

export const archivePages = {
  operations: [{ ...archiveRead, access: "read" }],
  screens: [
    {
      localId: "search",
      title: "Search the archive",
      operationId: archiveRead.localId,
      placements: ["sidebar", "thread-actions", "composer-actions"],
    },
    { localId: "note", title: "Archived note", operationId: archiveRead.localId, linkOnly: true },
    { localId: "add", title: "Add a note", operationId: archiveRead.localId },
  ] satisfies readonly PluginScreenDeclaration[],
} as const;
```

In the Node remote, import `defineFeatureScreenOperation` from `t3_api/feature` and `implementFeatureOperation` from `t3_api/feature-server`. Register `implementFeatureOperation(defineFeatureScreenOperation(archiveRead), read)` in `featurePlugin.activate`. The [archive handler](../../examples/plugin-thread-context/src/archiveServer.ts) dispatches on `screenId`.

Open **Settings → Plugins** and select the running plugin. **Search the archive** and **Add a note** appear there. A `link` with the note ID opens **Archived note**. The host rejects placements on `linkOnly` screens.

List each placement once. T3 uses the screen's title as the menu label.

| `placements` entry | Where the user opens the screen |
| ------------------ | ------------------------------- |
| `sidebar`          | Project actions in the sidebar  |
| `thread-actions`   | The thread's More menu          |
| `composer-actions` | The composer's Add menu         |

Opening an entry starts a read with empty `parameters` in the menu's environment. A `project` operation needs a project selected in Settings or supplied by the menu. An `environment` operation gets no project. Neither operation receives the thread or draft. Read the scope from `FeatureServiceInvocation` in `t3_api/feature-services`. Check the screen ID, parameters and record ownership on every request.

Omit `placements` to remove all shortcuts and keep the Settings entry. Check the target [release schema](../../packages/plugin-api/src/featureRelease.ts) before publishing. Older hosts with strict format 29 validation reject unknown fields.

To check removal, [disable or uninstall the plugin](#install-a-paired-release), restart the owning environment and reload the clients. Its screen entries should disappear while the built-in actions remain.

### Return a screen in steps

Fail with `{ message }` to tell the user why a screen cannot open. Keep the response within 64 KiB by paging long text as the [archive handler](../../examples/plugin-thread-context/src/archiveServer.ts) does.

A read that scans for a long time can answer in steps. When the request has `canContinue: true`, return what you have with `continues`, the parameters of the next step. T3 shows the view, reads the same screen again with those parameters and offers **Stop**, then **Resume**. Carry every total in the parameters, so a resumed read counts nothing twice. After 100 steps T3 waits for **Resume**. Without `canContinue`, answer in full and link to the rest, since an older client or server drops `continues`.

Every read, and every step of one, carries `locale`, the language of the app that asked, such as `pt-BR`. T3 draws your text as it is, so answer in that language, or in English when you do not have it or `locale` is missing. Two clients of one server can ask in different languages, so never keep the language between requests. Leave text out of `continues` and of a command's parameters, since the next request can come in another language. A command gets no `locale`.

### Review a change before saving

Return a `submit` item such as `{ kind: "submit", label: "Review", parameters: { review: true } }`. T3 reads the same screen again with the current inputs. The item's fixed parameters win on duplicate keys. Show the proposed change and offer a [command](#change-something-for-the-whole-environment) to save it. Recheck the input when the command runs. The server checks `orchestration:read` for reads and `orchestration:operate` for commands.

For a model preference, use a `toggle` for opt-in and a `choice` for the model. Give each model option a label, an opaque value and a unique `generationModel: { instanceId, model }` hint. Resolve the reviewed value against the current [provider selection](../../packages/plugin-api/src/featureGeneration.ts), including its revision. Allow opt-out even if the saved model is unavailable. Choosing a model grants no permission to run it.

### Share preferences with a web component

For a saved field with a default, declare a `settings.page` contribution with `fields` in a [paired release](#install-a-paired-release). Match its `localId` in the web `uiPlugin`. See [the declaration](../../examples/plugin-thread-context/src/release.ts) and [the component](../../examples/plugin-thread-context/src/client-pages.tsx). Where the component is absent, T3 draws the declared fields in **Settings → Plugins**.

Give each field a stable ID and declare its `scopes`. In the component, use `PluginPageProps.settings`. For example, `settings?.get("labels")` returns the effective value and its source when a target is available. T3 checks the project override, environment value and default in that order. Call `settings.set("labels", true)` or `settings.reset("labels")` for the selected scope. If either resolves to `false`, keep the previous value. Edits require `settings:write`. Saving a `secret-reference` also requires `providers:manage`.

To add a custom [page or panel](#use-the-host-from-any-component) for the model preference on web and desktop, import `PluginSwitch` and `PluginGenerationModelPicker` from `t3_api/ui`. Give the picker the screen's `label`, `options` and `value`. Keep `onCheckedChange` and `onValueChange` edits local until review. Inside a feature client provider, call [useFeatureClient()](../../packages/plugin-api/src/featureClient.ts) from `t3_api/feature-client`. Use `invoke` for the same scoped review and `command` to save.

### Change something for the whole environment

A command declared with `scope: "environment"` runs without a project or a thread. `implementFeatureEnvironmentCommand` returns `{ result, writes }`, and T3 commits the writes with the command's receipt or not at all. They go to the environment's own part of the plugin's collections, which no project reads and deleting a project never clears. The command has no domain state, and cannot queue jobs, post notices or erase receipts, so return an ID or a status and never the saved text.

```ts
import { defineFeatureScreenCommand } from "t3_api/feature-domain";

export const deleteNote = defineFeatureScreenCommand({
  localId: "delete-note",
  version: "1",
  scope: "environment",
  confirm: {
    title: "Delete this note?",
    message: "It is removed for everyone who uses this environment.",
    button: "Delete note",
    destructive: true,
  },
});
```

- **Permission:** The caller needs `orchestration:operate` on that environment. T3 refuses a call that names another environment, a project or a thread.
- **Confirmation:** Declare `confirm` for what the user cannot undo. T3's screens ask with your words, and nothing is sent when the user cancels. The server refuses a call without `confirmed: true` with `confirmationRequired`. That field is the caller's word that someone agreed, not proof. It works for thread and project commands too.
- **Retries:** The same caller gets the saved result by sending the same command ID and input again. It needs no second confirmation. Changed input, or another caller, is refused.
- **Agent tools:** Declare `effects: "host"`. Only a local agent with full access can call it, and its client treats the tool as destructive. When the command declares `confirm`, the tool asks the agent to set `confirmed` only after the user agreed. T3 cannot check that they did.
- **Concurrent changes:** Name the records you need in `reads` and use their revision in `writes`. If they change before the commit, T3 reads and decides again.

A screen offers a command with a `command` item. T3 sends `{ screenId, parameters }`, with every input's value as for `submit`. An environment screen can run environment commands. A project screen can also run project commands.

```ts
{
  kind: "command",
  label: "Delete note",
  subject: note.title, // Shown in the confirmation.
  domainId: "archive",
  commandId: "delete-note",
  parameters: { id: note.id },
}
```

The result can carry a `message` for the user and `close: true` to leave the screen. Otherwise T3 reads the plugin's open screens again. Fail with `{ message }` to say why nothing was changed. If no answer comes back, T3 says the change may be saved and offers **Try again**, which keeps the command ID. The offer is still there when the user opens the screen again, until the app restarts.

Hosts that predate `screens`, `confirm` or the environment scope refuse the whole release. Older clients leave out a plugin whose operations or commands use a scope they do not know. They skip a `command` item.

Build the example with `pnpm --filter @t3tools/plugin-thread-context run build:archive`.

## Native mobile UI releases

The React Native app (`apps/mobile`) accepts a distribution-owned `EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS` selection at build or Metro startup. Without it, the app keeps its normal Expo entry and bundling path. The Nitro client (`apps/mobile-nitro`) has no compatible federation runtime and ignores native releases, so use [host-drawn screens](#environment-operations-and-host-drawn-screens) for anything both apps need.

Selected releases use `@t3tools/plugin-api/native`, which has no DOM imports. Before fetching an artifact, the host checks the exact API, React, React Native, Effect and installed Expo `runtimeVersion`, the platform and the installed capabilities. A remote must share the host's SDK and runtime objects, so it cannot bundle its own React or Effect. Adding a native module still requires a new binary; an artifact cannot extend the compiled capability set.

Selected pages appear in Settings and, when declared, in the thread composer's Extensions menu. The host owns page and sheet navigation, Back, deep links (`extensions/<plugin>/<page>`), bounded route parameters and restoring the last page on launch. A missing or incompatible release shows an unavailable view and keeps the saved route. A page can insert text or a relative workspace-file token into the draft of the thread it was opened from. It cannot send a turn. Draft edits, scope changes, release removal and closing the page revoke that ability; new-thread and queued-edit drafts do not offer the menu.

The `server.read.v1` capability lets a page call `useNativePage().readServer(operation, input, { signal })`. The host uses its authenticated environment connection and admits only matching read operations from the Node release with the same plugin, release and API identity. The route supplies the scope, so a Settings page without a project can only read environment operations, and a thread page can only narrow to its own project or environment. Closing the route cancels reads; a connection or server generation change discards outstanding replies. The fixture shows no server read by default. To exercise the bridge, build its remote with `EXPO_PUBLIC_T3_NATIVE_FIXTURE_SERVER_READ=1` and add `--server-read` to its selection command. That variant takes the Thread Context example's identity and gains a **Read server thread context** action, so run the server with that example's Node release from [Install a paired release](#install-a-paired-release). Opened from a thread's composer, the action shows the project and thread titles. Settings and project pages without a thread cannot read.

To prove that bridge in the real app, build the Node release and run the device check against a disposable booted device with a freshly installed dev client. It starts its own server, reads from threads in two projects, then stops the server and expects the open page to report `unavailable`.

```sh
(cd examples/plugin-thread-context && pnpm exec rslib build --config rslib.node.config.ts)
node scripts/check-native-federation-device.ts --server-read \
  --platform ios --device SIMULATOR_UDID --out /tmp/t3-native-server-read
```

A native release at format 2 can also share services with other native plugins. It declares `providedServices`, `requiredServices` and `optionalServices` with `native`-target tokens, and passes its implementations as the fourth argument of `defineNativePlugin`. A release that only provides services needs no pages. Any declaration implies the `services.scoped.v1` capability, so an installed binary without it refuses that release before fetching it and logs the missing capability. Format 1 releases cannot declare services and otherwise work as before. A binary that predates format 2 cannot read the format at all. Any format 2 entry, even a disabled one, makes it drop the whole selection, so send it only format 1 releases. The native federation workflow compiles the format 2 fixture’s page, service provider and selected production host with Hermes on both platforms. A separate device check opens the page and calls the scoped service through development Metro. Before shipping, verify your own artifacts on a device with the intended host binary.

A page calls `useNativePage().service(localId, definition, input, { signal })`. The host supplies the environment, project and thread from the route; a call can narrow that scope but never widen it. Pages open on the same scope share one provider instance, which closes with the last of them. Closing the page, going Back or withdrawing the release cancels its calls. Aborting one call leaves the others running. A page whose required provider is missing, disabled or incompatible shows the unavailable view, and the host logs why. If a provider fails while starting, or an optional one is absent, the call returns `unavailable`. Services run on the device, without project storage, feature state or an authenticated server session.

Build the fixture remote and a selection from the repository root:

```sh
node apps/mobile/scripts/federation-cli.cjs bundle-mf-remote \
  --project-root scripts/fixtures/native-federation --platform ios --dev false \
  --max-workers 2 --output artifacts/native-contract
node scripts/fixtures/native-federation/selection.mjs \
  https://artifacts.example.com/native-contract/ios/mf-manifest.json \
  INSTALLED_RUNTIME_VERSION ios > native-selection.json
```

Serve the complete platform output from a trusted HTTPS origin (HTTP loopback works for local simulation). Set `EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS` to the generated JSON before starting Metro or running Expo prebuild, using the installed app's exact runtime version: the app version for an `appVersion`-policy binary, or the fingerprint Expo's updates resource phase writes next to the embedded manifest for a `fingerprint`-policy binary. The selection never supplies the host's runtime identity; a mismatched one makes the release unavailable. A selected embedded build uses the federation host command, which the Expo config plugin wires into the iOS and Android bundle phases:

```sh
cd apps/mobile
pnpm run bundle:federation --platform ios \
  --bundle-output ../../artifacts/native-host/main.jsbundle \
  --assets-dest ../../artifacts/native-host/assets
```

The command then compiles the bundle with the Hermes compiler React Native ships and fails if the bundle does not compile or lacks the selected releases or its stamped runtime version. Native builds skip this check because they compile the bundle themselves.

The selection pins a release id and a manifest address, not the code: an origin may serve rebuilt code at the same address, and the host refuses code that declares another release id. The app keeps each selected plugin's code on the device. On every launch it asks the origin for `mf-manifest.json` once. The manifest names each bundle with a SHA-256 digest. The app downloads only the bundles it does not hold, checks every bundle against its digest before running it, and runs nothing of a version until all of it is in hand. An unchanged release therefore costs one manifest request and no code download. When the origin cannot be reached, or serves a bundle that does not match its digest, the last complete version on the device runs. Once a changed version is stored, the files of the one before are removed, and so is the code of a plugin that is no longer selected. A `404` or `410` for the manifest makes the release unavailable and deletes nothing.

A manifest without digests loads as before and is not kept. Kept code is limited to 64 MB; more than that still runs, and is downloaded again on the next launch. Images and other assets are not kept, and Hermes compiles the kept source on each launch. Each launch logs one line per plugin, `[native-plugin-code] <manifest address> from=origin|device|unavailable downloaded=<bundles> kept=<true|false>`, so `downloaded=0` shows a launch that fetched no code.

`expo export` rejects a selected build because the pinned adapter disables federation there. The Metro adapter is pinned to a Module Federation Core preview until a release supports Metro 0.87; keep the Metro peer pins aligned with Expo.

An embedded build with OTA updates disabled reports no `runtimeVersion` to JS. The host bundle command therefore stamps the host's resolved runtime version into the JS before bundling, using Expo's own fingerprint computation, so a `fingerprint`-policy binary admits exactly the releases selected for its fingerprint on both platforms. This only happens for an explicit selection in that command: unselected builds and the plain Metro dev path do no fingerprint work, and a `fingerprint`-policy binary served by plain Metro `start` (rather than built with the host command) cannot resolve its version in JS and shows selected releases as unavailable.

## Remaining limits

Plugin releases are not signed, and T3 does not isolate their code. Plugins run as trusted code.
