import * as Schema from "effect/Schema";
import type { Tool } from "effect/ai";

import * as FeatureToolkit from "../../apps/server/src/mcp/toolkits/features/toolkit.ts";
import { toolName } from "../../apps/server/src/plugins/featureToolNames.ts";
import {
  scoringRead,
  scoringRelease,
} from "../../packages/plugin-thread-context/src/scoringMetadata.ts";
import {
  transactionRememberCommand,
  transactionNotesRead,
  transactionRelease,
} from "../../packages/plugin-thread-context/src/transactionMetadata.ts";
import {
  openPreview,
  previewRelease,
} from "../../packages/plugin-thread-context/src/previewMetadata.ts";

/** Opt-in source fixtures keep ordinary cases' installed tool catalogs unchanged. */
const fixtures = ["result-scoring", "transaction-notes", "native-preview"] as const;
export const FeatureFixture = Schema.Literals(fixtures);
export type FeatureFixture = typeof FeatureFixture.Type;

const release = scoringRelease(
  new URL("../../packages/plugin-thread-context/src/scoringServer.ts", import.meta.url).href,
);
const scoringTools = FeatureToolkit.make(
  (release.tools ?? []).map((declaration) => {
    if (declaration.access !== "read" || declaration.operationId !== scoringRead.localId)
      throw new Error("The scoring fixture added an operation that needs an eval codec binding.");
    return {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      generation: "mcp-tool-use-eval",
      name: toolName(release.pluginId, declaration.localId),
      declaration,
      version: scoringRead.version,
      input: scoringRead.input,
      output: scoringRead.output,
      isCurrent: () => true,
    };
  }),
).toolkit;
const notesRelease = transactionRelease(
  new URL("../../packages/plugin-thread-context/src/transactionServer.ts", import.meta.url).href,
);
const notesTools = FeatureToolkit.make(
  (notesRelease.tools ?? []).map((declaration) => {
    const definition =
      declaration.access === "command" &&
      declaration.commandId === transactionRememberCommand.localId
        ? transactionRememberCommand
        : declaration.access === "read" && declaration.operationId === transactionNotesRead.localId
          ? transactionNotesRead
          : undefined;
    if (definition === undefined)
      throw new Error("The note fixture added a tool that needs an eval codec binding.");
    return {
      pluginId: notesRelease.pluginId,
      releaseId: notesRelease.releaseId,
      hostApiVersion: notesRelease.hostApiVersion,
      generation: "mcp-tool-use-eval",
      name: toolName(notesRelease.pluginId, declaration.localId),
      declaration,
      version: definition.version,
      input: definition.input,
      output: definition.output,
      isCurrent: () => true,
    };
  }),
).toolkit;
const nativeRelease = previewRelease(
  new URL("../../packages/plugin-thread-context/src/previewServer.ts", import.meta.url).href,
);
const previewTools = FeatureToolkit.make(
  (nativeRelease.tools ?? []).map((declaration) => {
    if (declaration.access !== "read" || declaration.operationId !== openPreview.localId)
      throw new Error("The preview fixture added an operation that needs an eval codec binding.");
    return {
      pluginId: nativeRelease.pluginId,
      releaseId: nativeRelease.releaseId,
      hostApiVersion: nativeRelease.hostApiVersion,
      generation: "mcp-tool-use-eval",
      name: toolName(nativeRelease.pluginId, declaration.localId),
      declaration,
      version: openPreview.version,
      input: openPreview.input,
      output: openPreview.output,
      isCurrent: () => true,
    };
  }),
).toolkit;

/** The production MCP adapter owns names, descriptions, and both wire schemas. */
export const featureSourceTools = (
  installed: ReadonlyArray<FeatureFixture> = [],
): ReadonlyArray<Tool.Any> =>
  [...new Set(installed)].flatMap((fixture) => {
    switch (fixture) {
      case "result-scoring":
        return Object.values(scoringTools.tools);
      case "transaction-notes":
        return Object.values(notesTools.tools);
      case "native-preview":
        return Object.values(previewTools.tools);
    }
  });

/** Compiled once; a case's canned success must satisfy the real tool's output schema. */
export const featureToolCodecs = new Map(
  featureSourceTools(fixtures).map((tool) => [
    tool.name,
    {
      input: Schema.decodeUnknownOption(
        Schema.toCodecJson(tool.parametersSchema as Schema.Codec<unknown, unknown>),
      ),
      output: Schema.decodeUnknownOption(
        Schema.toCodecJson(tool.successSchema as Schema.Codec<unknown, unknown>),
      ),
    },
  ]),
);
