import * as Schema from "effect/Schema";
import type { Tool } from "effect/ai";

import * as FeatureToolkit from "../../apps/server/src/mcp/toolkits/features/toolkit.ts";
import { toolName } from "../../apps/server/src/plugins/featureToolNames.ts";
import {
  scoringRead,
  scoringRelease,
} from "../../packages/plugin-thread-context/src/scoringMetadata.ts";

/** Opt-in source fixtures keep ordinary cases' installed tool catalogs unchanged. */
const fixtures = ["result-scoring"] as const;
export const FeatureFixture = Schema.Literals(fixtures);
export type FeatureFixture = typeof FeatureFixture.Type;

const release = scoringRelease(
  new URL("../../packages/plugin-thread-context/src/scoringServer.ts", import.meta.url).href,
);
const scoringTools = FeatureToolkit.make(
  (release.tools ?? []).map((declaration) => {
    if (declaration.operationId !== scoringRead.localId)
      throw new Error("The scoring fixture added an operation that needs an eval codec binding.");
    return {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      generation: "mcp-tool-use-eval",
      name: toolName(release.pluginId, declaration.localId),
      declaration,
      operationVersion: scoringRead.version,
      input: scoringRead.input,
      output: scoringRead.output,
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
