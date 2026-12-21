import {
  FeatureServiceError,
  FeatureServiceInvocation,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import type { UiPlugin } from "@t3tools/plugin-api/ui";
import * as Effect from "effect/Effect";

import {
  runtimeIdentity,
  webServiceProviderIdentity,
  webThreadLabelService,
} from "./webServiceMetadata.ts";

export { runtimeIdentity };

export const uiPlugin: UiPlugin = {
  ...webServiceProviderIdentity,
  target: "web",
  contributions: [],
  activate() {
    runtimeIdentity.events.push("provider:activate");
  },
  providedServices: [
    implementFeatureService({
      localId: "thread-label",
      definition: webThreadLabelService,
      acquire: Effect.gen(function* () {
        runtimeIdentity.events.push("provider:acquire");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => runtimeIdentity.events.push("provider:dispose")),
        );
        if (runtimeIdentity.failNextAcquisition) {
          runtimeIdentity.failNextAcquisition = false;
          return yield* new FeatureServiceError({ reason: "unavailable" });
        }
        return (text: string) =>
          Effect.gen(function* () {
            const call = yield* FeatureServiceInvocation;
            if (call.scope.type !== "thread")
              return yield* new FeatureServiceError({ reason: "incompatible" });
            runtimeIdentity.events.push(`call:${call.scope.threadId}`);
            return {
              label: "Web: " + text,
              threadId: call.scope.threadId,
              providerPluginId: call.pluginId,
              consumerPluginId: call.consumerPluginId,
            };
          });
      }),
    }),
  ],
};
