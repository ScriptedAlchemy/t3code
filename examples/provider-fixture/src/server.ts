import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderPlugin } from "@t3tools/plugin-api/server";
import {
  ProviderAdapterCapabilitiesError,
  ProviderAdapterOpenSessionError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { makeConformanceAdapter } from "./conformance.ts";
import { fixtureDriverKind, fixtureIdentity, fixtureLocalId } from "./identity.ts";
import { FixtureSettings } from "./settings.ts";

const unsupportedGeneration = () =>
  Effect.fail(
    new TextGenerationError({
      operation: "federationFixture",
      detail: "This provider verifies registration and does not generate text.",
    }),
  );

export const FixtureDriver: ProviderDriver<FixtureSettings, ProviderHost.ProviderHost> = {
  driverKind: fixtureDriverKind,
  metadata: { displayName: "Federation fixture", hasDefaultInstance: false },
  configSchema: FixtureSettings,
  defaultConfig: () => ({ endpoint: "fixture://reference", model: "fixture-model", note: "" }),
  create: Effect.fn("FixtureDriver.create")(function* (input) {
    const host = yield* ProviderHost.ProviderHost;
    const checkedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    // Sessions are opt-in: other checks rely on this provider refusing to open one.
    const conformance = input.config.endpoint === "fixture://conformance";
    const snapshot: ServerProvider = {
      instanceId: input.instanceId,
      driver: fixtureDriverKind,
      displayName: input.displayName ?? "Federation fixture",
      enabled: input.enabled,
      installed: true,
      version: "1.0.0",
      status: input.enabled ? (conformance ? "ready" : "warning") : "disabled",
      auth: { status: "authenticated" },
      checkedAt,
      message: "Reference provider for plugin conformance checks.",
      supportsTextGeneration: false,
      models: [
        {
          slug: input.config.model,
          name: `Fixture ${input.config.model}`,
          isCustom: false,
          isDefault: true,
          supportsTextGeneration: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    return {
      instanceId: input.instanceId,
      driverKind: fixtureDriverKind,
      continuationIdentity: defaultProviderContinuationIdentity({
        driverKind: fixtureDriverKind,
        instanceId: input.instanceId,
      }),
      displayName: input.displayName,
      enabled: input.enabled,
      snapshot: {
        getSnapshot: Effect.succeed(snapshot),
        refresh: Effect.succeed(snapshot),
        streamChanges: Stream.empty,
        applyUsageLimits: () => Effect.void,
        resolveMaintenance: () =>
          Effect.succeed({
            provider: fixtureDriverKind,
            packageName: null,
            update: null,
            latestVersion: "1.0.0",
            latestVersionCacheKey: host.paths.baseDir,
          }),
      },
      orchestrationAdapter: conformance
        ? makeConformanceAdapter(input.instanceId)
        : {
            instanceId: input.instanceId,
            driver: fixtureDriverKind,
            getCapabilities: () =>
              Effect.fail(new ProviderAdapterCapabilitiesError({ driver: fixtureDriverKind })),
            planSelectionTransition: () =>
              Effect.succeed({
                type: "reject" as const,
                reason: "The conformance fixture has no sessions.",
              }),
            openSession: ({ providerSessionId }) =>
              Effect.fail(
                new ProviderAdapterOpenSessionError({
                  driver: fixtureDriverKind,
                  providerSessionId,
                }),
              ),
          },
      textGeneration: {
        supportedOperations: [],
        generateTranscriptionPostProcessing: unsupportedGeneration,
        generateCommitMessage: unsupportedGeneration,
        generatePrContent: unsupportedGeneration,
        generateBranchName: unsupportedGeneration,
        generateThreadTitle: unsupportedGeneration,
        generateReviewGuide: unsupportedGeneration,
        generateModelEvaluation: unsupportedGeneration,
        generateKnowledgeCandidates: unsupportedGeneration,
        checkFactStanding: unsupportedGeneration,
        curateProjectMemory: unsupportedGeneration,
      },
    };
  }),
};

export const providerPlugin = {
  ...fixtureIdentity,
  target: "node",
  providers: [{ localId: fixtureLocalId, driverKind: fixtureDriverKind, driver: FixtureDriver }],
} satisfies ServerProviderPlugin<ProviderHost.ProviderHost>;
