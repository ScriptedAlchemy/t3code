import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { projectLabelService, serviceProviderIdentity } from "./serviceMetadata.ts";

const events: Array<{ readonly phase: "acquire" | "call" | "dispose"; readonly at: number }> = [];
const record = (phase: (typeof events)[number]["phase"]) =>
  Effect.sync(() => {
    events.push({ phase, at: performance.now() });
  });

export const featurePlugin = {
  ...serviceProviderIdentity,
  target: "node",
  activate: Effect.succeed([]),
  providedServices: [
    implementFeatureService({
      localId: "project-label",
      definition: projectLabelService,
      acquire: Effect.gen(function* () {
        yield* record("acquire");
        yield* Effect.addFinalizer(() => record("dispose"));
        return (text: typeof projectLabelService.input.Type) =>
          Effect.gen(function* () {
            const invocation = yield* FeatureServiceInvocation;
            if (invocation.scope.type !== "project")
              return yield* new FeatureServiceError({ reason: "incompatible" });
            yield* record("call");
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

// Proof diagnostics are read by the checker, never by the consuming plugin.
export const runtimeIdentity = {
  FeatureServices,
  FeatureServiceInvocation,
  effectGen: Effect.gen,
  contextService: Context.Service,
  events: () => events.map((event) => ({ ...event })),
};
