import {
  PluginPreviewHandle,
  PluginPreviewObservation,
  NativePreviewFailure,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as Schema from "effect/Schema";

export const identity = {
  pluginId: "t3/peekaboo",
  releaseId: "peekaboo-v1",
  hostApiVersion: "1",
} as const;
export const preview = { localId: "window", version: "1", title: "Peekaboo" };
const read = {
  version: "1",
  scope: "thread",
  access: "read",
  error: NativePreviewFailure,
} as const;
const choice = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128));
export const apps = defineFeatureOperation({
  ...read,
  localId: "peekaboo_apps",
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ appId: choice, name: Schema.String })),
});
export const windows = defineFeatureOperation({
  ...read,
  localId: "peekaboo_windows",
  input: Schema.Struct({ appId: choice }),
  output: Schema.Array(Schema.Struct({ windowId: choice, title: Schema.String })),
});
export const observe = defineFeatureOperation({
  ...read,
  localId: "peekaboo_observe",
  input: Schema.Union([
    Schema.Struct({ windowId: choice, handle: Schema.optionalKey(Schema.Never) }),
    Schema.Struct({ handle: PluginPreviewHandle, windowId: Schema.optionalKey(Schema.Never) }),
  ]),
  output: Schema.Struct({ handle: PluginPreviewHandle, observation: PluginPreviewObservation }),
});
export const stop = defineFeatureOperation({
  ...read,
  localId: "peekaboo_stop",
  input: PluginPreviewHandle,
  output: Schema.Struct({ stopped: Schema.Boolean }),
});

const tool = (localId: string, title: string, description: string) =>
  ({ localId, title, description, operationId: localId, access: "read" }) as const;
export const release = {
  format: 29,
  ...identity,
  operations: [apps, windows, observe, stop].map(({ localId, version, scope, access }) => ({
    localId,
    version,
    scope,
    access,
  })),
  previews: [preview],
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
} as const satisfies Omit<FeaturePluginRelease, "effectVersion" | "reactVersion">;
