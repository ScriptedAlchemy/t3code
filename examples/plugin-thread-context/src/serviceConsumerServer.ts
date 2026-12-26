import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  runtimeIdentity,
  optionalLabelService,
  projectLabelService,
  readServiceLabel,
  serviceConsumerIdentity,
} from "./serviceMetadata.ts";

export { runtimeIdentity };

export const featurePlugin = {
  ...serviceConsumerIdentity,
  target: "node",
  activate: Effect.gen(function* () {
    runtimeIdentity.events.push("consumer:activate");
    const required = yield* resolveFeatureService("label", projectLabelService);
    const optional = yield* resolveFeatureService("optional-label", optionalLabelService);
    if (required.status === "absent" || optional.status !== "absent")
      return yield* new FeatureServiceError({ reason: "incompatible" });
    const early = yield* required.invoke("during-activation").pipe(
      Effect.provideService(FeatureServiceInvocation, {
        scope: {
          type: "project",
          environmentId: EnvironmentId.make("service-proof-environment"),
          projectId: ProjectId.make("service-proof-project"),
        },
        principal: { sessionId: "activation-probe" },
        pluginId: serviceConsumerIdentity.pluginId,
        consumerPluginId: serviceConsumerIdentity.pluginId,
      }),
      Effect.result,
    );
    if (Result.isSuccess(early)) return yield* new FeatureServiceError({ reason: "internal" });
    runtimeIdentity.events.push(`activation:${early.failure.reason}`);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => runtimeIdentity.events.push("consumer:dispose")),
    );
    return [
      implementFeatureOperation(readServiceLabel, ({ text }) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureInvocation;
          const thread = yield* invocation.readThreadContext;
          return {
            service: yield* required.invoke(text),
            projectTitle: thread.projectTitle,
            threadTitle: thread.threadTitle,
            optional: optional.status,
          };
        }),
      ),
    ];
  }),
} satisfies ServerFeaturePlugin;
