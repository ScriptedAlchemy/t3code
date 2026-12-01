#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { indexRelease } from "@t3tools/plugin-index-progress/metadata";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import { transactionRelease } from "@t3tools/plugin-thread-context/transaction-metadata";
import { scoringRelease } from "@t3tools/plugin-thread-context/scoring-metadata";
import { contextNotesRelease } from "@t3tools/plugin-thread-context/context-notes-metadata";
import { contextPolicyRelease } from "@t3tools/plugin-thread-context/context-policy-metadata";
import { threadRoutingRelease } from "@t3tools/plugin-thread-context/thread-routing-metadata";
import { threadContinuationRelease } from "@t3tools/plugin-thread-context/thread-continuation-metadata";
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
    readonly composition?: boolean;
    readonly contextNotesNodeEntry?: string;
    readonly contextPolicyNodeEntry?: string;
    readonly threadRoutingNodeEntry?: string;
    readonly threadContinuationNodeEntry?: string;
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
      ...(options.composition
        ? [
            contextNotesRelease(
              options.contextNotesNodeEntry ?? "http://127.0.0.1:3108/mf-manifest.json",
            ),
            contextPolicyRelease(
              options.contextPolicyNodeEntry ?? "http://127.0.0.1:3109/mf-manifest.json",
            ),
            threadRoutingRelease(
              options.threadRoutingNodeEntry ?? "http://127.0.0.1:3110/mf-manifest.json",
            ),
            threadContinuationRelease(
              options.threadContinuationNodeEntry ?? "http://127.0.0.1:3111/mf-manifest.json",
            ),
          ].map((release) => ({ enabled: true, release }))
        : []),
    ],
  };
}

const command = Command.make(
  "feature-plugin-smoke-selection",
  {
    transaction: Flag.Boolean("transaction").pipe(Flag.withDefault(false)),
    scoring: Flag.Boolean("scoring").pipe(Flag.withDefault(false)),
    index: Flag.Boolean("index").pipe(Flag.withDefault(false)),
    composition: Flag.Boolean("composition").pipe(Flag.withDefault(false)),
  },
  ({ transaction, scoring, index, composition }) =>
    Console.log(
      JSON.stringify(
        featurePluginSmokeSelection(undefined, { transaction, scoring, index, composition }),
      ),
    ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
