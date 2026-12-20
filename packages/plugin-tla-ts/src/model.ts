import * as Schema from "effect/Schema";

export const MODEL_DIRECTORY = "tla";
export const MAX_MODELS = 8;
export const MAX_MODEL_BYTES = 64 * 1024;
export const MAX_STEPS = 12;
export const MODEL_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.tla\.ts$/;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Label = Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$.]{0,63}$/));
const Explored = { states: Count, depth: Count };
const Model = {
  name: Schema.String.check(Schema.isPattern(MODEL_FILE)),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
};

export const ModelResult = Schema.Union([
  Schema.Struct({ ...Model, status: Schema.Literal("checked"), ...Explored }),
  Schema.Struct({
    ...Model,
    status: Schema.Literal("violation"),
    kind: Schema.String.check(Schema.isPattern(/^[a-z-]{1,32}$/)),
    property: Label,
    steps: Schema.Array(Label).check(Schema.isMaxLength(MAX_STEPS)),
    omittedSteps: Count,
    ...Explored,
  }),
  Schema.Struct({
    ...Model,
    status: Schema.Literal("invalid"),
    reason: Schema.Literals(["compile", "too-large"]),
    line: Schema.optionalKey(Count),
  }),
  Schema.Struct({
    ...Model,
    status: Schema.Literal("inconclusive"),
    reason: Schema.Literals(["no-states", "no-properties", "error"]),
    ...Explored,
  }),
]);
export type ModelResult = typeof ModelResult.Type;

/** One checkout's `tla/` models. `revision` digests every name and source the report covers. */
export const TlaReport = Schema.Struct({
  revision: Model.revision,
  models: Schema.Array(ModelResult).check(Schema.isMaxLength(MAX_MODELS)),
  omitted: Count,
});
export type TlaReport = typeof TlaReport.Type;

export const WorkerInput = Schema.Struct({ action: Schema.Literals(["check", "revalidate"]) });

export const TlaSnapshot = Schema.Struct({
  revision: Model.revision,
  models: Schema.Array(Schema.Struct(Model)).check(Schema.isMaxLength(MAX_MODELS)),
  omitted: Count,
});
export type TlaSnapshot = typeof TlaSnapshot.Type;

const OMITTED_SOURCE = "tla-ts/omitted";
const modelSource = (name: string) => `tla-ts/model/${name}`;

const explored = (result: { states: number; depth: number }) =>
  `${result.states} states, depth ${result.depth}`;

export function describe(result: ModelResult) {
  const name = `TLA-ts ${MODEL_DIRECTORY}/${result.name}`;
  switch (result.status) {
    case "violation": {
      const path =
        result.steps.length === 0
          ? "in the initial state"
          : `after ${result.steps.join(" → ")}${result.omittedSteps > 0 ? ` → … ${result.omittedSteps} more steps` : ""}`;
      return `${name} violates \`${result.property}\` ${path} (${result.kind}, ${explored(result)}).`;
    }
    case "invalid":
      return result.reason === "compile"
        ? `${name} does not compile${result.line === undefined ? "" : ` (line ${result.line})`}.`
        : `${name} exceeds ${MAX_MODEL_BYTES} bytes and was skipped.`;
    case "inconclusive":
      return {
        "no-states": `${name} is inconclusive because the checker explored no states.`,
        "no-properties": `${name} is inconclusive because it declares no invariant or property (${explored(result)}).`,
        error: `${name} is inconclusive because the checker stopped without a verdict (${explored(result)}).`,
      }[result.reason];
    case "checked":
      return `${name} passes with no violation in ${explored(result)}. The bounded check covers only what the model represents.`;
  }
}

const order = { violation: 0, invalid: 1, inconclusive: 2, checked: 3 } as const;

export function reportItems(report: TlaReport) {
  const models = report.models
    .toSorted((a, b) => order[a.status] - order[b.status])
    .map((result, index) => ({
      localId: `tla-${order[result.status]}-${index}`,
      status: result.status,
      sourceId: modelSource(result.name),
      sourceRevision: result.revision,
      text: describe(result),
    }));
  return report.omitted === 0
    ? models
    : [
        ...models,
        {
          localId: "tla-4-omitted",
          status: "omitted" as const,
          sourceId: OMITTED_SOURCE,
          sourceRevision: String(report.omitted),
          text: `TLA-ts skipped ${report.omitted} additional model${report.omitted === 1 ? "" : "s"} in ${MODEL_DIRECTORY}/ (limit ${MAX_MODELS}).`,
        },
      ];
}

export function itemsCurrent(
  snapshot: TlaSnapshot,
  items: ReadonlyArray<{ readonly sourceId: string; readonly sourceRevision: string }>,
) {
  return items.every((item) =>
    item.sourceId === OMITTED_SOURCE
      ? item.sourceRevision === String(snapshot.omitted)
      : snapshot.models.some(
          (model) =>
            item.sourceId === modelSource(model.name) && item.sourceRevision === model.revision,
        ),
  );
}
