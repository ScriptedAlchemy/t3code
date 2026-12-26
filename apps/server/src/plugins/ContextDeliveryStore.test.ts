import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProviderSessionId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import migrateContextDeliveries from "../persistence/FederationMigrations/137_FeatureContextDeliveries.ts";
import migrateContextHistory from "../persistence/FederationMigrations/143_FeatureContextHistory.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../persistence/Migrations.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";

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
const pluginId = "example/context";
const timestamp = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const nativeEvent = (
  sequence: number,
  nativeId: string,
  sessionId = "session:one",
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`native-event:${sequence}`),
    type: "provider-thread.updated",
    threadId: scope.threadId,
    occurredAt: timestamp,
    payload: {
      id: request().providerThreadId,
      driver: ProviderDriverKind.make("fixture"),
      providerInstanceId: ProviderInstanceId.make("instance-fixture"),
      providerSessionId: ProviderSessionId.make(sessionId),
      appThreadId: scope.threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver: ProviderDriverKind.make("fixture"), nativeId, strength: "strong" },
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      goal: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  },
});

function storageLayer(filename = ":memory:", initialize = true) {
  const database = NodeSqliteClient.layer({ filename });
  return ContextDeliveryStore.layer.pipe(
    Layer.provideMerge(
      initialize
        ? Layer.effectDiscard(
            runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD }).pipe(
              Effect.andThen(migrateContextDeliveries),
              Effect.andThen(migrateContextHistory),
            ),
          ).pipe(Layer.provideMerge(database))
        : database,
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
}

describe("context delivery journal", () => {
  it.effect("indexes retained pre-history deliveries without exposing their source text", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const page = yield* store.query(scope, pluginId, { source: { sourceId: "source:policy" } });
      expect(page).toMatchObject({ coverage: "unknown", nextCursor: null });
      expect(page.items).toHaveLength(2);
      expect(page.items.map((item) => item.receipt.status).sort()).toEqual([
        "accepted",
        "uncertain",
      ]);
      expect(new Set(page.items.map((item) => item.nativeSession.id)).size).toBe(1);
      expect(page.items.every((item) => item.nativeSession.retention === "unknown")).toBe(true);
      expect(
        page.items.every((item) => item.receipt.nativeThreadId === "native:before-history"),
      ).toBe(true);
      expect(JSON.stringify(page)).not.toContain("Keep the selected policy revision.");
      expect(
        (yield* store.read(scope)).every(
          (item) => item.plan[0]?.items[0]?.text === plan()[0]!.items[0]!.text,
        ),
      ).toBe(true);
      yield* store.eraseSource(scope, pluginId, "source:policy");
      expect((yield* store.read(scope)).every((item) => item.plan[0]?.items[0]?.text === "")).toBe(
        true,
      );
    }).pipe(
      Effect.provide(
        ContextDeliveryStore.layer.pipe(
          Layer.provideMerge(
            Layer.effectDiscard(
              Effect.gen(function* () {
                yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
                yield* migrateContextDeliveries;
                const sql = yield* SqlClient.SqlClient;
                for (const status of ["accepted", "pending"] as const) {
                  yield* sql`INSERT INTO plugin_context_deliveries
            (delivery_id, request_key, environment_id, project_id, thread_id, request_json, plan_json,
             plan_digest, status, created_at, updated_at)
            VALUES (${`legacy:${status}`}, ${`legacy-key:${status}`}, ${scope.environmentId}, ${scope.projectId},
                    ${scope.threadId}, ${JSON.stringify({ ...request(status), nativeThreadId: "native:before-history" })}, ${JSON.stringify(plan())}, ${planDigest},
              ${status}, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`;
                }
                yield* migrateContextHistory;
              }),
            ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
          ),
          Layer.provide(SecureRandom.layerWebCrypto),
        ),
      ),
    ),
  );

  it.effect(
    "finds an owner's source beyond unrelated delivery windows and confines query cursors",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const original = yield* store.begin(yield* projectContextTurn(request("retained")), plan());
        yield* store.settle(original, "accepted");
        for (let index = 0; index < 105; index++) {
          const deliveryId = yield* store.begin(
            yield* projectContextTurn(request(`unrelated:${index}`)),
            plan().map((entry) => ({
              ...entry,
              pluginId: "example/other",
            })),
          );
          yield* store.settle(deliveryId, "accepted");
        }
        const page = yield* store.query(scope, pluginId, {
          source: { sourceId: "source:policy" },
          limit: 1,
        });
        expect(page).toMatchObject({
          coverage: "complete",
          nextCursor: null,
          items: [{ receipt: { deliveryId: original, status: "accepted" } }],
        });
        expect(
          yield* store.query(
            { ...scope, environmentId: EnvironmentId.make("environment:other") },
            pluginId,
            {},
          ),
        ).toMatchObject({ items: [], coverage: "complete" });
        const other = yield* store.query(scope, "example/other", { limit: 1 });
        expect(other.nextCursor).not.toBeNull();
        expect(
          yield* store.query(scope, pluginId, { cursor: other.nextCursor! }).pipe(Effect.flip),
        ).toMatchObject({ reason: "invalid-query" });
        expect(JSON.stringify(page)).not.toContain("Keep the selected policy revision.");
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect(
    "filters attempts by message before pagination and binds the filter to the cursor",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        for (const key of ["same", "retry", "unrelated"]) yield* projectContextTurn(request(key));
        const { messageId } = request("same");
        const first = yield* store.begin(request("same"), plan());
        yield* store.settle(first, "accepted");
        const retry = yield* store.begin({ ...request("retry"), messageId }, plan("revision:2"));
        yield* store.settle(retry, "uncertain");
        const other = yield* store.begin(request("unrelated"), plan());
        yield* store.settle(other, "accepted");
        const page = yield* store.query(scope, pluginId, { messageId, limit: 1 });
        expect(page.items.map((row) => row.receipt.deliveryId)).toEqual([retry]);
        expect(page.nextCursor).not.toBeNull();
        const cursor = page.nextCursor!;
        const older = yield* store.query(scope, pluginId, { messageId, cursor });
        expect(older.items.map((row) => row.receipt.deliveryId)).toEqual([first]);
        expect(older.nextCursor).toBeNull();
        expect(yield* store.query(scope, pluginId, { cursor }).pipe(Effect.flip)).toMatchObject({
          reason: "invalid-query",
        });
        expect(
          yield* store
            .query(scope, pluginId, { cursor, messageId: request("unrelated").messageId })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "invalid-query" });
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("pins history pages while settlement advances the durable observation feed", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      for (const key of ["first-page", "second-page", "newer-than-watermark"])
        yield* projectContextTurn(request(key));
      const first = yield* store.begin(request("first-page"), plan());
      const second = yield* store.begin(request("second-page"), plan());
      const before = yield* store.observations(scope, pluginId, {});
      const page = yield* store.query(scope, pluginId, { limit: 1 });
      expect(page.items[0]?.receipt.deliveryId).toBe(second);
      yield* store.settle(first, "accepted");
      const third = yield* store.begin(request("newer-than-watermark"), plan());
      const remainder = yield* store.query(scope, pluginId, { cursor: page.nextCursor!, limit: 1 });
      expect(remainder).toMatchObject({
        watermark: page.watermark,
        nextCursor: null,
        items: [{ receipt: { deliveryId: first, status: "uncertain" } }],
      });
      const after = yield* store.observations(scope, pluginId, { cursor: before.cursor });
      expect(after.items.map((item) => [item.receipt.deliveryId, item.receipt.status])).toEqual([
        [first, "accepted"],
        [third, "uncertain"],
      ]);
      yield* store.settle(first, "accepted");
      expect((yield* store.observations(scope, pluginId, { cursor: after.cursor })).items).toEqual(
        [],
      );
      expect(
        yield* store.observations({ ...scope, threadId: ThreadId.make("thread:other") }, pluginId, {
          cursor: after.cursor,
        }),
      ).toMatchObject({ items: [], resync: "invalid-cursor" });
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect(
    "erases indexed source copies without code, fences late preparation, and retains replay protection",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sql = yield* SqlClient.SqlClient;
        const other = plan().map((entry) => ({
          ...entry,
          pluginId: "example/other",
          items: entry.items.map((item) => ({ ...item, text: "Other owner survives." })),
        }));
        for (const key of ["erased-accepted", "erased-pending", "late-erased-source"])
          yield* projectContextTurn(request(key));
        const accepted = yield* store.begin(request("erased-accepted"), [...plan(), ...other]);
        yield* store.settle(accepted, "accepted");
        yield* store.begin(request("erased-pending"), plan());
        const page = yield* store.query(scope, pluginId, { limit: 1 });
        const observations = yield* store.observations(scope, pluginId, {});
        yield* store.eraseSource(scope, pluginId, "source:policy");
        const rows = yield* sql<{
          plan_json: string;
        }>`SELECT plan_json FROM plugin_context_deliveries`;
        expect(JSON.stringify(rows)).not.toContain("Keep the selected policy revision.");
        expect(JSON.stringify(rows)).toContain("Other owner survives.");
        expect(
          yield* store.begin(request("erased-accepted"), plan()).pipe(Effect.flip),
        ).toMatchObject({ reason: "already-delivered" });
        expect(
          yield* store.begin(request("late-erased-source"), plan()).pipe(Effect.flip),
        ).toMatchObject({ reason: "stale" });
        expect(yield* store.query(scope, pluginId, { cursor: page.nextCursor! })).toMatchObject({
          items: [],
          coverage: "expired",
        });
        expect(
          yield* store.observations(scope, pluginId, { cursor: observations.cursor }),
        ).toMatchObject({ items: [], resync: "expired" });
        const erased = yield* store.query(scope, pluginId, {
          source: { sourceId: "source:policy" },
        });
        expect(erased.items.every((entry) => entry.contentErased)).toBe(true);
        const watermark = erased.watermark;
        yield* store.eraseSource(scope, pluginId, "source:policy");
        expect((yield* store.query(scope, pluginId, {})).watermark).toBe(watermark);
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect(
    "records native identity and unknown compaction retention without conflating reused native IDs",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        for (const key of ["native", "current-native", "after-boundary"])
          yield* projectContextTurn(request(key));
        const deliveryId = yield* store.begin(request("native"), plan());
        yield* store.settle(deliveryId, "accepted");
        yield* store.recordHostEvents([nativeEvent(1, "native:reused")]);
        const original = (yield* store.query(scope, pluginId, {})).items[0]!;
        expect(original.nativeSession).toMatchObject({
          continuityEpoch: 0,
          nativeThreadId: "native:reused",
          retention: "unknown",
        });
        yield* store.recordHostEvents([nativeEvent(2, "native:reused", "session:replacement")]);
        const boundary = (yield* store.query(scope, pluginId, {})).items[0]!;
        expect(boundary.nativeSession).toEqual(original.nativeSession);
        expect(boundary.nativeBoundary).toMatchObject({
          reason: "replaced",
          session: {
            id: original.nativeSession.id,
            continuityEpoch: 1,
            retention: "unknown",
          },
        });
        const compaction: OrchestrationV2StoredEvent = {
          sequence: 3,
          commandId: null,
          event: {
            id: EventId.make("compaction:event"),
            threadId: scope.threadId,
            occurredAt: timestamp,
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make("compaction:item"),
              type: "compaction",
              threadId: scope.threadId,
              runId: null,
              nodeId: null,
              providerThreadId: request().providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: "Compacted",
              startedAt: timestamp,
              completedAt: timestamp,
              updatedAt: timestamp,
              driver: ProviderDriverKind.make("fixture"),
            },
          },
        };
        yield* store.recordHostEvents([compaction]);
        const compacted = (yield* store.query(scope, pluginId, {})).items[0]!;
        expect(compacted.nativeBoundary).toMatchObject({
          reason: "compacted",
          session: { continuityEpoch: 2, retention: "unknown" },
        });
        expect(yield* store.readNativeSession(request("current-native"))).toMatchObject({
          id: original.nativeSession.id,
          continuityEpoch: 2,
          retention: "unknown",
        });
        expect(
          yield* store.query(scope, pluginId, { nativeSession: { id: "unknown-session" } }),
        ).toMatchObject({ items: [], coverage: "unknown" });
        const watermark = (yield* store.observations(scope, pluginId, {})).watermark;
        yield* store.recordHostEvents([{ ...compaction, sequence: 4 }]);
        expect((yield* store.observations(scope, pluginId, {})).watermark).toBe(watermark);
        yield* store.begin(
          { ...request("after-boundary"), nativeThreadId: "native:reused" },
          plan(),
        );
        expect(
          (yield* store.query(scope, pluginId, {
            nativeSession: { id: original.nativeSession.id, continuityEpoch: 0 },
          })).items,
        ).toHaveLength(1);
        expect(
          (yield* store.query(scope, pluginId, {
            nativeSession: { id: original.nativeSession.id, continuityEpoch: 2 },
          })).items,
        ).toHaveLength(1);
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("retains exact source revisions and treats an unresolved send as uncertain", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const original = yield* projectContextTurn(request());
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
        yield* projectContextTurn(request());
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
      yield* projectContextTurn(request());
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
        yield* projectContextTurn(request());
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
        yield* projectContextTurn(request("same-turn", owner));
        const id = yield* store.begin(request("same-turn", owner), plan());
        deliveryIds.push(id);
        yield* store.settle(id, "accepted");
      }
      expect(new Set(deliveryIds).size).toBe(owners.length);
      for (const [index, owner] of owners.entries()) {
        yield* projectContextTurn(request("same-turn", owner));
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
        for (const key of ["pending", "accepted", "unsent", "dropped"])
          yield* projectContextTurn(request(key));
        const pending = yield* store.begin(request("pending"), plan("revision:pending"));
        const accepted = yield* store.begin(request("accepted"), plan("revision:accepted"));
        const unsent = yield* store.begin(request("unsent"), plan("revision:unsent"));
        const dropped = yield* store.begin(request("dropped"), plan("revision:dropped"));
        yield* store.settle(accepted, "accepted");
        yield* store.settle(unsent, "unsent");
        yield* store.settle(dropped, "dropped");
        return {
          ids: { pending, accepted, unsent, dropped },
          observations: yield* store.observations(scope, pluginId, { limit: 2 }),
        };
      }).pipe(Effect.provide(storageLayer(filename)), Effect.scoped);

      yield* Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const reopened = yield* store.read(scope);
        expect(reopened).toHaveLength(4);
        for (const [state, deliveryId] of Object.entries(receipts.ids)) {
          expect(reopened.find((entry) => entry.deliveryId === deliveryId)).toMatchObject({
            status: state === "pending" ? "uncertain" : state,
            request: request(state),
            plan: plan(`revision:${state}`),
          });
        }
        const catchup = yield* store.observations(scope, pluginId, {
          cursor: receipts.observations.cursor,
        });
        expect(catchup.items).toHaveLength(5);
        expect(catchup.items.at(-1)?.receipt.status).toBe("dropped");
        expect(
          (yield* store.query(scope, pluginId, {
            source: { sourceId: "source:policy", sourceRevision: "revision:accepted" },
          })).items,
        ).toMatchObject([{ receipt: { deliveryId: receipts.ids.accepted, status: "accepted" } }]);
        expect(yield* store.begin(request("pending"), plan()).pipe(Effect.flip)).toMatchObject({
          reason: "uncertain",
        });
        expect(yield* store.begin(request("accepted"), plan()).pipe(Effect.flip)).toMatchObject({
          reason: "already-delivered",
        });
        expect(yield* store.begin(request("unsent"), plan())).not.toBe(receipts.ids.unsent);
        expect(yield* store.begin(request("dropped"), plan())).not.toBe(receipts.ids.dropped);
      }).pipe(Effect.provide(storageLayer(filename, false)), Effect.scoped);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
