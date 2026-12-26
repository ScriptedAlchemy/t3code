import {
  PluginPreviewError,
  PluginPreviewHandle,
  PluginPreviewObservation,
} from "@t3tools/contracts/pluginPreview";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const previewIdentity = {
  pluginId: "t3/preview-fixture",
  releaseId: "preview-v1",
  hostApiVersion: "1",
} as const;
export const previewDeclaration = {
  localId: "screen",
  version: "1",
  title: "Fixture preview",
} as const;
export const openPreview = defineFeatureOperation({
  localId: "open-preview",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({
    sourceSessionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  }),
  output: Schema.Struct({ handle: PluginPreviewHandle, observation: PluginPreviewObservation }),
  error: PluginPreviewError,
});
export function previewRelease(nodeEntry: string): FeaturePluginRelease {
  return {
    format: 29,
    ...previewIdentity,
    ...featureHostCompatibility,
    operations: [
      {
        localId: openPreview.localId,
        version: openPreview.version,
        scope: "thread",
        access: "read",
      },
    ],
    tools: [
      {
        localId: "preview",
        operationId: openPreview.localId,
        title: "Open fixture preview",
        description: "Open or observe the current thread's shared image preview fixture.",
        access: "read",
        resultMedia: "preview-observation",
      },
    ],
    contributions: [],
    previews: [previewDeclaration],
    artifacts: { node: { entry: nodeEntry, expose: "./preview" } },
  };
}
