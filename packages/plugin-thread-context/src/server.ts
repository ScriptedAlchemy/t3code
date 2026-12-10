import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { threadContextIdentity } from "./identity.ts";
import { threadContextOperation } from "./operation.ts";

// Observable fixture resources prove that activation is retained and finalized by the host.
let activations = 0;
let finalizations = 0;

export const featurePlugin = {
  ...threadContextIdentity,
  target: "node",
  activate: Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        activations += 1;
      }),
      () =>
        Effect.sync(() => {
          finalizations += 1;
        }),
    );
    return [
      implementFeatureOperation(
        threadContextOperation,
        Effect.fn("ThreadContextFeature.read")(function* () {
          const invocation = yield* FeatureInvocation;
          return yield* invocation.readThreadContext;
        }),
      ),
    ];
  }),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureInvocation,
  effectGen: Effect.gen,
  contextService: Context.Service,
  activationCounts: () => ({ activations, finalizations }),
};
