#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { scoringRelease } from "@t3tools/plugin-thread-context/scoring-metadata";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import { transactionRelease } from "@t3tools/plugin-thread-context/transaction-metadata";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

export function featurePluginSmokeSelection(
  nodeEntry = "http://127.0.0.1:3103/mf-manifest.json",
  options: {
    readonly enabled?: boolean;
    readonly mismatch?: boolean;
    readonly transaction?: boolean;
    readonly scoring?: boolean;
  } = {},
): FeaturePluginSelection {
  const release = threadContextRelease(nodeEntry);
  return {
    format: 1,
    plugins: [
      {
        enabled: options.enabled ?? true,
        release: options.mismatch
          ? {
              ...release,
              releaseId: "thread-context-v2",
              artifacts: {
                ...release.artifacts,
                node: { ...release.artifacts.node, expose: "./feature-v2" },
              },
            }
          : release,
      },
      ...(options.transaction
        ? [
            {
              enabled: options.enabled ?? true,
              release: transactionRelease(new URL("transaction/mf-manifest.json", nodeEntry).href),
            },
          ]
        : []),
      ...(options.scoring
        ? [
            {
              enabled: true,
              release: scoringRelease(new URL("scoring/mf-manifest.json", nodeEntry).href),
            },
          ]
        : []),
    ],
  };
}

const command = Command.make(
  "feature-plugin-smoke-selection",
  {
    transaction: Flag.Boolean("transaction").pipe(Flag.withDefault(false)),
    scoring: Flag.Boolean("scoring").pipe(Flag.withDefault(false)),
  },
  (options) => Console.log(JSON.stringify(featurePluginSmokeSelection(undefined, options))),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
