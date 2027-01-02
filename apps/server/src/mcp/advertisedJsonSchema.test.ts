import { expect, it } from "effect-rstest";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import * as AgentRequests from "./AgentRequests.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.t3_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

const advertisedOptions = (
  tool: Parameters<typeof advertisedJsonSchema>[0],
  path: ReadonlyArray<string>,
) => {
  let node: unknown = advertisedJsonSchema(tool);
  for (const key of path) {
    node =
      typeof node === "object" && node !== null && "properties" in node
        ? (node as { properties?: Record<string, unknown> }).properties?.[key]
        : undefined;
  }
  return node;
};

const optionObjectMap = {
  type: "object",
  additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
};

it("advertises target.options and modelSelection.options as an object map, not an array-or-object union", () => {
  const delegate = advertisedOptions(OrchestratorToolkit.tools.delegate_task, [
    "target",
    "options",
  ]);
  expect(delegate).toEqual({
    description:
      "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    ...optionObjectMap,
  });
  expect(delegate).not.toHaveProperty("anyOf");

  for (const tool of [
    ProjectToolkit.tools.t3_thread_launch,
    ThreadToolkit.tools.t3_thread_configure,
  ]) {
    const options = advertisedOptions(tool, ["modelSelection", "options"]);
    expect(options, tool.name).toMatchObject({ type: "object" });
    expect(options, tool.name).not.toHaveProperty("anyOf");
    expect(options, tool.name).not.toHaveProperty("items");
  }
});

it("advertises instanceId as a required string wherever an agent picks a model", () => {
  for (const [tool, key] of [
    [ProjectToolkit.tools.t3_thread_launch, "modelSelection"],
    [ThreadToolkit.tools.t3_thread_configure, "modelSelection"],
    [ProjectToolkit.tools.t3_project_create, "defaultModelSelection"],
    [ProjectToolkit.tools.t3_project_update, "defaultModelSelection"],
  ] as const) {
    const selection = advertisedOptions(tool, [key]);
    expect(selection, tool.name).toMatchObject({
      properties: { instanceId: { type: "string" }, model: { type: "string" } },
      required: ["instanceId", "model"],
    });
    expect(selection, tool.name).not.toHaveProperty("properties.provider");

    const fields: Record<string, Schema.Codec<unknown, unknown>> = tool.parametersSchema.fields;
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(fields[key]!));
    expect(decode({ provider: "codex", model: "gpt-6-astra" }), tool.name).toEqual({
      instanceId: "codex",
      model: "gpt-6-astra",
    });
  }
});

it("advertises replay results without loosening normal output schemas", () => {
  const schema = {
    type: "object",
    properties: {
      threadId: { type: "string" },
      messageId: { type: "string" },
      runId: { type: "string" },
      delivery: { type: "string" },
    },
    required: ["threadId", "messageId", "runId", "delivery"],
  };
  expect(AgentRequests.advertisedOutput("t3_theme_set", schema)).toEqual(schema);
  const advertised = AgentRequests.advertisedOutput("t3_thread_send", schema) as {
    properties: Record<string, unknown>;
    anyOf: ReadonlyArray<{
      required: ReadonlyArray<string>;
      properties?: Record<string, unknown>;
    }>;
  };
  expect(advertised.properties.replay).toEqual({ type: "string" });
  expect(advertised.anyOf).toEqual([
    { required: ["threadId", "messageId", "runId", "delivery"] },
    { required: ["replay", "threadId", "messageId", "runId", "delivery"] },
  ]);
  expect(advertised.anyOf[0]).not.toHaveProperty("properties");
  expect(advertised.anyOf[1]).not.toHaveProperty("properties");

  const batchSchema = {
    type: "object",
    properties: {
      threads: {
        type: "array",
        items: {
          type: "object",
          required: ["threadId", "link", "runId", "status", "title"],
          properties: {
            threadId: { type: "string" },
            link: { type: "string" },
            runId: { type: ["string", "null"] },
            status: { type: "string" },
            title: { type: "string" },
          },
        },
      },
    },
    required: ["threads"],
  };
  const batch = AgentRequests.advertisedOutput("create_threads", batchSchema) as {
    properties: Record<string, unknown>;
    anyOf: ReadonlyArray<{ required: ReadonlyArray<string>; properties: Record<string, unknown> }>;
  };
  expect(batch.anyOf[0]).toEqual({ required: ["threads"], properties: batchSchema.properties });
  expect(batch.anyOf[1]).toEqual({
    required: ["replay", "threads"],
    properties: {
      threads: {
        type: "array",
        items: {
          type: "object",
          required: ["threadId", "runId"],
          properties: { threadId: { type: "string" }, runId: { type: ["string", "null"] } },
        },
      },
    },
  });
  expect(batch.properties.replay).toEqual({ type: "string" });
  expect(batch.properties.threads).toEqual({ type: "array" });
});

it("tells agents which attachment ids t3_thread_launch accepts", () => {
  expect(advertisedOptions(ProjectToolkit.tools.t3_thread_launch, ["attachments"])).toMatchObject({
    description: expect.stringContaining("t3_attachment_prepare_upload"),
  });
});

it("advertises null for t3_queue beforeRunId, which moves a queued message to the end", () => {
  const schema = advertisedJsonSchema(ThreadToolkit.tools.t3_queue) as {
    properties: Record<string, unknown>;
  };
  expect(schema.properties.beforeRunId).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
});

it("advertises null for the nested model selection ids t3_thread_import accepts as null", () => {
  expect(
    advertisedOptions(ProjectToolkit.tools.t3_thread_import, ["modelSelection"]),
  ).toMatchObject({
    properties: {
      provider: { anyOf: [{ type: "string" }, { type: "null" }] },
      instanceId: { anyOf: [{ type: "string" }, { type: "null" }] },
      model: { type: "string" },
    },
    required: ["model"],
  });
});
