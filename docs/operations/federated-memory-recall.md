# Select memory and conversation summary planners

## Use an installed feature

[Enable the paired release](federated-provider-pilot.md#install-a-paired-release) on the server that owns the projects. For TraceDecay, use the `tracedecay/workspace` feature. Confirm it is enabled with `t3 plugins feature status`. In **Settings → Plugins**, open the installed feature. Under **Project intelligence**, turn on **Memory search, recall and curation**, **Summary planning and search**, or both. Restart the server or desktop app. These choices do not start background generation.

An operator can set the following variables instead. They override the saved choices and lock the corresponding switches. Either legacy memory container variable also overrides the saved memory choice. An explicit memory plugin variable takes precedence over both containers.

```sh
export T3CODE_PROJECT_MEMORY_PLUGIN=tracedecay/workspace
export T3CODE_CONVERSATION_SUMMARY_PLUGIN=tracedecay/workspace
```

These selections apply to every project on this server. They use the installed Node services directly. They need no separate planner build or TraceDecay MCP server. Each request is scoped to a project or thread. The planner receives statistics and positions. Fact bodies, messages, summaries and citations stay in T3.

- Memory selects the version 1 `t3/project-memory-plan` service for both automatic recall and scheduled curation. It takes precedence over both local container settings below. It does not enable curation.
- If the selected memory release also declares the version 1 project service `t3/project-memory-search`, it scores explicit fact search. T3 still finds and measures candidates with its local index and native kernel, and sends only `lexical`, `holographic`, `tokenOverlap`, `trust`, `temporalDecay` and `reinforcement` for each, in batches of up to 128. The service returns `{ scores }` in the same order, each from 0 to 1.5. T3 orders equal scores by recency and then ID, and saves the ranking so later pages and retries do not call the plugin. Releases without this service keep the built-in scoring.
- Summaries use the version 1 `t3/conversation-summary-plan` service for grouping sources and condensing existing summaries, and `t3/conversation-summary-retrieval` for scoring matches, budgeting source expansion and selecting groups for handoff. T3 still verifies access and evidence, runs generation when enabled and stores the results. Leave the plugin's separate summary workflow off when T3 is scheduling summaries.

Check a known query, expand its cited sources and repeat after restarting the host. The selected service must be available and return a valid plan. A stopped or incompatible release cannot switch a request to the built-in planner. To roll back, remove any environment override, turn off the corresponding switch and restart. Disabling a plugin keeps its saved choices. Removing it or replacing it from a different source clears them. These choices leave historical records in place and require no [offline export](fork-adoption.md).

## Use a local container for memory

Without an installed planner selection, the server uses its [default recall planner](../../apps/server/src/project/knowledge/recallPlanner.ts) unless the operator sets `T3CODE_PROJECT_MEMORY_PLAN` to the absolute path of a trusted local Module Federation Node container (`.cjs`). This runs code with the server's privileges. Keep the entire build in a directory controlled by the operator and outside project workspaces.

### Build the TraceDecay planner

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

If the selected planner cannot load, fails, times out, or returns an invalid plan, the turn continues with a `recall_failed` omission. T3 skips automatic recall for that turn without retrying with the built-in planner. Manually attached knowledge is independent.

Explicit search does not use the recall plan. When the selected installed release is stopped, or its search service has another version, fails, times out or returns invalid scores, the search fails with a scoring error and is not retried with the built-in scoring. If you disabled the plugin, enable it again or turn off **Memory search, recall and curation** in its settings, then restart the server or desktop app. Local containers do not change explicit search.

## Plan scheduled curation with TraceDecay

For a local container, build the TraceDecay planner above and set this variable before starting the server.

```sh
export T3CODE_PROJECT_MEMORY_CURATION_PLAN="$RECALL_DIR/remoteEntry.cjs"
```

Curation and recall can use the same container or run independently. The built-in planner only supports recall. Unset the curation variable and restart to restore the usual review order and selection. This setting does not enable scheduled curation by itself.

For `operation: "curation"`, each of up to 24 rows contains only `protected`, `verifiedSources`, `citedSources`, `helpful`, `unhelpful`, and `irrelevant`. T3 counts only source excerpts included in the review as verified. TraceDecay prioritizes negative feedback and withholds facts with missing evidence or more helpful than unhelpful votes.

Return the same permutation of index and eligibility pairs as for recall. Withheld facts remain protected context for the curator. If all facts are withheld, T3 advances the sweep without calling the model. A missing or failing planner, a five-second timeout, an invalid permutation or promotion of protected context defers the page for retry without advancing the cursor. The planner cannot retire a fact. T3 still checks the curator's decisions, revisions and sources before applying changes.
