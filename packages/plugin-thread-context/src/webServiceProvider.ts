import {
  FeatureServiceError,
  FeatureServiceInvocation,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";

import {
  recordWebServiceEvent,
  webServiceProviderIdentity,
  webThreadLabelService,
} from "./webServiceMetadata.ts";

export const uiPlugin = {
  ...webServiceProviderIdentity,
  target: "web",
  contributions: [],
  providedServices: [
    implementFeatureService({
      localId: "thread-label",
      definition: webThreadLabelService,
      // Acquisition runs before any call, so the provider learns its thread per call, not here.
      acquire: Effect.gen(function* () {
        recordWebServiceEvent({ phase: "acquire" });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => recordWebServiceEvent({ phase: "dispose" })),
        );
        return (text: string) =>
          Effect.gen(function* () {
            const call = yield* FeatureServiceInvocation;
            if (call.scope.type !== "thread")
              return yield* new FeatureServiceError({ reason: "incompatible" });
            recordWebServiceEvent({ phase: "call", threadId: call.scope.threadId });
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
