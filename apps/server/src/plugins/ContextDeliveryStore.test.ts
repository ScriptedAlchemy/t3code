import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type PluginOperationScope,
} from "@t3tools/contracts";
import type { FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";

import migrateContextDeliveries from "../persistence/FederationMigrations/137_FeatureContextDeliveries.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";

const scope = {
  environmentId: EnvironmentId.make("environment:context-deliveries"),
  projectId: ProjectId.make("project:context-deliveries"),
  threadId: ThreadId.make("thread:context-deliveries"),
};

const request = (key = "first", owner: PluginOperationScope = scope): FeatureContextRequest => ({
  scope: owner,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId: ProviderThreadId.make("provider-thread:context-deliveries"),
  phase: "start",
  text: "Use the approved context.",
});

const plan = (
  sourceRevision = "revision:1",
): ReadonlyArray<ContextDeliveryStore.ContextPlanEntry> => [
  {
    pluginId: "example/context",
    releaseId: "context-v1",
    generation: "activation:1",
    contributorId: "instructions",
    contributorVersion: 1,
    items: [
      {
        localId: "policy",
        sourceId: "source:policy",
        sourceRevision,
        text: "Keep the selected policy revision.",
      },
    ],
  },
];

const planDigest = "feature-7bd4d7412ad8a3f457e4189c1bca39790699211689290183430ceb9dc2ad6e62";

function storageLayer(filename = ":memory:", initialize = true) {
  const database = NodeSqliteClient.layer({ filename });
  return ContextDeliveryStore.layer.pipe(
    Layer.provideMerge(
      initialize
        ? Layer.effectDiscard(migrateContextDeliveries).pipe(Layer.provideMerge(database))
        : database,
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
}

describe("context delivery journal", () => {
  it.effect("retains exact source revisions and treats an unresolved send as uncertain", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const original = request();
      const selected = plan();
      const deliveryId = yield* store.begin(original, selected);
      expect(yield* store.read(scope)).toEqual([
        {
          deliveryId,
          request: original,
          plan: selected,
          planDigest,
          status: "uncertain",
        },
      ]);
      expect(yield* store.begin(original, plan("revision:2")).pipe(Effect.flip)).toMatchObject({
        reason: "uncertain",
      });
      yield* store.settle(deliveryId, "accepted");
      expect(yield* store.begin(original, plan("revision:2")).pipe(Effect.flip)).toMatchObject({
        reason: "already-delivered",
      });
      expect((yield* store.read(scope))[0]).toMatchObject({
        status: "accepted",
        planDigest,
        plan: [{ items: [{ sourceRevision: "revision:1" }] }],
      });
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect.each(["unsent", "dropped"] as const)(
    "allows an explicit retry after %s without replacing the original receipt",
    (status) =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const original = yield* store.begin(request(), plan());
        yield* store.settle(original, status);
        const retry = yield* store.begin(request(), plan("revision:2"));
        expect(retry).not.toBe(original);
        yield* store.settle(retry, "accepted");
        const receipts = yield* store.read(scope);
        expect(receipts).toHaveLength(2);
        expect(receipts.find((entry) => entry.deliveryId === original)).toMatchObject({
          status,
          plan: [{ items: [{ sourceRevision: "revision:1" }] }],
        });
        expect(receipts.find((entry) => entry.deliveryId === retry)).toMatchObject({
          status: "accepted",
          plan: [{ items: [{ sourceRevision: "revision:2" }] }],
        });
        expect(yield* store.begin(request(), plan()).pipe(Effect.flip)).toMatchObject({
          reason: "already-delivered",
        });
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("admits only one concurrent attempt for the same persisted turn", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const firstReady = yield* Deferred.make<void>();
      const secondReady = yield* Deferred.make<void>();
      const start = yield* Deferred.make<void>();
      const attempt = (ready: Deferred.Deferred<void>) =>
        Deferred.succeed(ready, undefined).pipe(
          Effect.andThen(Deferred.await(start)),
          Effect.andThen(store.begin(request(), plan())),
          Effect.result,
          Effect.forkChild,
        );
      const first = yield* attempt(firstReady);
      const second = yield* attempt(secondReady);
      yield* Deferred.await(firstReady);
      yield* Deferred.await(secondReady);
      yield* Deferred.succeed(start, undefined);
      const outcomes = [yield* Fiber.join(first), yield* Fiber.join(second)];
      expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
      const rejected = outcomes.find(Result.isFailure);
      expect(rejected?._tag === "Failure" ? rejected.failure.reason : undefined).toBe("uncertain");
      expect(yield* store.read(scope)).toHaveLength(1);
    }).pipe(Effect.provide(storageLayer()), Effect.scoped),
  );

  it.effect.each(["drop-first", "accept-first"] as const)(
    "keeps a dropped delivery terminal when provider acceptance races it (%s)",
    (order) =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const deliveryId = yield* store.begin(request(), plan());
        const waiting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const later = yield* Deferred.succeed(waiting, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(store.settle(deliveryId, order === "drop-first" ? "accepted" : "dropped")),
          Effect.forkChild,
        );
        yield* Deferred.await(waiting);
        yield* store.settle(deliveryId, order === "drop-first" ? "dropped" : "accepted");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(later);
        expect((yield* store.read(scope))[0]?.status).toBe("dropped");
        yield* store.settle(deliveryId, "uncertain");
        yield* store.settle(deliveryId, "accepted");
        expect((yield* store.read(scope))[0]?.status).toBe("dropped");
        expect(yield* store.begin(request(), plan("revision:2"))).not.toBe(deliveryId);
      }).pipe(Effect.provide(storageLayer()), Effect.scoped),
  );

  it.effect("isolates both reads and duplicate detection by environment, project, and thread", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const owners = [
        scope,
        { ...scope, environmentId: EnvironmentId.make("environment:other") },
        { ...scope, projectId: ProjectId.make("project:other") },
        { ...scope, threadId: ThreadId.make("thread:other") },
      ];
      const deliveryIds: string[] = [];
      for (const owner of owners) {
        const id = yield* store.begin(request("same-turn", owner), plan());
        deliveryIds.push(id);
        yield* store.settle(id, "accepted");
      }
      expect(new Set(deliveryIds).size).toBe(owners.length);
      for (const [index, owner] of owners.entries()) {
        expect(yield* store.read(owner)).toEqual([
          {
            deliveryId: deliveryIds[index],
            request: request("same-turn", owner),
            plan: plan(),
            planDigest,
            status: "accepted",
          },
        ]);
        expect(
          yield* store.begin(request("same-turn", owner), plan()).pipe(Effect.flip),
        ).toMatchObject({ reason: "already-delivered" });
      }
      expect(yield* store.read({ ...scope, threadId: ThreadId.make("thread:unrelated") })).toEqual(
        [],
      );
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("reopens SQLite with pending sends uncertain and retryable outcomes preserved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "context-deliveries-reopen-" });
      const filename = path.join(directory, "deliveries.sqlite");
      const receipts = yield* Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const pending = yield* store.begin(request("pending"), plan("revision:pending"));
        const accepted = yield* store.begin(request("accepted"), plan("revision:accepted"));
        const unsent = yield* store.begin(request("unsent"), plan("revision:unsent"));
        const dropped = yield* store.begin(request("dropped"), plan("revision:dropped"));
        yield* store.settle(accepted, "accepted");
        yield* store.settle(unsent, "unsent");
        yield* store.settle(dropped, "dropped");
        return { pending, accepted, unsent, dropped };
      }).pipe(Effect.provide(storageLayer(filename)), Effect.scoped);

      yield* Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const reopened = yield* store.read(scope);
        expect(reopened).toHaveLength(4);
        for (const [state, deliveryId] of Object.entries(receipts)) {
          expect(reopened.find((entry) => entry.deliveryId === deliveryId)).toMatchObject({
            status: state === "pending" ? "uncertain" : state,
            request: request(state),
            plan: plan(`revision:${state}`),
          });
        }
        expect(yield* store.begin(request("pending"), plan()).pipe(Effect.flip)).toMatchObject({
          reason: "uncertain",
        });
        expect(yield* store.begin(request("accepted"), plan()).pipe(Effect.flip)).toMatchObject({
          reason: "already-delivered",
        });
        expect(yield* store.begin(request("unsent"), plan())).not.toBe(receipts.unsent);
        expect(yield* store.begin(request("dropped"), plan())).not.toBe(receipts.dropped);
      }).pipe(Effect.provide(storageLayer(filename, false)), Effect.scoped);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
