# TraceDecay symbol search

**Find symbol** searches the Git checkout of the current thread in the web and desktop composer. The client sends only the search text. The server returns up to ten names, kinds and relative locations from a sample of files. An empty result can miss declarations outside that sample.

Before the first message, **Find symbol** uses the selected host's project code search if the host supports it and the connection has `filesystem:read`. A draft searches the project's current checkout, including when the first message will start on another branch or worktree. If the checkout is still being indexed, the dialog says so and shows the results once the index is ready, without another search.

The built-in search and code intelligence tools stay available.

## Set up the server

Use Node or the T3 Desktop backend, with Git installed. A single-executable Node build is not supported. The server needs a matching TraceDecay package for macOS on Apple silicon, Linux x64 with glibc, or Windows x64 with MSVC. Remote clients need no native files.

Keep the package outside the web root. Its directory must contain `federation-artifacts.json` and `plugin-artifacts/installed/`. Obtain the SHA-256 digest of `federation-artifacts.json` separately from a trusted build. Anyone who controls both the package and the digest can run code on the server.

The plugin selects one compatible Node-API variant. It verifies the inventory, worker script, compressed addon and expanded addon before launch. It stages `engine.mjs` and a read-only `engine.node` in a private directory. The package must include the expanded size and digest in the addon's `gzip` field.

## Install the feature

You can install both remotes into a stock self-hosted app. From the repository root, build and package the plugin in a temporary directory.

```sh
work=$(mktemp -d)
vp run --filter @t3tools/plugin-tracedecay-search build:federation
node packages/plugin-tracedecay-search/scripts/selection.ts > "$work/feature.json"
pin=$(node scripts/pack-feature-plugin.ts "$work/feature.json" packages/plugin-tracedecay-search/dist/federation "$work/release")
node apps/server/src/bin.ts plugins feature add "$work/release" --lock-sha256 "$pin" --base-dir "$work/home"
node apps/server/src/bin.ts plugins feature companion example/tracedecay-search /absolute/path/to/package --manifest-sha256 '<trusted SHA-256>' --base-dir "$work/home"
vp run dev --no-seed --home-dir "$work/home"
```

Pass the paired **search feature** to `plugins feature add` and the **native companion** to `plugins feature companion`, each with its own trusted digest. T3 verifies the companion, copies it into the T3 home and keeps your digest, so search still works after you quit and reopen the app. The TraceDecay workspace itself stays off. The search feature reads only the worker resources from the companion.

If the TraceDecay workspace is already enabled as a feature on this host, search uses its verified files and needs no separate setup. A digest saved with `plugins feature companion` takes priority.

`plugins feature status` shows whether the companion is verified, not set up or damaged. Run `plugins feature companion` again to repair or replace it, and `plugins feature forget-companion example/tracedecay-search` to stop using it. If search did not start, you can then choose **Try again** in **Settings → Tools → Feature companions** instead of restarting. Replacing the companion of a running search needs a restart.

Updating search from the same source or disabling it keeps the saved companion. T3 forgets it whenever search leaves or joins the feature selection, including through `install`, `rollback` and `uninstall`, and when search is replaced from another source. Set it up again afterwards.

To use a different companion for one launch, set both `T3_TRACEDECAY_PACKAGE_DIR` and `T3_TRACEDECAY_PACKAGE_SHA256` in the server's environment. They override the saved companion. If only one is set, search is unavailable. The CLI can report only the variables of the shell it runs in. Settings reports those of the running server. Installing the full TraceDecay workspace as the search feature can fail with `Invalid feature selection`. Leave `T3CODE_FEATURE_PLUGINS` unset.

To turn off the installed feature, use `node apps/server/src/bin.ts plugins feature disable example/tracedecay-search --base-dir "$work/home"`, restart the server and reload the client. See [install a paired release](../../docs/operations/federated-provider-pilot.md#install-a-paired-release) for upgrades and rollback.

## Run the local pilot

From the repository root, build both remotes. Copy only the browser files to the web root and serve the Node remote on loopback. On Windows, use `py -3` if Python is installed through the Windows launcher.

```sh
vp run --filter @t3tools/plugin-tracedecay-search build:federation
node -e "require('node:fs').cpSync('packages/plugin-tracedecay-search/dist/federation/web', 'apps/web/public/federation/tracedecay-search', { recursive: true })"
python3 -m http.server 3105 --bind 127.0.0.1 --directory packages/plugin-tracedecay-search/dist/federation/node
```

In a second terminal, set the absolute package path and the trusted digest. Use the same feature selection for the web build and server. If other features are enabled, append this entry to their `plugins` array.

On macOS or Linux, run these commands.

```sh
export T3_TRACEDECAY_PACKAGE_DIR=/absolute/path/to/package
export T3_TRACEDECAY_PACKAGE_SHA256='<trusted SHA-256>'
export T3CODE_FEATURE_PLUGINS="$(node packages/plugin-tracedecay-search/scripts/selection.ts)"
vp run dev --no-seed --home-dir "$(mktemp -d)"
```

On Windows, run these commands in PowerShell.

```powershell
$env:T3_TRACEDECAY_PACKAGE_DIR = 'C:\TraceDecay\package'
$env:T3_TRACEDECAY_PACKAGE_SHA256 = '<trusted SHA-256>'
$env:T3CODE_FEATURE_PLUGINS = node packages/plugin-tracedecay-search/scripts/selection.ts
vp run dev --no-seed --home-dir (New-Item -ItemType Directory -Path (Join-Path $env:TEMP (New-Guid))).FullName
```

## Check the result

Open a saved thread with `orchestration:read` and `filesystem:read` in a Git project. Choose **Find symbol**, enter a declaration name and press Enter. Escape closes the dialog and cancels the search. The plugin runs one worker at a time. A concurrent search, an unsupported checkout or a failed integrity check makes search unavailable.

To test that state, set only one of the companion package variables and restart the server. For the environment-based pilot, remove this feature from `T3CODE_FEATURE_PLUGINS`, restart the web build and server, and stop the artifact server.

If search does not start, the server log line `Feature plugin is unavailable` has a `problem` with the reason and the command to run.

If a search fails, check the server's debug log for `TraceDecay search unavailable`. The reason distinguishes a busy worker or staging failure from a child process exit, an invalid reply or a worker reporting that it could not answer. After staging, `elapsed` shows how long the search ran. A killed process alone does not prove a timeout. The log omits queries, paths and worker output.
