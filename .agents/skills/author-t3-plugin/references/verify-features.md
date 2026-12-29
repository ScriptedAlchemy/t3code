# Verify emitted features

Run these commands from the repo root with the workspace Node version and dependencies installed. Use trusted local builds. For a downloaded release, obtain the expected digest independently from the publisher. Each subshell uses a fresh T3 home and removes it on exit. Keep `--base-dir` on every call.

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
)
```

## Confirm your own feature runs

Both CLI sequences should show the same plugin enabled twice, disabled, then enabled again after rollback. These steps verify installation and selection. To exercise your implementation, use the host check as a template. Install your artifact into an isolated home, load the selected release through the host and assert a distinctive result. Disable it and confirm that result disappears. Restart the isolated host between changes when it reads selection at startup.

If installation passes but execution fails, trace the first difference.

- **No selected release** — Check the active T3 home, selection overrides and whether the host supports the release declarations.
- **Container or chunk fails to load** — Compare the release entry and expose with the emitted `mf-manifest.json` and staged files. The [Node loader](../../../../apps/server/src/plugins/nodeArtifact.ts) uses a release alias for lookup and the compiled container name for dependent chunks.
- **Missing service or duplicate runtime** — Check the emitted [shared dependencies](https://module-federation.io/configure/shared.html) against the host’s keys and versions. The [feature producer helper](../../../../packages/plugin-api/src/featureSharing.ts) uses `import: false` for host-provided modules. Include exact subpath requests such as `effect/Effect` in the comparison.
