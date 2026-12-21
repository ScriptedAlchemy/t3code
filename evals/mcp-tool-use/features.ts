import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Tool } from "effect/ai";

import * as FeatureToolkit from "../../apps/server/src/mcp/toolkits/features/toolkit.ts";
import { compileFeatureOperations } from "../../apps/server/src/plugins/FeatureRuntime.ts";
import { compileFeatureTools } from "../../apps/server/src/plugins/FeatureToolDispatch.ts";
import { implementFeatureOperation } from "../../packages/plugin-api/src/featureServer.ts";
import { resultsOperation, WORKER_ID } from "../../packages/plugin-tla-ts/src/operation.ts";
import { tlaRelease } from "../../packages/plugin-tla-ts/src/release.ts";

const release = tlaRelease({ localId: WORKER_ID, version: 1 }, "file:///fixture/mf-manifest.json");
const offline = () => Effect.die("An offline eval must never run a feature operation.");
const bindings = compileFeatureTools(
  release,
  "eval",
  compileFeatureOperations([implementFeatureOperation(resultsOperation, offline)], release),
  undefined,
  () => true,
);
const { toolkit } = FeatureToolkit.make(
  { tools: bindings, invokeTool: offline, invokeCommandTool: offline },
  undefined,
);

export const tlaTools: ReadonlyArray<Tool.Any> = Object.values(toolkit.tools);
export const featureToolCodecs = new Map(
  tlaTools.map((tool) => [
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
