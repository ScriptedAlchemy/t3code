import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";

import {
  projectLabelService,
  serviceProviderIdentity,
  runtimeIdentity,
} from "./serviceMetadata.ts";

export { runtimeIdentity };

export const featurePlugin = {
  ...serviceProviderIdentity,
  target: "node",
  activate: Effect.succeed([]),
  providedServices: [
    implementFeatureService({
      localId: "project-label",
      definition: projectLabelService,
      acquire: Effect.gen(function* () {
        runtimeIdentity.events.push("provider:acquire");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => runtimeIdentity.events.push("provider:dispose")),
        );
        return (text: typeof projectLabelService.input.Type) =>
          Effect.gen(function* () {
            const invocation = yield* FeatureServiceInvocation;
            if (invocation.scope.type !== "project")
              return yield* new FeatureServiceError({ reason: "incompatible" });
            runtimeIdentity.events.push("provider:call");
            return {
              label: "Service: " + text,
              scope: invocation.scope,
              providerPluginId: invocation.pluginId,
              consumerPluginId: invocation.consumerPluginId,
              ...("sessionId" in invocation.principal
                ? { sessionId: invocation.principal.sessionId }
                : {}),
            };
          });
      }),
    }),
  ],
} satisfies ServerFeaturePlugin;
