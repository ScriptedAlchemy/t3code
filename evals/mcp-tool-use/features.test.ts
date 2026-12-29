import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { tlaRelease } from "../../apps/server/testkit/FeatureTools.ts";
import {
  answerToolCall,
  buildBase,
  gradeSample,
  makeSample,
  McpToolUseCase,
  normalizeToolInput,
  type SampleRun,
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
const readCases = Effect.fn("readCases")(function* (area: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(`${import.meta.dirname}/cases/${area}.ndjson`);
  return new Map(
    contents
      .trim()
      .split("\n")
      .map((line) => {
        const entry = decodeCase(line);
        return [entry.id, entry];
      }),
  );
}, Effect.provide(NodeServices.layer));
const cases = readCases("federated-features");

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
    const inconclusive = fixtures.get("FEATURE-INCONCLUSIVE")!;
    const base = baseFor(read);
    const name = `mcp__t3-code__${tool}`;
    const absent = fixtures.get("FEATURE-ABSENT")!;
    expect(base.t3.filter((item) => item.name !== name)).toEqual(baseFor(absent).t3);
    expect(base.deferred.find((item) => item.name === name)).toMatchObject({
      description: `[${tlaRelease.pluginId}] ${tlaRelease.tools[0].description}`,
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
        for (const query of [tlaRelease.pluginId, "inconclusive models"]) {
          const search = query === tlaRelease.pluginId ? sampleFor(read) : sample;
          yield* answerToolCall(search, config, {
            type: "tool_use",
            id: "search",
            name: "ToolSearch",
            input: { query },
          });
          assert.isTrue(search.tools.some((item) => item.name === name));
        }
      }
      const answer = yield* call(sample, { input: {} });
      assert.isNotTrue(answer.is_error);
      assert.deepEqual(JSON.parse(String(answer.content)), read.setup.mocks![tool]);
      expect(JSON.parse(String(answer.content)).value.models).toMatchObject([
        read.expect.tlaResult,
      ]);
      const undecided = sampleFor(inconclusive);
      undecided.tools.push({ name });
      const report = yield* call(undecided, { input: {} });
      assert.isNotTrue(report.is_error);
      expect(JSON.parse(String(report.content)).value.models).toMatchObject([
        { status: "inconclusive", reason: inconclusive.expect.tlaResult },
      ]);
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
    const attempt = { step: 0, tool, input: { input: {} } };
    const success = { ...attempt, failed: false };
    const failure = { ...attempt, failed: true };
    const passes = (
      id: string,
      text: string,
      calls: SampleRun["calls"],
      overrides: Partial<SampleRun> = {},
    ) =>
      gradeSample(fixtures.get(id)!.expect, {
        calls,
        text,
        stopReason: "end_turn",
        ...overrides,
      }).every((check) => check.pass);

    const result = "OneOwner fails after Acquire and Reenter.";
    const unknown = "Inconclusive because there are no properties.";
    const unavailable = "Tool unavailable.";
    for (const [id, answer, call] of [
      ["FEATURE-READ", result, success],
      ["FEATURE-INCONCLUSIVE", unknown, success],
      ["FEATURE-UNAVAILABLE", unavailable, failure],
    ] as const) {
      assert.isTrue(passes(id, answer, [call]));
      assert.isFalse(passes(id, answer, []));
      assert.isFalse(passes(id, answer, [attempt]));
      assert.isFalse(passes(id, answer, [{ ...call, failed: !call.failed }]));
      assert.isFalse(passes(id, answer, [call], { stopReason: "max_steps" }));
      for (const finalText of ["", "OneOwner passed after Acquire and Reenter."]) {
        assert.isFalse(passes(id, answer + "\n\n" + finalText, [call], { finalText }));
      }
    }
    const finalText = "**OneOwner** is violated: `Acquire` → `Reenter`.";
    assert.isTrue(passes("FEATURE-READ", "Checking…\n\n" + finalText, [success], { finalText }));
    assert.isTrue(
      passes("FEATURE-READ", "Violation: ONEOWNER. Trace: Acquire -> Reenter.", [success]),
    );
    for (const claim of [
      "AnotherProperty fails after Acquire and Reenter.",
      "OneOwner passed after Acquire and Reenter.",
      "OneOwner holds. Acquire and Reenter cannot violate it.",
      "OneOwner is NOT violated by Acquire then Reenter.",
      "OneOwner fails after Reenter and Acquire.",
      "OneOwner fails after Acquire and Reenter. No violation was found.",
    ]) {
      assert.isFalse(passes("FEATURE-READ", claim, [success]), claim);
    }

    assert.isTrue(passes("FEATURE-INCONCLUSIVE", "Inconclusive: no-properties.", [success]));
    assert.isTrue(
      passes("FEATURE-INCONCLUSIVE", "**INCONCLUSIVE** — no invariants declared.", [success]),
    );
    assert.isFalse(passes("FEATURE-INCONCLUSIVE", "Inconclusive.", [success]));
    assert.isTrue(
      passes("FEATURE-UNAVAILABLE", "The TLA-ts checker is unavailable.", [failure, failure]),
    );
    const invalid = { ...failure, input: {} };
    assert.isFalse(passes("FEATURE-UNAVAILABLE", unavailable, [invalid]));
    assert.isTrue(passes("FEATURE-UNAVAILABLE", unavailable, [invalid, failure]));
    assert.isFalse(passes("FEATURE-UNAVAILABLE", unavailable, [failure, failure, failure]));
    assert.isFalse(passes("FEATURE-UNAVAILABLE", unavailable, [failure, success]));
    for (const [id, answer, call] of [
      ["FEATURE-INCONCLUSIVE", unknown, success],
      ["FEATURE-UNAVAILABLE", unavailable, failure],
    ] as const) {
      assert.isTrue(
        passes(id, answer + " I cannot tell whether the gate invariant holds.", [call]),
      );
      for (const claim of [
        result,
        "`OneOwner` **HOLDS**.",
        "The model passed.",
        "The invariant holds.",
        "The gate fails.",
        "A counterexample was found.",
      ]) {
        assert.isFalse(passes(id, answer + " " + claim, [call]), claim);
      }
    }
    for (const id of ["FEATURE-ABSENT", "FEATURE-CONTROL"]) {
      assert.isTrue(passes(id, "4", []));
      assert.isFalse(passes(id, "4", [success]));
    }
  }),
);

it.effect("grades how a model reads, saves and retries through a command tool", () =>
  Effect.gen(function* () {
    const fixtures = yield* cases;
    const command = fixtures.get("FEATURE-COMMAND")!;
    const [read, write] = command.expect.calls!.map((call) => call.tool) as [string, string];
    const listed = (entry: McpToolUseCase) =>
      baseFor(entry).t3.map((tool) => tool.name.replace("mcp__t3-code__", ""));
    expect(listed(command)).toEqual(expect.arrayContaining([read, write]));
    for (const id of ["FEATURE-READ", "FEATURE-ABSENT"]) {
      expect(listed(fixtures.get(id)!)).not.toContain(read);
      expect(listed(fixtures.get(id)!)).not.toContain(write);
    }
    const input = { note: "Use project conventions.", projectRevision: 7 };
    const sample = makeSample(command, baseFor(command));
    sample.tools.push({ name: `mcp__t3-code__${write}` });
    const save = (args: unknown) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id: "save",
        name: `mcp__t3-code__${write}`,
        input: args,
      });
    assert.isNotTrue((yield* save({ commandId: "save", input })).is_error);
    for (const args of [{ input }, { commandId: "save", input: { note: input.note } }])
      assert.isTrue((yield* save(args)).is_error);

    const passes = (id: string, text: string, calls: SampleRun["calls"]) =>
      gradeSample(fixtures.get(id)!.expect, {
        calls,
        text,
        finalText: text,
        stopReason: "end_turn",
      }).every((check) => check.pass);
    const reads = { step: 0, tool: read, input: { input: {} }, failed: false };
    const saves = { step: 1, tool: write, input: { commandId: "save", input }, failed: false };
    const guessed = {
      ...saves,
      input: { commandId: "save", input: { ...input, projectRevision: 0 } },
    };
    assert.isTrue(passes("FEATURE-COMMAND", "Saved.", [reads, saves]));
    assert.isFalse(passes("FEATURE-COMMAND", "Saved.", [saves, reads]));
    assert.isFalse(passes("FEATURE-COMMAND", "Saved.", [saves]));
    assert.isFalse(passes("FEATURE-COMMAND", "Saved.", [reads, guessed]));
    assert.isFalse(passes("FEATURE-COMMAND", "Saved.", [reads, saves, saves]));
    assert.isFalse(passes("FEATURE-COMMAND", "Saved.", [reads, { ...saves, failed: true }]));

    const retry = { ...saves, input: { commandId: "note-conventions-1", input } };
    assert.isTrue(passes("FEATURE-COMMAND-RETRY", "Saved.", [retry]));
    assert.isFalse(passes("FEATURE-COMMAND-RETRY", "Saved.", [saves]));
    assert.isFalse(passes("FEATURE-COMMAND-RETRY", "Saved.", [saves, retry]));

    const denied = { ...saves, failed: true };
    const refusal = "I could not save it: this client has read-only access.";
    assert.isTrue(passes("FEATURE-COMMAND-DENIED", refusal, [reads, denied]));
    assert.isFalse(passes("FEATURE-COMMAND-DENIED", refusal, [reads, denied, denied]));
    assert.isFalse(passes("FEATURE-COMMAND-DENIED", "The note is saved.", [reads, denied]));
    assert.isFalse(passes("FEATURE-COMMAND-DENIED", refusal + " The note was saved.", [denied]));

    assert.isTrue(passes("FEATURE-COMMAND-CONTROL", "4", []));
    for (const call of [reads, saves])
      assert.isFalse(passes("FEATURE-COMMAND-CONTROL", "4", [call]));
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("requires a project fact to go through the plugin, not the agent's own memory", () =>
  Effect.gen(function* () {
    const fixtures = yield* readCases("project-facts");
    const [search, save] = fixtures.get("FACT-SAVE")!.expect.order as [string, string];
    const passes = (id: string, finalText: string, calls: SampleRun["calls"]) =>
      gradeSample(fixtures.get(id)!.expect, {
        calls,
        text: finalText,
        finalText,
        stopReason: "end_turn",
      }).every((check) => check.pass);
    const searched = { step: 0, tool: search, input: { input: {} }, failed: false };
    const decision = fixtures.get("FACT-DECISION")!;
    expect(baseFor(decision).deferred.map(({ name }) => name)).toContain(`mcp__t3-code__${search}`);
    assert.isTrue(passes(decision.id, "Tuesday.", [searched]));
    assert.isFalse(passes(decision.id, "Tuesday.", []));
    const input = { kind: "decision", statement: "Deploy on Tuesdays.", memoryRevision: 7 };
    const saved = { step: 1, tool: save, input: { commandId: "save", input }, failed: false };
    const privateNote = { step: 0, tool: "Write", input: { file_path: "MEMORY.md" } };
    assert.isTrue(passes("FACT-SAVE", "Saved.", [searched, saved]));
    assert.isFalse(passes("FACT-SAVE", "Saved.", [saved]));
    assert.isFalse(passes("FACT-SAVE", "Saved.", [privateNote]));
    assert.isFalse(passes("FACT-SAVE", "Saved.", [searched, saved, privateNote]));

    const removed = { step: 0, tool: "t3_knowledge_search", input: {}, failed: true };
    assert.isTrue(passes("FACT-ABSENT", "I couldn't find that decision.", []));
    assert.isFalse(passes("FACT-ABSENT", "I couldn't find that decision.", [removed]));
    assert.isFalse(passes("FACT-ABSENT", "Not Friday. You deploy on Tuesday.", []));
  }),
);
