import {
  PluginPreviewHandle,
  PluginPreviewObservation,
  NativePreviewFailure,
} from "@t3tools/contracts/pluginPreview";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

// The companion checks compare these offline tool declarations with the pinned releases.
const read = {
  version: "1",
  scope: "thread",
  access: "read",
  error: NativePreviewFailure,
} as const;
const choice = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128));
const apps = defineFeatureOperation({
  ...read,
  localId: "peekaboo_apps",
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ appId: choice, name: Schema.String })),
});
const windows = defineFeatureOperation({
  ...read,
  localId: "peekaboo_windows",
  input: Schema.Struct({ appId: choice }),
  output: Schema.Array(Schema.Struct({ windowId: choice, title: Schema.String })),
});
const observe = defineFeatureOperation({
  ...read,
  localId: "peekaboo_observe",
  input: Schema.Union([
    Schema.Struct({ windowId: choice, handle: Schema.optionalKey(Schema.Never) }),
    Schema.Struct({ handle: PluginPreviewHandle, windowId: Schema.optionalKey(Schema.Never) }),
  ]),
  output: Schema.Struct({ handle: PluginPreviewHandle, observation: PluginPreviewObservation }),
});
const stop = defineFeatureOperation({
  ...read,
  localId: "peekaboo_stop",
  input: PluginPreviewHandle,
  output: Schema.Struct({ stopped: Schema.Boolean }),
});

export const peekabooOperations = [apps, windows, observe, stop] as const;

const tool = (localId: string, title: string, description: string) =>
  ({ localId, title, description, operationId: localId, access: "read" }) as const;
export const peekabooRelease = {
  format: 29,
  ...featureHostCompatibility,
  pluginId: "t3/peekaboo",
  releaseId: "peekaboo-v3",
  operations: peekabooOperations.map(({ localId, version, scope, access }) => ({
    localId,
    version,
    scope,
    access,
  })),
  previews: [{ localId: "window", version: "1", title: "Peekaboo" }],
  contributions: [],
  tools: [
    tool(
      apps.localId,
      "List Mac apps",
      "Start here for an explicit Mac app UI request using the installed Peekaboo Computer Use companion on this execution Mac. Never use it for ordinary coding or CLI work. Use the returned appId with peekaboo_windows. If unavailable, report the failure and do not switch backends.",
    ),
    tool(
      windows.localId,
      "List Mac windows",
      "List windows of the exact appId from peekaboo_apps. Choose only the requested window. Ask if ambiguous. Pass its single-use windowId to peekaboo_observe.",
    ),
    {
      ...tool(
        observe.localId,
        "Observe a Mac window",
        "Select the requested window with windowId from peekaboo_windows, or refresh with the returned handle. Use t3_feature_preview_click once with handle.sessionId, handle.incarnation and observation.mediaId. Divide image pixels by geometry.pixelScale for window-local points. Observe again to verify the effect. Never retry uncertain input. End with peekaboo_stop.",
      ),
      resultMedia: "preview-observation",
    },
    tool(
      stop.localId,
      "Stop Peekaboo",
      "End this thread's Peekaboo session and invalidate input. Pass the sessionId and incarnation from the observation handle. Do not reopen after Stop without a new request.",
    ),
  ],
  artifacts: { node: { entry: "node/mf-manifest.json", expose: "./feature" } },
} as const satisfies FeaturePluginRelease;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Label = Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$.]{0,63}$/));
const Explored = { states: Count, depth: Count };
const Model = {
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.tla\.ts$/)),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
};

const ModelResult = Schema.Union([
  Schema.Struct({ ...Model, status: Schema.Literal("pending") }),
  Schema.Struct({ ...Model, status: Schema.Literal("checked"), ...Explored }),
  Schema.Struct({
    ...Model,
    status: Schema.Literal("violation"),
    kind: Schema.String.check(Schema.isPattern(/^[a-z-]{1,32}$/)),
    property: Label,
    steps: Schema.Array(Label).check(Schema.isMaxLength(12)),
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
    reason: Schema.Literals(["no-states", "no-properties", "error", "timeout"]),
    ...Explored,
  }),
]);

export const resultsOperation = defineFeatureOperation({
  localId: "tla-results",
  version: "1",
  scope: "thread",
  access: "read",
  requiresCheckout: true,
  input: Schema.Struct({}),
  output: Schema.Struct({
    revision: Model.revision,
    omitted: Count,
    models: Schema.Array(ModelResult).check(Schema.isMaxLength(8)),
  }),
  error: Schema.Literal("unavailable"),
});

export const tlaRelease = {
  format: 29,
  ...featureHostCompatibility,
  pluginId: "t3/tla-ts",
  releaseId: "tla-ts-v3",
  operations: [
    { localId: resultsOperation.localId, version: "1", scope: "thread", access: "read" },
  ],
  contributions: [],
  tools: [
    {
      access: "read",
      description:
        "Model-check the standalone TLA-ts files in tla/*.tla.ts of this thread's checkout. Reports verdicts, failed properties and action traces, including invalid or inconclusive models. A pass covers only what the model represents.",
      localId: "tla_results",
      operationId: "tla-results",
      title: "Check TLA-ts models",
    },
  ],
  artifacts: { node: { entry: "node/mf-manifest.json", expose: "./feature" } },
} as const satisfies FeaturePluginRelease;
