#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { indexRelease } from "@t3tools/plugin-index-progress/metadata";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import { transactionRelease } from "@t3tools/plugin-thread-context/transaction-metadata";
import { scoringRelease } from "@t3tools/plugin-thread-context/scoring-metadata";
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
    readonly transactionNodeEntry?: string;
    readonly scoring?: boolean;
    readonly scoringNodeEntry?: string;
    readonly index?: boolean;
    readonly indexNodeEntry?: string;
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
              enabled: true,
              release: transactionRelease(
                options.transactionNodeEntry ?? "http://127.0.0.1:3104/mf-manifest.json",
              ),
            },
          ]
        : []),
      ...(options.scoring
        ? [
            {
              enabled: true,
              release: scoringRelease(
                options.scoringNodeEntry ?? "http://127.0.0.1:3105/mf-manifest.json",
              ),
            },
          ]
        : []),
      ...(options.index
        ? [
            {
              enabled: true,
              release: indexRelease(
                options.indexNodeEntry ?? "http://127.0.0.1:3107/mf-manifest.json",
              ),
            },
          ]
        : []),
    ],
  };
}

const command = Command.make(
  "feature-plugin-smoke-selection",
  {
    transaction: Flag.Boolean("transaction"),
    scoring: Flag.Boolean("scoring"),
    index: Flag.Boolean("index"),
  },
  ({ transaction, scoring, index }) =>
    Console.log(
      JSON.stringify(featurePluginSmokeSelection(undefined, { transaction, scoring, index })),
    ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
