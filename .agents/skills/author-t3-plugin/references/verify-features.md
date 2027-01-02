# Verify emitted features

Run producer commands in the producer's checkout and host commands in T3 Code. Use each checkout's pinned Node version. Keep `--base-dir` on every CLI call that touches the isolated T3 home.

## Find the source and the running release

- **Catalog.** [PluginRegistries](../../../../apps/server/src/plugins/PluginRegistries.ts) checks `T3CODE_PLUGIN_REGISTRY_URL` at server startup. A nonempty value overrides the [build setting](../../../../apps/server/scripts/bundleConfig.ts). If both are blank, T3 uses the [default registry](https://scriptedalchemy.github.io/t3-plugins/registry.json). Saved user registries add sources. `T3CODE_FEATURE_COMPANION_CATALOG` adds a read-only host source. Use registry metadata for titles, descriptions, and icons. Keep plugin lists out of client code.
- **Installation.** [`t3 plugins list`](../../../../apps/server/src/cli/pluginCatalog.ts) combines installed releases and offers. Use `t3 plugins registry add <address>` for another source. `t3 plugins get <plugin-id>` prefers the installed listing. For ambiguous offers, specify `--registry <id-or-address>`. [PluginCatalog](../../../../apps/server/src/plugins/PluginCatalog.ts) refuses a registry switch for an install tied to another registry. Removing the source leaves the installed copy in place.
- **Server.** An explicit `T3CODE_FEATURE_PLUGINS` or `T3CODE_PROVIDER_PLUGINS` overrides the corresponding installed selection, even when empty. Unset the variable to test installation. [Packaged defaults](../../../../packages/plugin-api/src/installation.ts) apply only when there is no activation pointer. Restart the owning environment after changing the selection.
- **Browser.** [Bootstrap](../../../../apps/web/src/bootstrap.ts) prefers nonempty provider and feature selections set at build time. Otherwise, a self-hosted client reads its serving origin's selections. The hosted app skips that lookup. `T3CODE_UI_PLUGINS` supplies separate UI contributions at build time. Reload clients after a restart. Pairing to a server does not load its browser code.

## Check trust and permissions separately

Load only trusted code. Verify the publisher, artifact origin, and inventory. For downloads, obtain the expected digest independently. Hashing a local build below checks consistency. Plugins run with the host's privileges.

Keep [account approval](../../../../apps/server/src/plugins/providerAccounts.ts), [model and tool permissions](../../../../apps/server/src/plugins/pluginPermissions.ts), caller scopes, and reserved [release capabilities](../../../../packages/plugin-api/src/featureRelease.ts) under host control. Listing a release neither installs it nor grants access. Preserve explicit consent checks for restricted capabilities even if another plugin declares the same operation. Check denied access and a source change with synthetic data.

## Build an official plugin

From [t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins#write-a-plugin), follow the producer's Node and pnpm pins. Keep `src/release.ts` as build-readable data with type-only imports from `t3_api`. Use [definePlugin](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/rslib.shared.ts) in `rslib.config.ts` for the remotes, build options and release file. Add the slug to [plugins.json](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins.json) and its icon to the producer's `icons/` directory. For an independently released platform companion, verify its package inventory and [publisher metadata](https://github.com/ScriptedAlchemy/t3-plugins#list-a-plugin-from-npm).

`T3_API_URL` defaults to the running T3, or to the latest nightly when none serves the API. For a reproducible check use the target version's API base above `node/` and `web/` or a pinned snapshot. Use matching types, runtime and packer. A moving nightly can change during verification. Example from the producer root after installing dependencies in that checkout.

```sh
export T3_API_URL="https://scriptedalchemy.github.io/t3code/t3_api/v${T3_VERSION:?Set the host version without v}"
pnpm types
build_dir=$(mktemp -d)
pnpm run build "$build_dir/out" tla-ts
```

Substitute your slug. The output directory must be new. Set `T3_COMPANION_DIR` to the printed `out/<slug>/<releaseId>/<first 12 SHA-256 digits>/` folder that contains `federation-artifacts.json`. Use the CLI matching `T3_API_URL`. TraceDecay uses its own [per-target build, packaging and distribution](https://github.com/ScriptedAlchemy/tracedecay/blob/77872b39f9478b6a5b791dc7c4e383f69aca5b55/plugin/t3/DISTRIBUTION.md) instead of the official plugin build.

Format 29 uses platform variants even for pure JavaScript. [External History](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/external-history/rslib.config.ts) points multiple variants at one files directory. [TLA-ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tla-ts/rslib.config.ts) stages separate worker resources for each target. Inspect the release under `$build_dir/out` and remove the temporary build when done. Check the emitted `mf-manifest.json` entry, expose, remote and shares. Compare the plugin ID, release ID, host API, React and Effect versions against the target host. The [runtime export table](../../../../packages/plugin-api/src/federation.ts) distinguishes published-only modules. The app supplies `t3_api@t3:plugin-api` in memory. Keep the plugin ID stable across updates, assign unique container names, and publish changed code under a new release ID.

Run focused Rstest cases, then the full app suites below. Use the isolated CLI recipe for focused selection checks.

## Test with every plugin installed

The app suites install every plugin from `out` into one temporary T3. Build all of them, not only yours. Machines' standing instruction broke a Foreman journey that only CI caught, because local runs had built one plugin.

```sh
rm -rf out && pnpm run build out && pnpm exec playwright install chromium --only-shell && pnpm test:app
```

Where `fleet` is installed, run it as `fleet --on linux -- sh -c '...'`. To test against an unmerged host change, set `T3_API_URL` to an API built from that branch and `T3_BIN` to a `t3` of the same version.

Make fixture agents act on the current message only. T3 can put undelivered history and plugin context before it, ending in `Current message:`. A fixture that searches the whole prompt obeys an old message again. Copy `parts` from [foreman-journey-agent.ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/test/app/foreman-journey-agent.ts).

## Release an official plugin

A merge to `main` in t3-plugins [builds, tests and publishes](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/.github/workflows/publish.yml) every changed plugin. A changed plugin that keeps its `releaseId` is not published. Once the workflow has finished, install from the registry into an empty home and check the release it names. Use a `t3` with the plugin API that the registry was built for:

```sh
home=$(mktemp -d)
t3 plugins get t3/foreman --base-dir "$home"
rm -rf -- "$home"
```

## Build and exercise known producers

```sh
pnpm --workspace-concurrency=1 --filter @t3tools/provider-fixture --filter @t3tools/plugin-thread-context run build:federation
node apps/server/scripts/check-feature-federation.ts
```

The [federation check](../../../../apps/server/scripts/check-feature-federation.ts) loads the local host fixtures. Look for the Thread Context state and recovery checks. To install the pinned TLA-ts build over HTTPS and verify its counterexample, run the command again with `--release-cli apps/server/dist/bin.mjs` after building the CLI. The missing-manifest case deliberately exercises failure. Check the command’s exit status.

## Install a local companion

Install into an isolated home. A local build over a registry copy is a change of source, so T3 clears what the user allowed that plugin, such as code search and background model calls. Only the user should turn those on again, in **Settings → Plugins**. Restart the host after the install.

Use the distribution root containing `federation-artifacts.json`. Substitute your own output directory and plugin ID.

```sh
(
  set -eu
  unset T3CODE_FEATURE_PLUGINS
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  dist="${T3_COMPANION_DIR:?Point to the trusted local build from t3-plugins}"
  pin=$(shasum -a 256 "$dist/federation-artifacts.json" | cut -d ' ' -f 1)
  cli=apps/server/src/bin.ts
  node "$cli" plugins feature enable "$dist" --manifest-sha256 "$pin" --base-dir "$work/home"
  node "$cli" plugins feature status --base-dir "$work/home"
  node "$cli" plugins feature disable t3/tla-ts --base-dir "$work/home"
  node "$cli" plugins feature rollback --base-dir "$work/home"
  node "$cli" plugins feature status --base-dir "$work/home"
)
```

## Add a paired feature

This [selection generator](../../../../scripts/feature-plugin-smoke-selection.ts) describes the Thread Context fixture. For another producer, supply its own selection and both targets from the same build. Use `add` to preserve other selections. The `install` command replaces the selection.

```sh
(
  set -eu
  unset T3CODE_FEATURE_PLUGINS
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  node scripts/feature-plugin-smoke-selection.ts > "$work/selection.json"
  pin=$(node scripts/pack-feature-plugin.ts "$work/selection.json" examples/plugin-thread-context/dist/federation "$work/release")
  cli=apps/server/src/bin.ts
  node "$cli" plugins feature add "$work/release" --lock-sha256 "$pin" --base-dir "$work/home"
  node "$cli" plugins feature status --base-dir "$work/home"
  node "$cli" plugins feature disable t3/thread-context --base-dir "$work/home"
  node "$cli" plugins feature rollback --base-dir "$work/home"
  node "$cli" plugins feature status --base-dir "$work/home"
)
```

## Prove discovery with one host build

Use the [registry fixture](../../../../docs/operations/federated-provider-pilot.md#publish-a-registry) or a trusted test registry. Keep the T3 server, clients, and API version fixed. Change only the producer, registry, and installed selection. Restart the isolated host and reload clients after selection changes. A CLI status check alone cannot show that a remote ran.

1. Without the plugin, save the result of an eligible native call. Include the caller, scope, and any cursor.
2. Publish a fixture under a new plugin ID. Refresh the catalog and check that the offer appears while the call stays unchanged. Install and enable the fixture. Repeat the same call. Verify one attributed contribution and no extra tool, duplicate native request, or changed pagination.
3. Change the registry title and refresh. Check that the new title appears on a single row with the original ID. To rule out a hardcoded ID, also build the same operation under a different ID and container name. Replace the first fixture with the second in the test home. Reselect it if the contract requires a choice. Verify that attribution follows the second ID. Treat the new ID as a new installation with its own grants.
4. Test an unavailable remote, a malformed reply, and revocation during a call. Optional evidence should disappear. A required provider should report unavailability. Confirm recovery without stale or duplicate results.
5. Withdraw the listing and refresh. Confirm that the installed release still works. Disable it and confirm the baseline returns. Roll back the selection and check the contribution returns once. Uninstall it and verify the baseline again. Rollback affects the whole selection and cannot restore an uninstall. Settings and plugin data can remain.

## Diagnose a missing result

If installation passes but execution fails, trace the first difference.

- If no release is selected, check the active T3 home, selection overrides and whether the host supports the release declarations.
- If a container or chunk fails to load, compare the release entry and expose with the emitted `mf-manifest.json` and staged files. The [Node loader](../../../../apps/server/src/plugins/nodeArtifact.ts) uses a release alias for lookup and the compiled container name for dependent chunks.
- For a missing service or duplicate runtime, check the emitted [shared dependencies](https://module-federation.io/configure/shared.html) against the host's keys and versions. The [feature producer helper](../../../../packages/plugin-api/src/featureSharing.ts) uses `import: false` for host-provided modules. Include exact subpath requests such as `effect/Effect` in the comparison.
