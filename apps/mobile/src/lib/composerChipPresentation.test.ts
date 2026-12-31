import { describe, expect, it } from "@rstest/core";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { formatComposerContextHref } from "@t3tools/shared/composerContextReferences";

import {
  contextChipIcon,
  contextReferenceChipPresentation,
  UNAVAILABLE_CONTEXT_CHIP_PRESENTATION,
} from "./composerChipPresentation";
import { enrichedContextLinkPresentation } from "./enrichedLinkPresentation";

const contextId = ComposerContextId.make("plugin_decision");
const base = { version: 1, kind: "plugin", contextId, label: "Decision" } as const;
const pluginRecords: ReadonlyArray<readonly [string, ComposerContextRecord]> = [
  [
    "a plugin codec's record",
    {
      ...base,
      pluginId: "example/plugin",
      codecId: "citation",
      schemaVersion: 1,
      required: true,
      scope: { environmentId: EnvironmentId.make("env"), projectId: null, threadId: null },
      scopePolicy: "block",
      sources: [],
      payload: "private reference",
    },
  ],
  ["a sent plugin receipt", { ...base, payload: { prepared: { text: "Use the cache." } } }],
];

describe("composer chip presentation", () => {
  // Web draws both as its PluginContextChip; mobile used to draw them as missing context.
  it.each(pluginRecords)("draws %s with the plugin glyph", (_name, record) => {
    const presentation = contextReferenceChipPresentation("plugin", record);
    expect(contextChipIcon(presentation, "")).toEqual({ kind: "chip", name: "book-open" });
    expect(
      enrichedContextLinkPresentation(formatComposerContextHref("plugin", contextId), [record])
        ?.icon,
    ).toEqual({ kind: "chip", name: "book-open" });
  });

  it("keeps the missing look for a reference whose record is gone", () => {
    expect(contextReferenceChipPresentation("plugin", undefined)).toBe(
      UNAVAILABLE_CONTEXT_CHIP_PRESENTATION,
    );
    expect(
      enrichedContextLinkPresentation(formatComposerContextHref("plugin", contextId), [])?.icon,
    ).toEqual({ kind: "chip", name: "circle-dashed" });
  });
});
