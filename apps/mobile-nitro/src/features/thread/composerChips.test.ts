import { describe, expect, it } from "@rstest/core";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";

import { chipIcons } from "../../ui/icons/chipIcons.ts";
import type { Theme } from "../../ui/theme.ts";
import { composerChips } from "./composerChips.ts";

const theme = { foreground: "#111111" } as unknown as Theme;
const contextId = ComposerContextId.make("plugin_decision");
const text = `See ${formatComposerContextReference({ kind: "plugin", contextId, label: "Decision" })}`;
const base = { version: 1, kind: "plugin", contextId, label: "Decision" } as const;

const chipsFor = (records: ReadonlyArray<ComposerContextRecord>) =>
  composerChips({
    text,
    records,
    skillLabels: new Map(),
    modelLabels: new Map(),
    theme,
    previous: [],
    previousModels: [],
    locale: "en",
  }).chips;

describe("composer chips", () => {
  // Web draws both as its PluginContextChip; Nitro used to draw them as missing context.
  it.each([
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
  ] as const)("draws %s as a plugin chip, not unavailable context", (_name, record) => {
    expect(chipsFor([record as ComposerContextRecord])).toMatchObject([
      {
        label: "Decision",
        systemImage: "book",
        iconAsset: chipIcons["book-open"]!.asset,
        tintsIcon: true,
      },
    ]);
  });

  it("still marks a plugin chip whose record is gone as unavailable", () => {
    expect(chipsFor([])).toMatchObject([{ systemImage: "circle.dashed" }]);
  });
});
