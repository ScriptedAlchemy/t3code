import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import {
  defineFeatureService,
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const webServiceProviderIdentity = {
  pluginId: "t3/web-service-provider-fixture",
  releaseId: "web-service-provider-v1",
  hostApiVersion: "1",
} as const;
export const webServiceConsumerIdentity = {
  pluginId: "t3/web-service-consumer-fixture",
  releaseId: "web-service-consumer-v1",
  hostApiVersion: "1",
} as const;

export const runtimeIdentity = {
  FeatureServiceInvocation,
  FeatureServices,
  effectGen: Effect.gen,
  events: new Array<string>(),
  failNextAcquisition: false,
};

export const webThreadLabelService = defineFeatureService({
  id: "t3/fixture/web-thread-label",
  version: "1",
  scope: "thread",
  target: "web",
  input: Schema.String,
  output: Schema.Struct({
    label: Schema.String,
    threadId: ThreadId,
    providerPluginId: Schema.String,
    consumerPluginId: Schema.String,
  }),
  error: FeatureServiceError,
});
const webThreadLabelToken = {
  id: webThreadLabelService.id,
  version: webThreadLabelService.version,
  scope: webThreadLabelService.scope,
  target: webThreadLabelService.target,
};

export function webServiceProviderRelease() {
  return {
    format: 29,
    ...webServiceProviderIdentity,
    ...featureHostCompatibility,
    providedServices: [{ localId: "thread-label", token: webThreadLabelToken }],
    operations: [],
    contributions: [],
    artifacts: {
      node: { entry: "file:///unused-node-fixture/mf-manifest.json", expose: "./unused" },
      web: { entry: "/federation/web-service-provider/mf-manifest.json", expose: "./ui" },
    },
  } satisfies FeaturePluginRelease;
}

export function webServiceConsumerRelease(version = webThreadLabelToken.version) {
  return {
    format: 29,
    ...webServiceConsumerIdentity,
    ...featureHostCompatibility,
    requiredServices: [
      {
        localId: "label",
        token: { ...webThreadLabelToken, version },
        providers: [webServiceProviderIdentity.pluginId],
      },
    ],
    operations: [],
    contributions: [{ localId: "label", kind: "toolbar", order: 60 }],
    artifacts: {
      node: { entry: "file:///unused-node-fixture/mf-manifest.json", expose: "./unused" },
      web: { entry: "/federation/web-service-consumer/mf-manifest.json", expose: "./ui" },
    },
  } satisfies FeaturePluginRelease;
}
