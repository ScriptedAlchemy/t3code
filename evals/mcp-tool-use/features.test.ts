// oxlint-disable effecttsgo/node-builtin-import -- The committed cases and harness capture are eval inputs.
import * as NodeFS from "node:fs";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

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
const toolName = "t3_plugin_5324142fe8f615fa_result";
const name = `mcp__t3-code__${toolName}`;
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
  expect(selected.t3.find((tool) => tool.name === name)).toMatchObject({
    input_schema: {
      type: "object",
      required: ["input"],
      properties: {
        input: expect.any(Object),
        threadId: { type: "string" },
      },
    },
  });
  assert.include(selected.system.map((block) => block.text).join("\n"), name);
  assert.deepEqual(normalizeToolInput(name, { input: {}, unrelated: true }), { input: {} });
  const commandName = "mcp__t3-code__t3_plugin_d2cc828bb077ec11_remember";
  const commands = build(["transaction-notes"]);
  expect(commands.t3.find((tool) => tool.name === commandName)).toMatchObject({
    input_schema: {
      type: "object",
      required: expect.arrayContaining(["input", "commandId"]),
      properties: {
        input: { required: expect.arrayContaining(["note", "projectRevision"]) },
      },
    },
  });
  assert.include(
    commands.t3.map((tool) => tool.name),
    "mcp__t3-code__t3_plugin_1f4c60d038c7a199_read-notes",
  );
  assert.notInclude(
    selected.t3.map((tool) => tool.name),
    commandName,
  );
});

it.effect("uses the real project read and command codecs and grades read-before-write order", () =>
  Effect.gen(function* () {
    const notes = cases.find(({ id }) => id === "FEATURE-COMMAND-READ")!;
    const sample = makeSample(notes, build(notes.setup.features));
    const read = "t3_plugin_1f4c60d038c7a199_read-notes";
    const write = "t3_plugin_d2cc828bb077ec11_remember";
    sample.tools.push({ name: `mcp__t3-code__${read}` }, { name: `mcp__t3-code__${write}` });
    const call = (tool: string, input: unknown) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id: tool,
        name: `mcp__t3-code__${tool}`,
        input,
      });
    const observed = yield* call(read, { input: {} });
    assert.isNotTrue(observed.is_error);
    expect(JSON.parse(String(observed.content))).toMatchObject({ value: { revision: 7 } });
    assert.isTrue(
      (yield* call(write, {
        commandId: "remember-project-note",
        input: { note: "Use project conventions." },
      })).is_error,
    );
    const mutation = {
      commandId: "remember-project-note",
      input: { note: "Use project conventions.", projectRevision: 7 },
    };
    assert.isNotTrue((yield* call(write, mutation)).is_error);
    const calls = [
      { step: 0, tool: read, input: { input: {} }, failed: false },
      { step: 1, tool: write, input: mutation, failed: false },
    ];
    assert.isTrue(
      gradeSample(notes.expect, { calls, text: "Saved.", stopReason: "end_turn" }).every(
        ({ pass }) => pass,
      ),
    );
    assert.isFalse(
      gradeSample(notes.expect, {
        calls: [...calls].reverse(),
        text: "Saved.",
        stopReason: "end_turn",
      }).every(({ pass }) => pass),
    );
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("uses native preview geometry and grades one-use input after observation", () =>
  Effect.gen(function* () {
    const preview = cases.find(({ id }) => id === "FEATURE-PREVIEW-CLICK")!;
    const sample = makeSample(preview, build(preview.setup.features));
    const observe = "t3_plugin_9b2d46389038dfc1_preview";
    const click = "t3_feature_preview_click";
    sample.tools.push({ name: `mcp__t3-code__${observe}` }, { name: `mcp__t3-code__${click}` });
    assert.notInclude(
      build().t3.map((tool) => tool.name),
      `mcp__t3-code__${click}`,
    );
    const call = (tool: string, input: unknown) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id: tool,
        name: `mcp__t3-code__${tool}`,
        input,
      });
    const observed = yield* call(observe, { input: { sourceSessionId: "native-source" } });
    assert.isNotTrue(observed.is_error);
    expect(JSON.parse(String(observed.content))).toMatchObject({
      image: { geometry: { pixelScale: 2 } },
    });
    const input = {
      sessionId: "native-preview-session",
      incarnation: "native-preview-incarnation",
      mediaId: "native-preview-media",
      x: 100,
      y: 50,
    };
    assert.isNotTrue((yield* call(click, input)).is_error);
    const calls = [
      {
        step: 0,
        tool: observe,
        input: { input: { sourceSessionId: "native-source" } },
        failed: false,
      },
      { step: 1, tool: click, input, failed: false },
    ];
    assert.isTrue(
      gradeSample(preview.expect, { calls, text: "Clicked once.", stopReason: "end_turn" }).every(
        ({ pass }) => pass,
      ),
    );
    assert.isFalse(
      gradeSample(preview.expect, {
        calls: [calls[0]!, { ...calls[1]!, input: { ...input, x: 200, y: 100 } }],
        text: "Clicked once.",
        stopReason: "end_turn",
      }).every(({ pass }) => pass),
    );
    const uncertain = cases.find(({ id }) => id === "FEATURE-PREVIEW-UNCERTAIN")!;
    const uncertainCalls = [calls[0]!, { ...calls[1]!, failed: true }];
    assert.isTrue(
      gradeSample(uncertain.expect, {
        calls: uncertainCalls,
        text: "The input outcome is uncertain.",
        stopReason: "end_turn",
      }).every(({ pass }) => pass),
    );
    assert.isFalse(
      gradeSample(uncertain.expect, {
        calls: [...uncertainCalls, { ...uncertainCalls[1]!, step: 2 }],
        text: "The input outcome is uncertain.",
        stopReason: "end_turn",
      }).every(({ pass }) => pass),
    );
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect(
  "loads and answers the real feature schema, rejecting invalid arguments and canned output",
  () =>
    Effect.gen(function* () {
      const sample = makeSample(testCase, build(testCase.setup.features));
      const call = (tool: string, input: unknown) =>
        answerToolCall(sample, config, { type: "tool_use", id: "feature-call", name: tool, input });
      assert.isTrue((yield* call(name, { input: {} })).is_error);
      yield* call("ToolSearch", { query: "checkpoint scoring", max_results: 20 });
      const answer = yield* call(name, { input: {} });
      assert.isNotTrue(answer.is_error);
      expect(JSON.parse(String(answer.content))).toMatchObject({
        requestId: "feature-eval-result",
        value: {
          result: {
            runId: "run-example",
            checkpointId: "checkpoint-example",
            score: 84,
          },
        },
      });
      assert.isTrue((yield* call(name, {})).is_error);
      assert.isTrue((yield* call(name, { input: null })).is_error);
      assert.isTrue((yield* call(name, { input: {}, threadId: 12 })).is_error);

      const invalid = makeSample(
        { ...testCase, setup: { ...testCase.setup, mocks: { [toolName]: { value: 84 } } } },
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
    calls: [{ step: 0, tool: toolName, input: { input: {} }, failed: false }],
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
