# TraceDecay symbol search

This optional format-1 feature adds **Find symbol** to the web and desktop composer. Its Node operation reads the current thread's Git checkout. The UI sends only search text. Results show up to ten names, kinds and relative file locations from a bounded sample. An empty result does not rule out a declaration elsewhere. The built-in code intelligence path is unchanged.

## Local pilot

Use a normal Node server on Apple silicon macOS. Supply a trusted TraceDecay v12 directory containing `engine.mjs` and `engine.node.gz` outside this repository. The Node feature checks both sizes and SHA-256 digests against pins from v12's `dist/resources.json` and stages only that pair privately. Do not select TraceDecay's original release manifest or put worker files under the web origin.

From the repository root, build both containers, stage the browser assets, and serve the Node artifacts on loopback.

```sh
vp run --filter @t3tools/plugin-tracedecay-search build:federation
mkdir -p apps/web/public/federation/tracedecay-search
cp -R packages/plugin-tracedecay-search/dist/federation/web/. apps/web/public/federation/tracedecay-search/
python3 -m http.server 3105 --bind 127.0.0.1 --directory packages/plugin-tracedecay-search/dist/federation/node
```

In a second terminal at the repository root, substitute the absolute v12 directory. The web build and server must select the same release. If other features are selected, append this selection's plugin entry to their `plugins` array.

```sh
export T3_TRACEDECAY_V12_DIR=/absolute/path/to/v12
export T3CODE_FEATURE_PLUGINS="$(node packages/plugin-tracedecay-search/scripts/selection.ts)"
vp run dev --no-seed --home-dir "$(mktemp -d)"
```

Open a saved thread in a Git project with both `orchestration:read` and `filesystem:read`. Choose **Find symbol**, enter a declaration name and press Enter. Escape closes the dialog and cancels pending work. The example runs one short-lived worker at a time. Concurrent searches, unsupported checkouts or missing permissions show an unavailable state.

To verify the unavailable state, unset `T3_TRACEDECAY_V12_DIR` and restart the server. To remove the action, remove this feature from `T3CODE_FEATURE_PLUGINS`, restart the web build and server, and stop the artifact server.
