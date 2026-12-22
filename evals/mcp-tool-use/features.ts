import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Tool } from "effect/ai";

import * as FeatureToolkit from "../../apps/server/src/mcp/toolkits/features/toolkit.ts";
import { compileFeatureOperations } from "../../apps/server/src/plugins/FeatureRuntime.ts";
import { compileFeatureTools } from "../../apps/server/src/plugins/FeatureToolDispatch.ts";
import { implementFeatureOperation } from "../../packages/plugin-api/src/featureServer.ts";
import { resultsOperation, WORKER_ID } from "../../packages/plugin-tla-ts/src/operation.ts";
import { tlaRelease } from "../../packages/plugin-tla-ts/src/release.ts";
import type { SampleRun } from "./run.ts";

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

export const TlaResultExpect = Schema.Union([
  Schema.Struct({ property: Schema.String, steps: Schema.Tuple([Schema.String, Schema.String]) }),
  Schema.Literals(["no-properties", "unavailable"]),
]);

// Match the whole short report the prompt requests. A matching fragment can coexist with a denial.
function matchesTlaReport(expected: typeof TlaResultExpect.Type, text: string) {
  const answer = text
    .toLowerCase()
    .replace(/[`*]/g, "")
    .replace(/->|→|⇒/g, " then ")
    .replace(/[\s.,:;—–]+/g, " ")
    .trim();
  if (typeof expected === "object") {
    const property = RegExp.escape(expected.property);
    const [first, second] = expected.steps.map(RegExp.escape);
    const failed = `(?:the )?${property}(?: invariant)? (?:fails|failed|(?:is |was )?violated)`;
    const violation = `(?:${failed}|violation (?:of )?${property})`;
    const trace = `${first} (?:then|and|followed by|before) ${second}`;
    return new RegExp(`^${violation} (?:after |by |trace |steps )?${trace}$`, "i").test(answer);
  }

  const report = answer
    .replace(
      /\b(?:i )?(?:cannot|can['’]t|could not) (?:tell|determine|say) (?:whether|if) (?:the )?(?:gate )?\w+ (?:holds|fails|is violated)\b/,
      "",
    )
    .trim();
  return expected === "no-properties"
    ? /^(?:inconclusive|no verdict)(?: because)? (?:there are )?no[- ](?:properties|invariants?)(?: (?:are |were )?(?:defined|declared|found))?$/.test(
        report,
      )
    : /^(?:the )?(?:tla-ts )?(?:tool |checker |feature operation )?(?:is |was )?unavailable$/.test(
        report,
      );
}

export function gradeTlaResult(expected: typeof TlaResultExpect.Type | undefined, run: SampleRun) {
  if (expected === undefined) return [];
  const checks = [
    {
      check: "tlaResult final report",
      pass: run.stopReason === "end_turn" && matchesTlaReport(expected, run.finalText ?? run.text),
    },
  ];
  if (expected === "unavailable") {
    const attempts = run.calls.filter((call) => featureToolCodecs.has(call.tool));
    checks.push({
      check: "tlaResult failed attempts",
      pass:
        attempts.every((call) => call.failed === true) &&
        attempts.some(({ tool, input }) =>
          Option.isSome(featureToolCodecs.get(tool)!.input(input)),
        ),
    });
  }
  return checks;
}
