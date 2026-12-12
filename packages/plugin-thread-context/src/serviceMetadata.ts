import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { defineFeatureService, FeatureServiceError } from "@t3tools/plugin-api/feature-services";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const serviceProviderIdentity = {
  pluginId: "t3/service-provider-fixture",
  releaseId: "service-provider-v1",
  hostApiVersion: "1",
} as const;
export const serviceConsumerIdentity = {
  pluginId: "t3/service-consumer-fixture",
  releaseId: "service-consumer-v1",
  hostApiVersion: "1",
} as const;

export const projectLabelService = defineFeatureService({
  id: "t3/fixture/project-label",
  version: "1",
  scope: "project",
  target: "node",
  input: Schema.String,
  output: Schema.Struct({
    label: Schema.String,
    scope: Schema.Struct({
      type: Schema.Literal("project"),
      environmentId: EnvironmentId,
      projectId: ProjectId,
    }),
    providerPluginId: Schema.String,
    consumerPluginId: Schema.String,
    sessionId: Schema.optionalKey(Schema.String),
  }),
  error: FeatureServiceError,
});
export const optionalLabelService = defineFeatureService({
  ...projectLabelService,
  id: "t3/fixture/optional-label",
});
export const projectLabelToken = {
  id: projectLabelService.id,
  version: projectLabelService.version,
  scope: projectLabelService.scope,
  target: projectLabelService.target,
};
export const optionalLabelToken = { ...projectLabelToken, id: optionalLabelService.id };

export const readServiceLabel = defineFeatureOperation({
  localId: "read-label",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({
    service: projectLabelService.output,
    threadTitle: Schema.String,
    optional: Schema.Literal("absent"),
  }),
  error: FeatureServiceError,
});

export function serviceProviderRelease(entry: string): FeaturePluginRelease {
  return {
    format: 17,
    ...serviceProviderIdentity,
    ...featureHostCompatibility,
    providedServices: [{ localId: "project-label", token: projectLabelToken }],
    operations: [],
    contributions: [],
    artifacts: { node: { entry, expose: "./service-provider" } },
  };
}

export function serviceConsumerRelease(entry: string): FeaturePluginRelease {
  return {
    format: 17,
    ...serviceConsumerIdentity,
    ...featureHostCompatibility,
    requiredServices: [
      { localId: "label", token: projectLabelToken, providers: [serviceProviderIdentity.pluginId] },
    ],
    optionalServices: [
      {
        localId: "optional-label",
        token: optionalLabelToken,
        providers: ["t3/absent-service-fixture"],
      },
    ],
    operations: [
      {
        localId: readServiceLabel.localId,
        version: readServiceLabel.version,
        scope: readServiceLabel.scope,
        access: readServiceLabel.access,
      },
    ],
    contributions: [],
    artifacts: { node: { entry, expose: "./service-consumer" } },
  };
}
