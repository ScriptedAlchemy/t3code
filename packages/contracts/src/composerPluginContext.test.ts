import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  ComposerContextRecord,
  OrchestrationMessageContext,
  PluginContextRecord,
} from "./composerContext.ts";

const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);
const isRecord = Schema.is(ComposerContextRecord);
const isPluginRecord = Schema.is(PluginContextRecord);

const envelope = {
  version: 1,
  kind: "plugin",
  contextId: "plugin-context",
  label: "Build log",
  pluginId: "example/build",
  codecId: "excerpt",
  schemaVersion: 1,
  required: true,
  scopePolicy: "block",
  scope: { environmentId: "environment-local", projectId: "project-a", threadId: null },
  sources: [{ sourceId: "build-1", sourceRevision: "sha-1" }],
  payload: { text: "build succeeded", nested: [null, true, { revision: 4 }] },
};

describe("plugin composer context wire envelope", () => {
  it("round trips bounded opaque payloads and prepared immutable source identity", () => {
    const context = {
      version: 1,
      records: [
        {
          ...envelope,
          prepared: {
            releaseId: "v1",
            text: "Build succeeded",
            sources: [{ sourceId: "build-a", sourceRevision: "sha-1" }],
          },
        },
        {
          version: 1,
          kind: "future-context",
          contextId: "future-a",
          label: "Future context",
          payload: { retained: [1, 2] },
        },
      ],
    };
    const decoded = decodeContext(JSON.parse(JSON.stringify(context)));
    expect(decoded).toEqual(context);
  });

  it.each([
    { schemaVersion: 0 },
    { required: "yes" },
    { scopePolicy: "silently-drop" },
    { pluginId: "unqualified" },
    { payload: { text: "x".repeat(64_001) } },
    { payload: { executable: () => "bad" } },
    { payload: { invalid: Number.NaN } },
    {
      prepared: {
        releaseId: "v1",
        text: "ok",
        sources: [{ sourceId: "source", sourceRevision: "" }],
      },
    },
  ])("rejects a malformed declared envelope instead of treating it as unknown: %j", (invalid) => {
    expect(isRecord({ ...envelope, ...invalid })).toBe(false);
  });

  it("rejects circular and oversized payloads without losing unknown future kinds", () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(isPluginRecord({ ...envelope, payload: circular })).toBe(false);
    expect(
      isRecord({
        version: 1,
        kind: "future-context",
        contextId: "unknown",
        label: "Retained",
        payload: { data: [1, "two"] },
      }),
    ).toBe(true);
  });
});
