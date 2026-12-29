# Verify emitted features

Run the producer commands from its own repository and the host commands from T3 Code. Use each checkout’s pinned Node version and installed dependencies. Use trusted local builds. For a downloaded release, obtain the expected digest independently from the publisher. The installation examples use a fresh T3 home. Keep `--base-dir` on each installation and status call.

## Build an official plugin

From [t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins#write-a-plugin), follow the producer's Node and pnpm pins. Keep `src/release.ts` as build-readable data with type-only imports from `t3_api`. Use [definePlugin](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/rslib.shared.ts) in `rslib.config.ts` for the remotes, build options and release file. Add the slug and icon to the registry inputs. For an independently released platform companion, verify its package inventory and [publisher metadata](https://github.com/ScriptedAlchemy/t3-plugins#list-a-plugin-from-npm).

`T3_API_URL` defaults to the running T3. For a reproducible check use the target version's API base above `node/` and `web/` or a pinned snapshot. Use matching types, runtime and packer. A moving nightly can change during verification. Example from the producer root after installing dependencies in that checkout.

```sh
export T3_API_URL="https://scriptedalchemy.github.io/t3code/t3_api/v${T3_VERSION:?Set the host version without v}"
pnpm types
build_dir=$(mktemp -d)
pnpm run build "$build_dir/out" tla-ts
```

Substitute your slug. The output directory must be new. Set `T3_COMPANION_DIR` to the printed `out/<slug>/<releaseId>/<first 12 SHA-256 digits>/` folder that contains `federation-artifacts.json`. Use the CLI matching `T3_API_URL`. TraceDecay uses its own [per-target build, packaging and distribution](https://github.com/ScriptedAlchemy/tracedecay/blob/77872b39f9478b6a5b791dc7c4e383f69aca5b55/plugin/t3/DISTRIBUTION.md) instead of the official plugin build.

Format 29 uses platform variants even for pure JavaScript. [Tool Output Search](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tool-output-search/rslib.config.ts) points multiple variants at one files directory. [TLA-ts](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/tla-ts/rslib.config.ts) stages separate worker resources for each target. Inspect the release under `$build_dir/out` and remove the temporary build when done. Check the emitted `mf-manifest.json` entry, expose, remote and shares. Compare the plugin ID, release ID, host API, React and Effect versions against the target host. The [runtime export table](../../../../packages/plugin-api/src/federation.ts) distinguishes published-only modules. The app supplies `t3_api@t3:plugin-api` in memory. Do not embed another host SDK. For production publication, keep immutable releases and verify the expected digest from a trusted source. Hashes detect changes. Plugins execute as trusted code.

Run focused Rstest cases and the app installation check appropriate to the change. The official `pnpm test:app` expects a full build under `out` and Chromium. A single-plugin build in a temporary folder does not prepare that suite. Use the isolated CLI recipe below for focused selection checks.

## Build and exercise known producers

```sh
pnpm --workspace-concurrency=1 --filter @t3tools/provider-fixture --filter @t3tools/plugin-thread-context run build:federation
node apps/server/scripts/check-feature-federation.ts
```

The [federation check](../../../../apps/server/scripts/check-feature-federation.ts) loads the local host fixtures. Look for the Thread Context state and recovery checks. To install the pinned TLA-ts build over HTTPS and verify its counterexample, run the command again with `--release-cli apps/server/dist/bin.mjs` after building the CLI. The missing-manifest case deliberately exercises failure. Check the command’s exit status.

## Install a server-only companion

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

## Check selection and rollback

On the owning environment use [Settings → Plugins or the CLI](../../../../docs/user/plugins.md#use-the-command-line). `t3 plugins list` shows the catalog. `t3 plugins get <plugin-id>` installs or updates. `t3 plugins registry add <address>` adds a source. Restart that host and reload its clients. Rollback switches the whole feature or provider selection and can undo a disable. Uninstall removes installed files and [plugin grants](../../../../apps/server/src/plugins/pluginPermissions.ts) while retaining settings and plugin data. A rollback cannot restore an uninstall.

Check `T3CODE_FEATURE_PLUGINS` and `T3CODE_PROVIDER_PLUGINS` for server selection overrides. Check `T3CODE_UI_PLUGINS` for a browser build override, `T3CODE_PLUGIN_REGISTRY_URL` for the build’s official source and `T3CODE_FEATURE_COMPANION_CATALOG` for host-approved companions.

## Confirm your own feature runs

Check the selected release after enabling or adding it, after disabling it and after rollback. These steps verify installation and selection. To exercise your implementation, use the host check as a template. Install your artifact into an isolated home, load the selected release through the host and assert a distinctive result. Disable it and confirm that result disappears. Restart the isolated host between changes when it reads selection at startup.

If installation passes but execution fails, trace the first difference.

- **No selected release** — Check the active T3 home, selection overrides and whether the host supports the release declarations.
- **Container or chunk fails to load** — Compare the release entry and expose with the emitted `mf-manifest.json` and staged files. The [Node loader](../../../../apps/server/src/plugins/nodeArtifact.ts) uses a release alias for lookup and the compiled container name for dependent chunks.
- **Missing service or duplicate runtime** — Check the emitted [shared dependencies](https://module-federation.io/configure/shared.html) against the host’s keys and versions. The [feature producer helper](../../../../packages/plugin-api/src/featureSharing.ts) uses `import: false` for host-provided modules. Include exact subpath requests such as `effect/Effect` in the comparison.
