import type { ServerProviderPlugin } from "@t3tools/plugin-api/server";
import type { ProviderUsageReader } from "@t3tools/provider-core/server/usage";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { fixtureIdentity, fixtureLocalId } from "./identity.ts";
import { FixtureDriver } from "./server.ts";
import type { FixtureSettings } from "./settings.ts";

const usage: ProviderUsageReader<FixtureSettings, never> = {
  kind: "scan",
  provider: "t3/reference-provider/usage",
  scan: Effect.fn("FixtureUsage.scan")(function* (input) {
    if (input.stateDir === undefined) return [];
    const timestampMs = DateTime.toEpochMillis(yield* DateTime.now);
    return input.instances.flatMap((instance) => {
      if (instance.config?.endpoint !== "fixture://usage") return [];
      const dir = `${input.stateDir}/fixture-usage/${instance.instanceId}`;
      return [
        {
          dir,
          volumeId: "fixture-usage-v1",
          files: [
            {
              path: `${dir}/usage.jsonl`,
              records: [
                {
                  provider: usage.provider,
                  timestampMs,
                  model: instance.config.model,
                  sessionId: instance.instanceId,
                  totals: {
                    uncachedInputTokens: 120,
                    cachedInputTokens: 30,
                    cacheCreationTokens: 0,
                    outputTokens: 50,
                    reasoningTokens: 0,
                  },
                  reportedCostUsd: 0.25,
                  speed: "standard" as const,
                  dedupeKey: `fixture-usage:${instance.instanceId}`,
                },
              ],
            },
          ],
        },
      ];
    });
  }),
};

export const UsageFixtureDriver = {
  ...FixtureDriver,
  metadata: { ...FixtureDriver.metadata, displayName: "Federated usage fixture" },
  defaultConfig: () => ({ ...FixtureDriver.defaultConfig(), endpoint: "fixture://usage" }),
  usage,
};

export const providerPlugin = {
  ...fixtureIdentity,
  target: "node",
  providers: [
    {
      localId: fixtureLocalId,
      driverKind: UsageFixtureDriver.driverKind,
      driver: UsageFixtureDriver,
    },
  ],
} satisfies ServerProviderPlugin<ProviderHost.ProviderHost>;
