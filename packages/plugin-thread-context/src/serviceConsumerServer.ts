import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  optionalLabelService,
  projectLabelService,
  readServiceLabel,
  serviceConsumerIdentity,
} from "./serviceMetadata.ts";

const events: Array<{ readonly phase: "activate" | "dispose"; readonly at: number }> = [];
let earlyRefusal: FeatureServiceError["reason"] | undefined;
const record = (phase: (typeof events)[number]["phase"]) =>
  Effect.sync(() => {
    events.push({ phase, at: performance.now() });
  });

export const featurePlugin = {
  ...serviceConsumerIdentity,
  target: "node",
  activate: Effect.gen(function* () {
    const required = yield* resolveFeatureService("label", projectLabelService);
    const optional = yield* resolveFeatureService("optional-label", optionalLabelService);
    if (required.status === "absent" || optional.status !== "absent")
      return yield* new FeatureServiceError({ reason: "incompatible" });
    const early = yield* required.invoke("during-activation").pipe(
      Effect.provideService(FeatureServiceInvocation, {
        scope: {
          type: "project",
          // Use the emitted proof's valid scope so this exercises readiness, not a scope refusal.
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
    earlyRefusal = early.failure.reason;
    yield* record("activate");
    yield* Effect.addFinalizer(() => record("dispose"));
    return [
      implementFeatureOperation(readServiceLabel, ({ text }) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureInvocation;
          const thread = yield* invocation.readThreadContext;
          return {
            service: yield* required.invoke(text),
            threadTitle: thread.threadTitle,
            optional: optional.status,
          };
        }),
      ),
    ];
  }),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureServices,
  FeatureServiceInvocation,
  effectGen: Effect.gen,
  contextService: Context.Service,
  events: () => events.map((event) => ({ ...event })),
  earlyRefusal: () => earlyRefusal,
};
