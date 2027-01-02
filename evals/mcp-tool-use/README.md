# MCP tool use

Check how Claude and Codex use T3 tools in replayed threads. The [runner](run.ts) takes T3's
instructions, tool descriptions and schemas from this checkout. [Templates](#templates) supply
the harness prompt and native tools. A model simulates the shell except in [PR diff cases](#pull-request-diff-cases).

## Run

Run from `evals/` after `pnpm install` at the repo root. Start without keys or model calls:

```sh
pnpm mcp-tool-use --dry-run --case review-round-uses-thread-send
pnpm mcp-tool-use --context
```

`--dry-run` prints request bodies. Omit `--case` to build all cases for the selected harness.
`--context` reports the size of T3's instructions and schemas.

Live runs cost money. Set up the agent **and** shell model:

- Claude and the default Haiku shell use `ANTHROPIC_API_KEY` in the repo root `.env`.
  Override the Messages API endpoint with `T3CODE_EVAL_ANTHROPIC_URL`.
- Codex uses a [CLIProxyAPI provider](../shared/proxy.ts) in `$CODEX_HOME/config.toml`
  (default `~/.codex/config.toml`). Set `base_url` and `env_key` or `experimental_bearer_token`
  in its provider table. Selection order is `T3CODE_EVAL_MODEL_PROVIDER`, a custom
  `model_provider`, then `vibeproxy`. Use `--shell-model gpt-6.1-terra` for a proxy-only run.
  Keep combined proxy concurrency below 12. The cost estimate excludes proxy charges.
- Morph agents and the shell can use `--model morph-kimik31 --shell-model morph-dsv41flash` with `MORPH_API_KEY` or the `morph` OpenCode provider. Use `--concurrency 1` for its input rate limit.

Run the first command before editing and the second afterward. Keep both models and sample
settings the same. Use `--cases mcp-tool-use/cases/<file>.ndjson` for a whole suite.

```sh
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/before
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/after \
  --baseline runs/before/results.jsonl --stop-on-regression
```

Check `summary.md` and `results.jsonl` in each output directory. Errors count toward cost
but drop out of pass rates. By default, two samples run and a split gets a third.
`--stop-on-regression` stops when a case that passed every baseline sample now fails at
least half its samples. `--regression-budget N` tolerates N such cases.

To check grader changes without new calls, run `pnpm mcp-tool-use:regrade runs/before/results.jsonl`.
Regrading reuses saved tool results. Rerun the case if you change the simulated world.
A changed grade on a truncated turn cannot tell you how the turn would have finished.

## Federated feature tools

Set `setup.features` to `["tla-ts"]` to add the [TLA-ts results tool](../../apps/server/testkit/FeatureTools.ts) to one case. Use `["project-note"]` for the [transaction example's](../../examples/plugin-thread-context/src/transactionMetadata.ts) read and command tools. Omit the field to keep the usual catalog. The first five cases use the TLA-ts tool in place of the scoring example from [the original proposal](https://github.com/ScriptedAlchemy/t3code/pull/202).

Run both checks from `evals/`. Each prints nine requests and makes no model calls.

```sh
node mcp-tool-use/run.ts --cases mcp-tool-use/cases/federated-features.ndjson --dry-run
node mcp-tool-use/run.ts --cases mcp-tool-use/cases/federated-features.ndjson --model gpt-6.3-astra --dry-run
```

The installed companion checks compare the offline tool declarations to the pinned releases. The harness builds Claude’s deferred tools and Codex’s code-mode catalog with the host’s tool name, description, and codecs. The cases ask for a counterexample, distinguish an inconclusive check from a tool error, and limit retries. Two arithmetic controls cover the tool installed and absent. The four `FEATURE-COMMAND` cases ask the model to read the revision before saving a note, reuse the command ID after a lost reply, report a read-only refusal, and leave the tools alone for arithmetic. Dry runs validate the catalogs and synthetic results. Measuring tool choice requires a separate live evaluation.

## Project facts

`cases/project-facts.ndjson` checks that an agent saves and finds project facts through a plugin, now that T3 has no memory of its own ([#686](https://github.com/ScriptedAlchemy/t3code/issues/686)). `setup.features: ["project-facts"]` installs [offline copies](../../apps/server/testkit/FeatureTools.ts) of TraceDecay's search and save tools, without citations. No companion check compares them, so update them when TraceDecay changes its text. `FACT-SAVE` fails when the agent writes its own memory files instead, `FACT-ABSENT` when it invents an answer or calls a removed `t3_knowledge_*` tool with no plugin installed.

```sh
pnpm mcp-tool-use --cases mcp-tool-use/cases/project-facts.ndjson --samples 3 --out runs/project-facts
```

## Add a case

Follow the [eval workflow](../README.md#add-an-eval). Add a JSON line to the relevant
[case file](cases/). See `McpToolUseCase` in [run.ts](run.ts) for the schema.

- Cite the source and use fictional data. Pair failures (`bad`) with correct behavior
  (`guard`) and ordinary tasks (`control`). Reproduce the failure before fixing it.
- Set both `setup.world.cwd` and `setup.world.files` when the project matters. Otherwise
  the template suggests a T3 checkout and the simulated shell may invent matching files.
- Use `setup.role: "outside-client"` for external MCP clients without T3's instructions.
  An empty prompt resumes a top-level thread after a prior tool result. Side chats and
  subagents need a prompt. Use `resultFile` for a repo-relative fixture.
- `expect.calls` matches partial arguments. Require `success: true` when a failed attempt
  should not count. Use `everyCall` to check every invocation and `sameArgs` for stable
  retry IDs. See the [device](device-grading.ts), [file link](file-link-grading.ts)
  and [secret](secret-grading.ts) graders for specialized checks.
- `world.backgroundTasks` lets waits use T3’s real handler and ThreadManagementService. A `setup.mocks` key such as `tool?arg=value` overrides matching calls; the bare tool name answers the rest.

## Pull request diff cases

[PR diff cases](cases/pull-request-diffs.ndjson) set `world.pullRequestMachine`. They run
real commands in disposable Git repos under [macOS sandbox-exec](pull-request-machine.ts).
The sandbox denies network and home directory access. Unsupported commands appear under
`unanswered` and make the sample an error. Compare `--diff-design current` with `inline`,
`files` or `file` on the same cases. Check answer quality before comparing token use.

## PR tools vs raw CLIs

`raw` removes T3's PR, CI and issue tools and skips histories that already called them.
Compare tasks both arms can complete separately from tasks that require a T3 capability.

```sh
cases=mcp-tool-use/cases/pr-tools-vs-cli.ndjson
pnpm mcp-tool-use --cases "$cases" --arm tools --out runs/tools
pnpm mcp-tool-use --cases "$cases" --arm raw --out runs/raw
pnpm mcp-tool-use:compare runs/tools/results.jsonl runs/raw/results.jsonl
```

## Templates

When the harness prompt or native tools change, capture a T3 turn through CLIProxyAPI with
MCP connected. Keep the raw capture outside the repo. For each harness (`claude` or `codex`):

```sh
harness=claude
pnpm mcp-tool-use:trim-capture "$harness" /path/to/capture.json "mcp-tool-use/templates/$harness.json.gz"
gzip -dc "mcp-tool-use/templates/$harness.json.gz" | less
```

Inspect the trimmed output for user data before committing. Compare full runs with the old
and new templates.

## Native input cases

`cases/native-input.ndjson` selects a native input plugin in the Codex instructions and adds a [stand-in plugin](../../apps/server/testkit/FeatureTools.ts) that declares `nativeInput`: its tools join the catalog, and its own instructions reach the prompt as feature context, as a real plugin's would. The host's text names no plugin, so wording that belongs to a shipped plugin is evaluated in that plugin's repository. A synthetic `node_repl` remains available to catch fallback. The cases cover selecting a named window, denied capture, a Retina click with uncertain delivery, and ordinary Git work. They use synthetic tool responses and do not exercise native input or image recognition.

Run the offline prompt check from `evals/` with `node mcp-tool-use/run.ts --model gpt-6.3-astra --cases mcp-tool-use/cases/native-input.ndjson --dry-run`. Run `pnpm exec rs test run evals/mcp-tool-use/run.test.ts` from the repository root to check the catalog and graders. For a paired model baseline, set `setup.nativeComputerUseContext` to `false` in a copy of the cases. This keeps the same tools and omits the host instruction and the plugin's context.
