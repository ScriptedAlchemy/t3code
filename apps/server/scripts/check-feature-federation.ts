#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  FeatureInvocation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
} from "@t3tools/plugin-api/feature-server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { validateFeatureReleaseCompatibility } from "@t3tools/plugin-api/feature-release";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";

import { acquireThreadContextArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import { serveFixtureArtifacts } from "../../../packages/provider-fixture/scripts/artifacts.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { loadProviderPlugins } from "../src/plugins/providerPlugins.ts";

class FeatureFederationCheckError extends Schema.TaggedError<FeatureFederationCheckError>()(
  "FeatureFederationCheckError",
  {
    stage: Schema.Literals([
      "artifacts",
      "identity",
      "provider",
      "activation",
      "invocation",
      "cleanup",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Feature federation proof failed during ${this.stage}.`;
  }
}

const assert = (stage: FeatureFederationCheckError["stage"], check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new FeatureFederationCheckError({ stage, cause }) });

const checkFeatureFederation = Effect.gen(function* () {
  const providerArtifact = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => serveFixtureArtifacts(),
      catch: (cause) => new FeatureFederationCheckError({ stage: "artifacts", cause }),
    }),
    (server) => Effect.promise(server.close),
  );
  const provider = fixtureRelease(providerArtifact.entry, "/federation/fixture/mf-manifest.json");
  const providers = yield* loadProviderPlugins({
    format: 1,
    plugins: [{ enabled: true, release: provider }],
  });
  yield* assert("provider", () => NodeAssert.equal(providers.providerPlugins[0]?.available, true));

  const artifact = yield* acquireThreadContextArtifacts(0);
  const release = threadContextRelease(artifact.entry);
  yield* assert("identity", () =>
    validateFeatureReleaseCompatibility(release, featureHostCompatibility),
  );
  const loaded = yield* Effect.tryPromise({
    try: () =>
      loadNodePluginArtifact(
        {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          artifact: release.artifacts.node,
        },
        featureNodeShares,
      ),
    catch: (cause) => new FeatureFederationCheckError({ stage: "artifacts", cause }),
  });
  const plugin = yield* Effect.try({
    try: () => validateServerFeaturePluginIdentity(loaded, release),
    catch: (cause) => new FeatureFederationCheckError({ stage: "identity", cause }),
  });
  // Only this type is imported from the producer; its implementation must execute from MF.
  const { runtimeIdentity } = loaded as typeof import("@t3tools/plugin-thread-context/server");
  yield* assert("identity", () => {
    NodeAssert.equal(runtimeIdentity.FeatureInvocation, FeatureInvocation);
    NodeAssert.equal(runtimeIdentity.effectGen, Effect.gen);
    NodeAssert.equal(runtimeIdentity.contextService, Context.Service);
  });
  const before = runtimeIdentity.activationCounts();
  const scope = {
    environmentId: EnvironmentId.make("feature-proof-environment"),
    projectId: ProjectId.make("feature-proof-project"),
    threadId: ThreadId.make("feature-proof-thread"),
  };
  const expected = { ...scope, projectTitle: "Federated project", threadTitle: "Federated thread" };
  yield* Effect.gen(function* () {
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The external ABI erases plugin errors; this boundary maps them to a typed proof failure.
    const active = yield* plugin.activate.pipe(
      Effect.mapError((cause) => new FeatureFederationCheckError({ stage: "activation", cause })),
    );
    const handlers = yield* Effect.try({
      try: () => validateFeatureOperationHandlers(active, release),
      catch: (cause) => new FeatureFederationCheckError({ stage: "activation", cause }),
    });
    yield* assert("activation", () => {
      NodeAssert.deepStrictEqual(runtimeIdentity.activationCounts(), {
        activations: before.activations + 1,
        finalizations: before.finalizations,
      });
    });
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The external ABI erases plugin errors; this boundary maps them to a typed proof failure.
    const result = yield* handlers[0]!.handle({}).pipe(
      Effect.provideService(FeatureInvocation, {
        scope,
        principal: { sessionId: "feature-proof-session" },
        readThreadContext: Effect.succeed(expected),
      }),
      Effect.mapError((cause) => new FeatureFederationCheckError({ stage: "invocation", cause })),
    );
    yield* assert("invocation", () => NodeAssert.deepStrictEqual(result, expected));
  }).pipe(Effect.scoped);
  yield* assert("cleanup", () => {
    NodeAssert.deepStrictEqual(runtimeIdentity.activationCounts(), {
      activations: before.activations + 1,
      finalizations: before.finalizations + 1,
    });
    NodeAssert.equal(providers.providerPlugins[0]?.available, true);
  });
  yield* Console.log(
    "Independent feature: exact host Effect/service identity; scoped activation, bound read operation, cleanup; provider co-loaded.",
  );
});

const command = Command.make("check-feature-federation", {}, () => checkFeatureFederation).pipe(
  Command.withDescription("Load the emitted Node feature artifact and verify its host boundary."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
