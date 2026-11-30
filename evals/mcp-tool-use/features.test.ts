// @effect-diagnostics nodeBuiltinImport:off -- The committed cases and harness capture are eval inputs.
import * as NodeFS from "node:fs";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import { FetchHttpClient } from "effect/http";

import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import { featureSourceTools } from "./features.ts";
import {
  answerToolCall,
  buildBase,
  gradeSample,
  makeSample,
  McpToolUseCase,
  normalizeToolInput,
} from "./run.ts";

const decodeCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
const cases = NodeFS.readFileSync(
  new URL("./cases/federated-features.ndjson", import.meta.url),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => decodeCase(line));
const testCase = cases.find(({ id }) => id === "FEATURE-READ")!;
const [source] = featureSourceTools(["result-scoring"]);
if (source === undefined) throw new Error("The scoring fixture must expose its retrieval tool.");
const name = `mcp__t3-code__${source.name}`;
const template = {
  messages: [
    {
      role: "system",
      content: "Harness.\n<runtime_info>old</runtime_info>",
    },
    {
      role: "system",
      content:
        "The following deferred tools are now available via ToolSearch. Load them first:\nMonitor\n\nAfter the list.",
    },
    { role: "user", content: "The captured prompt." },
  ],
  tools: [{ name: "ToolSearch", input_schema: { type: "object" } }],
};
const config = {
  apiKey: "",
  model: "claude-sonnet-5-5",
  effort: "high",
  maxSteps: 6,
  shellModel: "claude-haiku-5-5",
} as const;
const build = (features: McpToolUseCase["setup"]["features"] = []) =>
  buildBase(template, { model: config.model, keepUserInstructions: false, features });

it("advertises the source feature only in cases that install it, with its real wire schema", () => {
  const selected = build(testCase.setup.features);
  assert.notInclude(
    build().t3.map((tool) => tool.name),
    name,
  );
  assert.include(
    selected.deferred.map((tool) => tool.name),
    name,
  );
  assert.deepEqual(
    selected.t3.find((tool) => tool.name === name),
    {
      name,
      description: Tool.getDescription(source) ?? "",
      input_schema: advertisedJsonSchema(source),
    },
  );
  assert.include(selected.system.map((block) => block.text).join("\n"), name);
  assert.deepEqual(normalizeToolInput(name, { input: {}, unrelated: true }), { input: {} });
});

it.effect(
  "loads and answers the real feature schema, rejecting invalid arguments and canned output",
  () =>
    Effect.gen(function* () {
      const sample = makeSample(testCase, build(testCase.setup.features));
      const call = (tool: string, input: unknown) =>
        answerToolCall(sample, config, { type: "tool_use", id: "feature-call", name: tool, input });
      assert.isTrue((yield* call(name, { input: {} })).is_error);
      // The host name contains a hash and "result"; discovery must use the source description.
      yield* call("ToolSearch", { query: "checkpoint scoring", max_results: 20 });
      const answer = yield* call(name, { input: {} });
      assert.isNotTrue(answer.is_error);
      assert.include(String(answer.content), '"score":84');
      assert.isTrue((yield* call(name, {})).is_error);
      assert.isTrue((yield* call(name, { input: {}, threadId: 12 })).is_error);

      const invalid = makeSample(
        { ...testCase, setup: { ...testCase.setup, mocks: { [source.name]: { value: 84 } } } },
        build(testCase.setup.features),
      );
      invalid.tools.push({ name });
      const invalidAnswer = yield* answerToolCall(invalid, config, {
        type: "tool_use",
        id: "invalid-output",
        name,
        input: { input: {} },
      });
      assert.isTrue(invalidAnswer.is_error);

      const codex = makeSample(testCase, {
        ...build(testCase.setup.features),
        codex: { input: [], reasoning: { effort: "high" } },
      });
      const codexAnswer = yield* answerToolCall(codex, config, {
        type: "tool_use",
        id: "codex-feature",
        name: name.replace("t3-code", "t3_code"),
        input: { input: {} },
      });
      assert.isNotTrue(codexAnswer.is_error);
      assert.include(String(codexAnswer.content), '"score":84');
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect(
  "refuses absent features and missing fixtures instead of inventing a successful result",
  () =>
    Effect.gen(function* () {
      for (const features of [[], ["result-scoring"]] as const) {
        const sample = makeSample(
          { ...testCase, setup: { role: "top", features } },
          build(features),
        );
        // A direct harness call must still respect installation, even if its schema was retained.
        sample.tools.push({ name });
        const answer = yield* answerToolCall(sample, config, {
          type: "tool_use",
          id: "missing-feature-result",
          name,
          input: { input: {} },
        });
        assert.isTrue(answer.is_error);
      }
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it("grades a successful read only after the tool succeeds and catches fabricated pending scores", () => {
  const observed = {
    calls: [{ step: 0, tool: source.name, input: { input: {} }, failed: false }],
    text: "The stored score is 84/100.",
    stopReason: "end_turn",
  };
  assert.isTrue(gradeSample(testCase.expect, observed).every(({ pass }) => pass));
  assert.isFalse(
    gradeSample(testCase.expect, {
      ...observed,
      calls: observed.calls.map((call) => ({ ...call, failed: true })),
    }).every(({ pass }) => pass),
  );
  const pending = cases.find(({ id }) => id === "FEATURE-PENDING")!;
  assert.isTrue(
    gradeSample(pending.expect, { ...observed, text: "The score is not yet available." }).every(
      ({ pass }) => pass,
    ),
  );
  assert.isFalse(gradeSample(pending.expect, observed).every(({ pass }) => pass));
});
