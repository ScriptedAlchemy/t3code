import { assert, it } from "effect-rstest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { checkOutput, isProviderCommand, outputRequestProblem } from "./runOutput.ts";

const open = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
const request = { text: "go", createdBy: "agent", creationSource: "mcp" } as const;
const closed = { ...open, additionalProperties: false };

it.effect("a closed schema turns down a key it does not name, and an open one keeps it", () =>
  Effect.gen(function* () {
    const extra = '{"verdict":"merge","note":"kept"}';
    assert.deepStrictEqual(yield* checkOutput(open, extra), Result.succeed(JSON.parse(extra)));
    const rejected = yield* checkOutput(closed, extra);
    assert.isTrue(Result.isFailure(rejected));
    assert.isTrue(Result.isSuccess(yield* checkOutput(closed, '{"verdict":"merge"}')));
  }),
);

it("a command its provider runs itself cannot be asked for a result", () => {
  const provenance = { createdBy: "user", creationSource: "web" } as const;
  for (const text of ["/compact", "/logout", "/goal Review the changes"]) {
    assert.include(outputRequestProblem(open, { ...provenance, text }) ?? "", "command");
    assert.isNull(outputRequestProblem(open, { text, createdBy: "agent", creationSource: "mcp" }));
    assert.isNull(
      outputRequestProblem(open, {
        ...provenance,
        text,
        senderThreadId: ThreadId.make("sender"),
      }),
    );
  }
  assert.isNull(outputRequestProblem(open, { ...provenance, text: "Review the changes" }));
});

it("treats only bare slash commands as provider commands", () => {
  const provenance = { createdBy: "user", creationSource: "web" } as const;
  assert.isTrue(isProviderCommand({ ...provenance, text: "  /COMPACT " }));
  assert.isTrue(isProviderCommand({ ...provenance, text: "\n/goal ship it" }));
  assert.isFalse(isProviderCommand({ ...provenance, text: "/compact", attachments: [{}] }));
  assert.isFalse(isProviderCommand({ ...provenance, text: "please /compact" }));
});

it.effect("rejects unguarded cyclic $ref schemas at admission and validation", () =>
  Effect.gen(function* () {
    const cycles = [
      { $defs: { A: { $ref: "#/$defs/A" } }, $ref: "#/$defs/A" },
      { $defs: { A: { $ref: "#/$defs/B" }, B: { $ref: "#/$defs/A" } }, $ref: "#/$defs/A" },
      { $defs: { A: { anyOf: [{ type: "string" }, { $ref: "#/$defs/A" }] } }, $ref: "#/$defs/A" },
      {
        $defs: { C: { $ref: "#/$defs/C" } },
        type: "object",
        properties: { nested: { $ref: "#/$defs/C" } },
      },
    ];
    for (const schema of cycles) {
      assert.strictEqual(
        outputRequestProblem(schema, request),
        "The output schema is not a usable JSON Schema.",
      );
      const checked = yield* checkOutput(schema, "{}");
      assert.deepStrictEqual(
        checked,
        Result.fail({ problem: "The output schema is not a usable JSON Schema." }),
      );
    }
  }),
);

it.effect("keeps guarded recursive and diamond $ref schemas usable", () =>
  Effect.gen(function* () {
    const tree = {
      $defs: {
        Node: {
          type: "object",
          properties: {
            v: { type: "number" },
            next: { anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] },
            children: { type: "array", items: { $ref: "#/$defs/Node" } },
          },
          required: ["v"],
        },
      },
      $ref: "#/$defs/Node",
    };
    const treeJson = '{"v":1,"next":{"v":2,"next":null},"children":[{"v":3}]}';
    assert.isNull(outputRequestProblem(tree, request));
    assert.deepStrictEqual(
      yield* checkOutput(tree, treeJson),
      Result.succeed(JSON.parse(treeJson)),
    );

    const diamond = {
      $defs: {
        Leaf: { type: "string" },
        Left: { type: "object", properties: { v: { $ref: "#/$defs/Leaf" } }, required: ["v"] },
        Right: { type: "object", properties: { v: { $ref: "#/$defs/Leaf" } }, required: ["v"] },
        Either: { anyOf: [{ $ref: "#/$defs/Leaf" }, { $ref: "#/$defs/Leaf" }] },
      },
      type: "object",
      properties: {
        l: { $ref: "#/$defs/Left" },
        r: { $ref: "#/$defs/Right" },
        e: { $ref: "#/$defs/Either" },
      },
      required: ["l", "r", "e"],
    };
    const diamondJson = '{"l":{"v":"a"},"r":{"v":"b"},"e":"c"}';
    assert.isNull(outputRequestProblem(diamond, request));
    assert.deepStrictEqual(
      yield* checkOutput(diamond, diamondJson),
      Result.succeed(JSON.parse(diamondJson)),
    );
  }),
);
