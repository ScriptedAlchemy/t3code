import * as Schema from "effect/Schema";

export const MODEL_DIRECTORY = "tla";
export const MAX_MODELS = 8;
export const MAX_MODEL_BYTES = 64 * 1024;
export const MAX_STEPS = 12;
export const MODEL_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.tla\.ts$/;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Label = Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$.]{0,63}$/));
/** An action, with its arguments when they are short plain values. */
export const STEP = /^[A-Za-z_$][\w$.]{0,63}(\([\w", -]{1,64}\))?$/;
const Explored = { states: Count, depth: Count };
const Model = {
  name: Schema.String.check(Schema.isPattern(MODEL_FILE)),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
};

/** One model file as read from the checkout. */
export interface Source {
  readonly name: string;
  readonly revision: string;
  readonly bytes: Uint8Array;
}

export const ModelResult = Schema.Union([
  Schema.Struct({ ...Model, status: Schema.Literal("pending") }),
  Schema.Struct({ ...Model, status: Schema.Literal("checked"), ...Explored }),
  Schema.Struct({
    ...Model,
    status: Schema.Literal("violation"),
    kind: Schema.String.check(Schema.isPattern(/^[a-z-]{1,32}$/)),
    property: Label,
    steps: Schema.Array(Schema.String.check(Schema.isPattern(STEP))).check(
      Schema.isMaxLength(MAX_STEPS),
    ),
    omittedSteps: Count,
    ...Explored,
  }),
  Schema.Struct({
    ...Model,
    status: Schema.Literal("invalid"),
    reason: Schema.Literals(["compile", "too-large", "unreadable"]),
    line: Schema.optionalKey(Count),
  }),
  Schema.Struct({
    ...Model,
    status: Schema.Literal("inconclusive"),
    reason: Schema.Literals(["no-states", "no-properties", "error", "timeout"]),
    ...Explored,
  }),
]);
export type ModelResult = typeof ModelResult.Type;

/** Whether the model itself determines `result`, so checking the same source again cannot change it. */
export const isVerdict = (result: ModelResult) =>
  result.status !== "pending" &&
  (result.status !== "inconclusive" || (result.reason !== "error" && result.reason !== "timeout"));

/** One checkout's `tla/` models. `revision` digests every name and source the report covers. */
export const TlaReport = Schema.Struct({
  revision: Model.revision,
  models: Schema.Array(ModelResult).check(Schema.isMaxLength(MAX_MODELS)),
  omitted: Count,
});
export type TlaReport = typeof TlaReport.Type;

/** `start` answers once the worker is up and reads nothing from the project. */
export const WorkerInput = Schema.Struct({
  action: Schema.Literals(["start", "check", "revalidate"]),
});

export const TlaSnapshot = Schema.Struct({
  revision: Model.revision,
  models: Schema.Array(Schema.Struct(Model)).check(Schema.isMaxLength(MAX_MODELS)),
  omitted: Count,
});
export type TlaSnapshot = typeof TlaSnapshot.Type;

const OMITTED_SOURCE = "tla-ts/omitted";
const modelSource = (name: string) => `tla-ts/model/${name}`;
/** Covers what is said about the content, so a new status for the same content is news. */
const modelRevision = (result: ModelResult) =>
  `${result.revision} ${"reason" in result ? result.reason : result.status}`;

const explored = (result: { states: number; depth: number }) =>
  `${result.states} states, depth ${result.depth}`;

export function describe(result: ModelResult) {
  const name = `TLA-ts ${MODEL_DIRECTORY}/${result.name}`;
  switch (result.status) {
    case "pending":
      return `${name} is still being checked, so it has no verdict yet. This is not a pass.`;
    case "violation": {
      const path =
        result.steps.length === 0
          ? "in the initial state"
          : `after ${result.steps.join(" → ")}${result.omittedSteps > 0 ? ` → … ${result.omittedSteps} more steps` : ""}`;
      return `${name} violates \`${result.property}\` ${path} (${result.kind}, ${explored(result)}).`;
    }
    case "invalid":
      return {
        compile: `${name} does not compile${result.line === undefined ? "" : ` (line ${result.line})`}.`,
        "too-large": `${name} exceeds ${MAX_MODEL_BYTES} bytes and was skipped.`,
        unreadable: `${name} is a symlink or cannot be read, so it has no verdict. This is not a pass.`,
      }[result.reason];
    case "inconclusive":
      return {
        "no-states": `${name} is inconclusive because the checker explored no states.`,
        "no-properties": `${name} is inconclusive because it declares no invariant or property (${explored(result)}).`,
        error: `${name} is inconclusive because the checker stopped without a verdict (${explored(result)}).`,
        timeout: `${name} is inconclusive because the check took too long.`,
      }[result.reason];
    case "checked":
      return `${name} passes with no violation in ${explored(result)}. The bounded check covers only what the model represents.`;
  }
}

const order = { violation: 0, invalid: 1, inconclusive: 2, pending: 3, checked: 4 } as const;

export function reportItems(report: TlaReport) {
  const models = report.models
    .toSorted((a, b) => order[a.status] - order[b.status])
    .map((result, index) => ({
      localId: `tla-${order[result.status]}-${index}`,
      sourceId: modelSource(result.name),
      sourceRevision: modelRevision(result),
      text: describe(result),
    }));
  return report.omitted === 0
    ? models
    : [
        ...models,
        {
          localId: "tla-5-omitted",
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
            item.sourceId === modelSource(model.name) &&
            item.sourceRevision.startsWith(`${model.revision} `),
        ),
  );
}
