# PR Lens

PR Lens is a trusted web and Electron review layout. It uses the existing **Pull requests** page and the live Code tab. The host knows only the `pull-request.code-view` contribution and its [public types](../pr-review-plugin-api/index.d.ts).

## Install on a stock host

PR Lens runs in the browser. You can install it on a self-hosted server or desktop without rebuilding T3. Provider plugins are unaffected.

Run these commands from the repository root on the machine that runs T3. For a package built by someone else, obtain the lock digest separately from a trusted publisher.

```sh
work=$(mktemp -d)
vp run --filter @t3tools/plugin-pr-lens build:federation
pin=$(node scripts/pack-feature-plugin.ts packages/plugin-pr-lens/examples/selection.json packages/plugin-pr-lens/dist/federation "$work/pr-lens")
t3 plugins feature add "$work/pr-lens" --lock-sha256 "$pin"
t3 plugins feature status
rm -rf "$work"
```

`add` installs or updates PR Lens by plugin ID and keeps any other installed feature, such as a paired thread-context release. Running it again updates PR Lens and re-enables it if it was disabled. `t3 plugins feature install` would replace the entire feature selection instead.

Leave `T3CODE_FEATURE_PLUGINS` unset. Restart the server and reload the browser, or fully quit and reopen the desktop app.

To turn off only PR Lens, run `t3 plugins feature disable community/pr-lens`. Without an ID, `disable` turns off every feature. `t3 plugins feature rollback` restores the entire previous feature selection. Restart after each change.

## Select at build time

Use this option to ship PR Lens alongside other UI plugins in a custom build. For an independent build, copy this directory and its sibling `pr-review-plugin-api` into an empty parent directory, without `dist` or `node_modules`. Run these commands in the copied `plugin-pr-lens` directory.

```sh
pnpm install
pnpm run typecheck
pnpm run build:federation
```

The remote shares the host's exact React, JSX runtime and Effect Schema versions. Serve the entire `dist/federation/web` directory, including the license notices, at `/federation/pr-lens/` on the host. For a separate HTTPS origin, update the manifest URL in [selection.json](examples/selection.json) and allow the host origin through CORS and the deployment's content policy.

For a same-origin build in the fork, run these commands from the repository root before building the host

```sh
vp run --filter @t3tools/plugin-pr-lens build:federation
mkdir -p apps/web/public/federation/pr-lens
cp -R packages/plugin-pr-lens/dist/federation/web/. apps/web/public/federation/pr-lens/
export T3CODE_UI_PLUGINS="$(cat packages/plugin-pr-lens/examples/selection.json)"
```

If the host already selects other UI plugins, append this release to its `plugins` array. Omit the entry or set `enabled` to `false` and rebuild to disable it. No server plugin is required.

## Review a change

Open **Pull requests**, filter by **Project**, choose a PR and open **Code → Review layout → PR Lens**. Select a file or search for a symbol in **Explore**. **Open diff** goes to the host's review controls. **Back to map** returns to the explorer. **Default** in the layout menu restores the stock view.

The index describes the project's checkout or the linked thread's checkout, which may differ from the PR. A linked thread can also supply the compatible TraceDecay `code-query` read through the scoped feature runtime. Without an index, changed files, diff navigation and **Narrative** still work. Source previews use the existing forge read for loaded changed files up to 1 MiB. Indexed line jumps require verified matching bytes.

**Narrative** reads a loaded changed `.github/pr-lens.graph.json` or a local GraphDoc from **Graph options → Open graph**. The [example](examples/review.graph.json) illustrates the format. A graph for another PR is rejected. Unverified revisions keep file navigation and omit line numbers.
