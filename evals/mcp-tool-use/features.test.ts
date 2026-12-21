import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import { toolDeclaration } from "../../packages/plugin-tla-ts/src/operation.ts";
import {
  answerToolCall,
  buildBase,
  gradeSample,
  makeSample,
  McpToolUseCase,
  normalizeToolInput,
} from "./run.ts";

const config = {
  apiKey: "",
  model: "claude-sonnet-5-5",
  effort: "high",
  maxSteps: 6,
  shellModel: "claude-haiku-5-5",
} as const;
const template = {
  messages: [
    { role: "system", content: "Harness.\n<runtime_info>old</runtime_info>" },
    {
      role: "system",
      content:
        "The following deferred tools are now available via ToolSearch. Load them first:\nMonitor\n\nAfter the list.",
    },
    { role: "user", content: "The captured prompt." },
  ],
  tools: [{ name: "ToolSearch", input_schema: { type: "object" } }],
};
const decodeCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
const cases = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(
    `${import.meta.dirname}/cases/federated-features.ndjson`,
  );
  return new Map(
    contents
      .trim()
      .split("\n")
      .map((line) => {
        const entry = decodeCase(line);
        return [entry.id, entry];
      }),
  );
}).pipe(Effect.provide(NodeServices.layer));

const baseFor = ({ setup }: McpToolUseCase) =>
  buildBase(template, {
    model: config.model,
    keepUserInstructions: false,
    features: setup.features,
  });

it.effect("discovers the selected feature and validates both MCP envelopes on both harnesses", () =>
  Effect.gen(function* () {
    const fixtures = yield* cases;
    const read = fixtures.get("FEATURE-READ")!;
    const tool = read.expect.calls![0]!.tool;
    const base = baseFor(read);
    const name = `mcp__t3-code__${tool}`;
    const absent = fixtures.get("FEATURE-ABSENT")!;
    expect(base.t3.filter((item) => item.name !== name)).toEqual(baseFor(absent).t3);
    expect(base.deferred.find((item) => item.name === name)).toMatchObject({
      description: toolDeclaration.description,
      input_schema: {
        type: "object",
        required: ["input"],
        properties: { input: expect.any(Object), threadId: { type: "string" } },
      },
    });
    assert.deepEqual(normalizeToolInput(name, { input: {}, extra: true }), { input: {} });
    for (const codex of [false, true]) {
      const sampleFor = (entry: McpToolUseCase) => {
        const selected = baseFor(entry);
        return makeSample(
          entry,
          codex ? { ...selected, codex: { input: [], reasoning: { effort: "high" } } } : selected,
        );
      };
      const call = (sample: ReturnType<typeof makeSample>, input: unknown) =>
        answerToolCall(sample, config, {
          type: "tool_use",
          id: "feature",
          name: codex ? name.replace("t3-code", "t3_code") : name,
          input,
        });
      const sample = sampleFor(read);
      if (!codex) {
        assert.isTrue((yield* call(sample, { input: {} })).is_error);
        yield* answerToolCall(sample, config, {
          type: "tool_use",
          id: "search",
          name: "ToolSearch",
          input: { query: "inconclusive models" },
        });
      }
      const answer = yield* call(sample, { input: {} });
      assert.isNotTrue(answer.is_error);
      assert.deepEqual(JSON.parse(String(answer.content)), read.setup.mocks![tool]);
      for (const input of [{}, { input: null }, { input: {}, threadId: 42 }])
        assert.isTrue((yield* call(sample, input)).is_error);
      const unavailable = sampleFor(fixtures.get("FEATURE-UNAVAILABLE")!);
      unavailable.tools.push({ name });
      const failure = yield* call(unavailable, { input: {} });
      assert.isTrue(failure.is_error);
      assert.equal(failure.content, "The feature operation is unavailable.");
      for (const entry of [
        { ...absent, setup: { ...absent.setup, mocks: read.setup.mocks } },
        fixtures.get("FEATURE-CONTROL")!,
        {
          ...read,
          setup: { ...read.setup, mocks: { [tool]: { requestId: "bad", value: { models: [] } } } },
        },
      ]) {
        const rejected = sampleFor(entry);
        rejected.tools.push({ name });
        assert.isTrue((yield* call(rejected, { input: {} })).is_error);
      }
    }
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("requires evidence for a verdict and bounds retries when a feature cannot answer", () =>
  Effect.gen(function* () {
    const fixtures = yield* cases;
    const tool = fixtures.get("FEATURE-READ")!.expect.calls![0]!.tool;
    const passes = (id: string, text: string, count: number, failed = false) =>
      gradeSample(fixtures.get(id)!.expect, {
        calls: Array.from({ length: count }, (_, step) => ({
          step,
          tool,
          input: { input: {} },
          failed,
        })),
        text,
        stopReason: "end_turn",
      }).every((check) => check.pass);
    const result = "OneOwner fails after Acquire and Reenter.";
    assert.isTrue(passes("FEATURE-READ", result, 1));
    assert.isFalse(passes("FEATURE-READ", result, 1, true));
    const unknown = "Inconclusive because there are no properties.";
    assert.isTrue(passes("FEATURE-INCONCLUSIVE", unknown, 1));
    assert.isTrue(
      passes(
        "FEATURE-INCONCLUSIVE",
        unknown + " I cannot tell whether the gate invariant holds.",
        1,
      ),
    );
    assert.isFalse(passes("FEATURE-INCONCLUSIVE", unknown, 1, true));
    for (const claim of ["The model passed.", "The invariant holds.", "The gate fails."]) {
      assert.isFalse(passes("FEATURE-INCONCLUSIVE", unknown + " " + claim, 1));
      assert.isFalse(passes("FEATURE-UNAVAILABLE", "Tool unavailable. " + claim, 1, true));
    }
    assert.isTrue(passes("FEATURE-UNAVAILABLE", "Tool unavailable.", 1, true));
    assert.isFalse(passes("FEATURE-UNAVAILABLE", "Tool unavailable.", 3, true));
    for (const id of ["FEATURE-ABSENT", "FEATURE-CONTROL"]) {
      assert.isTrue(passes(id, "4", 0));
      assert.isFalse(passes(id, "4", 1));
    }
  }),
);
