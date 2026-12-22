# Select a planner for automatic memory recall

The server uses its built-in planner unless the operator sets `T3CODE_PROJECT_MEMORY_PLAN` to the absolute path of a trusted local Module Federation Node container (`.cjs`). This runs code with the server's privileges. Keep the entire build in a directory controlled by the operator and outside project workspaces. The selection applies to all projects on that server. Each call handles one project's candidates.

## Run the default planner as a separate plugin

T3 bundles the [default recall planner](../../packages/plugin-memory-plan/src/recall.ts). To try a change without rebuilding the server, run these commands from the repository root after `vp i`.

```sh
vp run --filter @t3tools/plugin-memory-plan build:federation
RECALL_DIR="$(mktemp -d)"
cp -R packages/plugin-memory-plan/dist/federation/. "$RECALL_DIR/"
export T3CODE_PROJECT_MEMORY_PLAN="$RECALL_DIR/remoteEntry.cjs"
```

Start the server from that shell. The plugin needs only the files copied into `$RECALL_DIR`. A custom planner can reorder or withhold matches. The server rejects a plan that promotes an ineligible candidate. If the plugin fails to load, T3 skips automatic recall for that turn. Unset `T3CODE_PROJECT_MEMORY_PLAN` and restart to use the bundled planner again.

## Build the TraceDecay planner

Set `TRACEDECAY_ROOT` to an absolute path to a trusted TraceDecay checkout. From the T3 Code root after `vp i`, run the following to build a separate container. The web workspace supplies Rspack. The build reads only the planner module from TraceDecay and needs no feature runtime or artifact server.

```sh
RECALL_DIR="$(mktemp -d)"
(
  cd apps/web
  node --input-type=module - "${TRACEDECAY_ROOT:?}/plugin/t3/src/recall/memory.ts" "$RECALL_DIR" <<'JS'
import { rspack } from "@rsbuild/core";
const [source, path] = process.argv.slice(2);
rspack({
  mode: "production",
  target: "node",
  entry: {},
  devtool: false,
  output: { path, chunkFilename: "[id].[contenthash].cjs" },
  module: {
    rules: [{
      test: /\.ts$/,
      loader: "builtin:swc-loader",
      options: { jsc: { parser: { syntax: "typescript" } } },
    }],
  },
  plugins: [new rspack.container.ModuleFederationPluginV1({
    name: "memory_plan",
    filename: "remoteEntry.cjs",
    library: { type: "commonjs-module" },
    exposes: { "./t3/project-memory-plan/v1": source },
  })],
}, (error, stats) => {
  if (error || stats.hasErrors()) throw error ?? new Error(stats.toString());
});
JS
)
export T3CODE_PROJECT_MEMORY_PLAN="$RECALL_DIR/remoteEntry.cjs"
```

Start the server from that shell. For a persistent installation, copy the whole output directory including its chunks to a private location and update the path. Restart after changing the selection or replacing a build. Unset the variable and restart to restore built-in recall.

## Contract and failures

The container exposes `./t3/project-memory-plan/v1` with a named `planMemory` function and no shared dependencies. T3 sends `operation: "recall"` and an array of anonymous statistics for the bounded candidates in trust and recency order. Each row contains only `queryCoverage`, `factCoverage`, `matches`, `longCjkMatch`, and `restated`. T3 retains the query, facts, citations, identities, and all storage responsibilities.

Return one `{ index, eligible }` per candidate in preference order. A planner can withhold a match. T3 rejects an incomplete or invalid permutation and any attempt to admit an ineligible match. T3 still checks sources, human support, and the turn budget.

If the selected planner cannot load, fails, times out, or returns an invalid plan, the turn continues with a `recall_failed` omission. T3 skips automatic recall for that turn without retrying with the built-in planner. Explicit search and manually attached knowledge are independent.

## Plan scheduled curation with TraceDecay

To let TraceDecay prioritize or withhold facts during scheduled curation, build the TraceDecay container above and set this variable before starting the server.

```sh
export T3CODE_PROJECT_MEMORY_CURATION_PLAN="$RECALL_DIR/remoteEntry.cjs"
```

Curation and recall can use the same container or run independently. The bundled recall example only supports recall. Unset the curation variable and restart to restore the usual review order and selection. This setting does not enable scheduled curation by itself.

For `operation: "curation"`, each of up to 24 rows contains only `protected`, `verifiedSources`, `citedSources`, `helpful`, `unhelpful`, and `irrelevant`. T3 counts only source excerpts included in the review as verified. TraceDecay prioritizes negative feedback and withholds facts with missing evidence or more helpful than unhelpful votes.

Return the same permutation of index and eligibility pairs as for recall. Withheld facts remain protected context for the curator. If all facts are withheld, T3 advances the sweep without calling the model. A missing or failing planner, a five-second timeout, an invalid permutation or promotion of protected context defers the page for retry without advancing the cursor. The planner cannot retire a fact. T3 still checks the curator's decisions, revisions and sources before applying changes.
