import { ComposerContextId, EnvironmentId, type PluginContextRecord } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";
import { composerContextSendBlockReason } from "./composerContext";

const record: PluginContextRecord = {
  version: 1,
  kind: "plugin",
  contextId: ComposerContextId.make("plugin-item"),
  label: "Preserved context",
  pluginId: "example/context",
  codecId: "excerpt",
  schemaVersion: 1,
  required: true,
  scope: { environmentId: EnvironmentId.make("environment-a"), projectId: null, threadId: null },
  scopePolicy: "retain",
  sources: [{ sourceId: "build-1", sourceRevision: "sha-1" }],
  payload: { text: "Retained opaque input" },
};

describe("native composer context admission", () => {
  it("keeps required context gated without an installed native codec, even with a prior saved preview", () => {
    for (const value of [
      record,
      { ...record, prepared: { releaseId: "v1", text: "Previous send", sources: [] } },
    ]) {
      expect(composerContextSendBlockReason({ version: 1, records: [value] })).toContain(
        "unavailable on this device",
      );
      expect(value.payload).toEqual({ text: "Retained opaque input" });
    }
  });

  it("allows optional preserved envelopes but rejects a plugin reference whose payload is missing", () => {
    expect(
      composerContextSendBlockReason({ version: 1, records: [{ ...record, required: false }] }),
    ).toBeNull();
    expect(
      composerContextSendBlockReason(undefined, formatComposerContextReference(record)),
    ).toContain("context item is unavailable");
    expect(composerContextSendBlockReason(undefined, "Ordinary text")).toBeNull();
  });
});
