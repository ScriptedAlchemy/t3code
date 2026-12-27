import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "effect-rstest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExternalHistoryResponse } from "@t3tools/contracts/externalHistory";
import { defineFeatureScreenOperation } from "@t3tools/plugin-api/feature";
import {
  FeatureHistory,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import { archiveRelease } from "@t3tools/plugin-thread-context/archive-metadata";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { FeatureRuntime, layerFromSelection } from "./FeatureRuntime.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";

const environmentId = EnvironmentId.make("environment:history");
const sources: ExternalHistoryResponse = {
  operation: "sources",
  enabled: true,
  sources: [],
  unsupported: [],
};
const read = defineFeatureScreenOperation({
  localId: "read",
  version: "1",
  scope: "environment",
});

const run = Effect.fn("test.featureHistory")(function* (declared: boolean) {
  const base = archiveRelease("https://plugins.example.test/history/remoteEntry.js");
  const identity = {
    pluginId: declared ? "t3/external-history" : "example/other",
    releaseId: "v1",
    hostApiVersion: "1",
  } as const;
  const release = {
    format: 29,
    ...identity,
    effectVersion: base.effectVersion,
    reactVersion: base.reactVersion,
    operations: [{ localId: "read", version: "1", scope: "environment", access: "read" }],
    contributions: [],
    ...(declared ? { historySearch: "1" } : {}),
    artifacts: { node: base.artifacts.node },
  };
  let retained: typeof FeatureHistory.Service;
  const unused = () => Effect.die("unused");
  const featurePlugin = {
    ...identity,
    target: "node",
    ...(declared ? { historySearch: { local: unused, native: unused } } : {}),
    activate: Effect.succeed([
      implementFeatureOperation(read, () =>
        Effect.gen(function* () {
          retained = yield* FeatureHistory;
          if (!retained) return yield* Effect.fail({ message: "No history." });
          const answer = yield* retained({ operation: "sources" }).pipe(
            Effect.mapError(({ reason }) => ({ message: reason })),
          );
          return { title: answer.operation, sections: [] };
        }),
      ),
    ]),
  } satisfies ServerFeaturePlugin;
  return yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime;
    let reads = 0;
    runtime.bindHistory!(() =>
      Effect.sync(() => {
        reads++;
        return sources;
      }),
    );
    const outcome = yield* runtime
      .invoke(
        {
          ...identity,
          generation: runtime.catalog[0]!.generation!,
          requestId: "request:history",
          operationId: "read",
          operationVersion: "1",
          scope: { type: "environment", environmentId },
          input: { screenId: "search", parameters: {} },
        },
        { sessionId: "session", scopes: [AuthOrchestrationReadScope] },
      )
      .pipe(Effect.result);
    return { outcome, retained, reads: () => reads };
  }).pipe(
    Effect.provide(
      layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] }, () =>
        Promise.resolve({ featurePlugin }),
      ).pipe(
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer, FeatureStateStore.layer),
        ),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(Layer.merge(NodeCrypto.layerDigest, SecureRandom.layerWebCrypto)),
      ),
    ),
  );
});

it.effect("lends the history reader for one operation, only to a release that declares it", () =>
  Effect.gen(function* () {
    const allowed = yield* run(true);
    expect(allowed.outcome).toMatchObject({
      _tag: "Success",
      success: { value: { title: "sources" } },
    });
    expect(allowed.reads()).toBe(1);
    expect(yield* allowed.retained!({ operation: "sources" }).pipe(Effect.flip)).toEqual({
      reason: "unavailable",
    });
    expect(allowed.reads()).toBe(1);
    const other = yield* run(false);
    expect(other.retained).toBeUndefined();
    expect(other.reads()).toBe(0);
  }).pipe(Effect.scoped),
);
