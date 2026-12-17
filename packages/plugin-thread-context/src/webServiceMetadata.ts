import { ThreadId } from "@t3tools/contracts";
import { defineFeatureService, FeatureServiceError } from "@t3tools/plugin-api/feature-services";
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
export const webServiceViewsIdentity = {
  pluginId: "t3/web-service-views-fixture",
  releaseId: "web-service-views-v1",
  hostApiVersion: "1",
} as const;

/** A thread-scoped web service: the provider sees exactly which thread the consumer is mounted on. */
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
export const webThreadLabelToken = {
  id: webThreadLabelService.id,
  version: webThreadLabelService.version,
  scope: webThreadLabelService.scope,
  target: webThreadLabelService.target,
};

/**
 * Lifecycle evidence the browser test reads back. The provider and consumer load as separate
 * federation containers, so a shared global is the only channel both can observe without the
 * test reaching into either remote's private exports.
 */
export const WEB_SERVICE_EVENTS = "__t3WebServiceFixtureEvents" as const;
export type WebServiceEvent =
  | { readonly phase: "acquire" }
  | { readonly phase: "call"; readonly threadId: string }
  | { readonly phase: "dispose" };

declare global {
  var __t3WebServiceFixtureEvents: WebServiceEvent[] | undefined;
  var __t3WebServiceViewProbes:
    | Record<
        string,
        {
          service: () => Promise<{ readonly ok: boolean; readonly code?: string }>;
          query: (threadId?: string) => Promise<{ readonly ok: boolean; readonly code?: string }>;
        }
      >
    | undefined;
}

export function recordWebServiceEvent(event: WebServiceEvent): void {
  (globalThis[WEB_SERVICE_EVENTS] ??= []).push(event);
}

export function webServiceProviderRelease(webEntry: string): FeaturePluginRelease {
  return {
    format: 17,
    ...webServiceProviderIdentity,
    ...featureHostCompatibility,
    providedServices: [{ localId: "thread-label", token: webThreadLabelToken }],
    operations: [],
    contributions: [],
    artifacts: {
      node: { entry: "file:///unused-node-fixture/mf-manifest.json", expose: "./unused" },
      web: { entry: webEntry, expose: "./web-service-provider" },
    },
  };
}

export function webServiceConsumerRelease(
  webEntry: string,
  options: { readonly missingProvider?: boolean } = {},
): FeaturePluginRelease {
  return {
    format: 17,
    ...webServiceConsumerIdentity,
    ...featureHostCompatibility,
    requiredServices: [
      {
        localId: "label",
        token: webThreadLabelToken,
        providers: [
          options.missingProvider === true
            ? "t3/absent-web-service-fixture"
            : webServiceProviderIdentity.pluginId,
        ],
      },
    ],
    operations: [],
    contributions: [{ localId: "label", kind: "toolbar", order: 60 }],
    artifacts: {
      node: { entry: "file:///unused-node-fixture/mf-manifest.json", expose: "./unused" },
      web: { entry: webEntry, expose: "./web-service-consumer" },
    },
  };
}

export function webServiceViewsRelease(webEntry: string): FeaturePluginRelease {
  const consumer = webServiceConsumerRelease(webEntry);
  return {
    ...consumer,
    ...webServiceViewsIdentity,
    operations: [{ localId: "thread-context", version: "1", scope: "thread", access: "read" }],
    contributions: [
      { localId: "view", kind: "view.contribution", surface: "timeline.actions", order: 0 },
      { localId: "file", kind: "view.contribution", surface: "file.preview", order: 0 },
      { localId: "page", kind: "navigation.page", title: "Scoped feature page", order: 0 },
      { localId: "settings", kind: "settings.page", title: "Scoped feature settings", order: 0 },
    ],
    artifacts: {
      ...consumer.artifacts,
      web: { entry: webEntry, expose: "./web-service-views" },
    },
  };
}
