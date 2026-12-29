# Evaluate a local decision model

Run this experiment on one reviewed MCP tool result. T3 no longer calls a decision
model while relaying live ACP responses. Setting `T3_INCOMING_DECISION` on the
server has no effect on its bridge.

Use an already running, trusted local GPU runtime that implements
[`POST /v1/systemone`](https://github.com/armbues/mlx-decision/blob/main/docs/SERVER.md).
Use the exact model identifier reported by the runtime. The device name
(`metal`, `mps` or `cuda`) records your choice and does not verify placement.
Use local weights and keep the runtime on the same machine.

From the repository root, supply a JSON file containing the MCP result object
with a `content` array. Omit the outer JSON-RPC envelope. Use synthetic or
redacted data suitable for sending to that runtime.

```sh
T3_INCOMING_DECISION='{"mode":"shadow","port":8009,"model":"your-loaded-model","device":"metal"}' \
  pnpm --dir evals incoming-decisions --input /path/to/result.json
```

The command sends one batch to `127.0.0.1`, refuses redirects and prints a
receipt without the tool text. It exits unsuccessfully if no decision was made.
Only plain text results between 256 bytes and 16 KiB with up to 32 blocks
qualify. Errors, structured results, annotations and mixed media are ineligible.
The response limit is 16 KiB and the time budget is one second.

The receipt records proposed choices (`keep`, `drop`, `abstain`), raw
probabilities and elapsed time. No choices change the supplied result. The
model has no task context. These numbers alone cannot establish pruning quality,
provider latency or prompt cache savings.

Run the transport and selection fixtures without a model from the repository root.

```sh
pnpm exec rs test run evals/incoming-decisions/IncomingDecisionShadow.test.ts
```
