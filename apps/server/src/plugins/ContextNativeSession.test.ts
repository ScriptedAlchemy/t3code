import { describe, expect, it } from "effect-rstest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import migrateContextDeliveries from "../persistence/FederationMigrations/137_FeatureContextDeliveries.ts";
import migrateContextHistory from "../persistence/FederationMigrations/143_FeatureContextHistory.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../persistence/Migrations.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";

const scope = {
  environmentId: EnvironmentId.make("environment:native-session"),
  projectId: ProjectId.make("project:native-session"),
  threadId: ThreadId.make("thread:native-session"),
};
const providerThreadId = ProviderThreadId.make("provider-thread:native-session");
const driver = ProviderDriverKind.make("fixture");
const pluginId = "example/context";
const timestamp = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");

const request = (key: string): FeatureContextRequest => ({
  scope,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId,
  phase: "start",
  text: "Use the approved context.",
});

const plan: ReadonlyArray<ContextDeliveryStore.ContextPlanEntry> = [
  {
    pluginId,
    releaseId: "context-v1",
    generation: "activation:1",
    contributorId: "instructions",
    contributorVersion: 1,
    items: [
      {
        localId: "policy",
        sourceId: "source:policy",
        sourceRevision: "revision:1",
        text: "Keep the selected policy revision.",
      },
    ],
  },
];

const nativeEvent = (
  sequence: number,
  nativeId: string,
  sessionId = "session:one",
  status: "active" | "closed" = "active",
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`native-event:${sequence}:${nativeId}`),
    type: "provider-thread.updated",
    threadId: scope.threadId,
    occurredAt: timestamp,
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId: ProviderInstanceId.make("instance-fixture"),
      providerSessionId: ProviderSessionId.make(sessionId),
      appThreadId: scope.threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId, strength: "strong" },
      nativeConversationHeadRef: null,
      status,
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

const compactionEvent = (
  sequence: number,
  item: string,
  status: "running" | "completed" = "completed",
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`compaction-event:${sequence}`),
    type: "turn-item.updated",
    threadId: scope.threadId,
    occurredAt: timestamp,
    payload: {
      id: TurnItemId.make(`compaction:${item}`),
      type: "compaction",
      threadId: scope.threadId,
      runId: null,
      nodeId: null,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status,
      title: "Compaction",
      startedAt: timestamp,
      completedAt: status === "completed" ? timestamp : null,
      updatedAt: timestamp,
      driver,
    },
  },
});

const rolledBackEvent = (sequence: number, key: string): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`rolled-back-event:${sequence}`),
    type: "run.updated",
    threadId: scope.threadId,
    runId: request(key).runId,
    occurredAt: timestamp,
    payload: {
      id: request(key).runId,
      threadId: scope.threadId,
      ordinal: 1,
      providerInstanceId: ProviderInstanceId.make("instance-fixture"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("instance-fixture"),
        model: "fixture-model",
      },
      providerThreadId,
      userMessageId: request(key).messageId,
      rootNodeId: NodeId.make(`node:${key}`),
      activeAttemptId: request(key).attemptId,
      status: "rolled_back",
      requestedAt: timestamp,
      startedAt: timestamp,
      completedAt: timestamp,
      checkpointId: null,
      contextHandoffId: null,
    },
  },
});

function storageLayer() {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  return ContextDeliveryStore.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(
        runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD }).pipe(
          Effect.andThen(migrateContextDeliveries),
          Effect.andThen(migrateContextHistory),
        ),
      ).pipe(Layer.provideMerge(database)),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
}

describe("context native sessions", () => {
  it.effect("advances only on replacement, not on first native identification", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const turn = request("identity");
      yield* projectContextTurn(turn);
      const deliveryId = yield* store.begin(turn, plan);
      yield* store.settle(deliveryId, "accepted");
      const initial = yield* store.readNativeSession(turn);
      expect(initial.continuityEpoch).toBe(0);
      expect(initial.nativeThreadId).toBeUndefined();
      const before = yield* store.observations(scope, pluginId, {});

      yield* store.recordHostEvents([nativeEvent(1, "native:first")]);
      const identified = { ...initial, nativeThreadId: "native:first", retention: "unknown" };
      expect(yield* store.readNativeSession(turn)).toEqual(identified);

      yield* store.recordHostEvents([nativeEvent(2, "native:second")]);
      const replaced = { ...identified, continuityEpoch: 1, nativeThreadId: "native:second" };
      expect(yield* store.readNativeSession(turn)).toEqual(replaced);
      const feed = yield* store.observations(scope, pluginId, { cursor: before.cursor });
      expect(feed.items.map((item) => item.nativeBoundary)).toEqual([
        { reason: "identified", session: identified },
        { reason: "replaced", session: replaced },
      ]);
      expect((yield* store.query(scope, pluginId, {})).items).toMatchObject([
        {
          nativeSession: identified,
          nativeBoundary: { reason: "replaced", session: replaced },
          receipt: { deliveryId, nativeThreadId: "native:first", status: "accepted" },
        },
      ]);
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("records each completed compaction once even when replayed at a higher sequence", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const turn = { ...request("compactions"), nativeThreadId: "native:compactions" };
      yield* projectContextTurn(turn);
      const deliveryId = yield* store.begin(turn, plan);
      yield* store.settle(deliveryId, "accepted");
      const initial = yield* store.readNativeSession(turn);
      const before = yield* store.observations(scope, pluginId, {});

      yield* store.recordHostEvents([compactionEvent(1, "first", "running")]);
      expect(yield* store.readNativeSession(turn)).toEqual(initial);
      const completed = compactionEvent(2, "first");
      yield* store.recordHostEvents([completed]);
      const first = { ...initial, continuityEpoch: 1 };
      expect(yield* store.readNativeSession(turn)).toEqual(first);
      const compacted = yield* store.observations(scope, pluginId, { cursor: before.cursor });
      expect(compacted.items.map((item) => item.nativeBoundary)).toEqual([
        { reason: "compacted", session: first },
      ]);

      const replays = [completed, { ...completed, sequence: 3 }, compactionEvent(4, "first")];
      for (const replay of replays) {
        yield* store.recordHostEvents([replay]);
        expect(yield* store.readNativeSession(turn)).toEqual(first);
        const feed = yield* store.observations(scope, pluginId, { cursor: compacted.cursor });
        expect(feed).toMatchObject({ items: [], watermark: compacted.watermark });
      }

      yield* store.recordHostEvents([compactionEvent(5, "second")]);
      const second = { ...first, continuityEpoch: 2 };
      expect(yield* store.readNativeSession(turn)).toEqual(second);
      const feed = yield* store.observations(scope, pluginId, { cursor: compacted.cursor });
      expect(feed.items.map((item) => item.nativeBoundary)).toEqual([
        { reason: "compacted", session: second },
      ]);
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect.each(["replacement", "close"] as const)(
    "ignores a compaction completed after a native session %s",
    (boundary) =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const turn = { ...request("late"), nativeThreadId: "native:before" };
        yield* projectContextTurn(turn);
        const deliveryId = yield* store.begin(turn, plan);
        yield* store.settle(deliveryId, "accepted");
        yield* store.recordHostEvents([
          compactionEvent(1, "late", "running"),
          boundary === "replacement"
            ? nativeEvent(2, "native:after")
            : nativeEvent(2, turn.nativeThreadId, "session:one", "closed"),
        ]);
        const current = yield* store.readNativeSession(turn);
        const before = yield* store.observations(scope, pluginId, {});
        yield* store.recordHostEvents([
          compactionEvent(3, "late", "running"),
          compactionEvent(4, "late"),
        ]);
        expect(yield* store.readNativeSession(turn)).toEqual(current);
        expect(
          (yield* store.observations(scope, pluginId, { cursor: before.cursor })).items,
        ).toEqual([]);
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("records a provider session replacement and a subsequent close exactly once", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const turn = { ...request("close"), nativeThreadId: "native:unchanged" };
      yield* projectContextTurn(turn);
      const deliveryId = yield* store.begin(turn, plan);
      yield* store.settle(deliveryId, "accepted");
      yield* store.recordHostEvents([nativeEvent(1, turn.nativeThreadId)]);
      const initial = yield* store.readNativeSession(turn);
      const before = yield* store.observations(scope, pluginId, {});

      yield* store.recordHostEvents([nativeEvent(2, turn.nativeThreadId, "session:two")]);
      const replaced = { ...initial, continuityEpoch: 1 };
      expect(yield* store.readNativeSession(turn)).toEqual(replaced);
      yield* store.recordHostEvents([
        nativeEvent(3, turn.nativeThreadId, "session:two", "closed"),
        nativeEvent(4, turn.nativeThreadId, "session:two", "closed"),
      ]);
      const closed = { ...replaced, continuityEpoch: 2 };
      expect(yield* store.readNativeSession(turn)).toEqual(closed);
      const feed = yield* store.observations(scope, pluginId, { cursor: before.cursor });
      expect(feed.items.map((item) => item.nativeBoundary)).toEqual([
        { reason: "replaced", session: replaced },
        { reason: "closed", session: closed },
      ]);
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("ignores older and equal core sequences without rolling native identity back", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const turn = { ...request("out-of-order"), nativeThreadId: "native:previous" };
      yield* projectContextTurn(turn);
      yield* store.begin(turn, plan);
      yield* store.recordHostEvents([nativeEvent(10, "native:current")]);
      const current = yield* store.readNativeSession(turn);
      expect(current).toMatchObject({ continuityEpoch: 1, nativeThreadId: "native:current" });
      const before = yield* store.observations(scope, pluginId, {});

      yield* store.recordHostEvents([
        nativeEvent(12, "native:current"),
        nativeEvent(11, "native:previous"),
        nativeEvent(12, "native:conflicting"),
        compactionEvent(9, "late"),
      ]);
      expect(yield* store.readNativeSession(turn)).toEqual(current);
      expect(yield* store.observations(scope, pluginId, { cursor: before.cursor })).toMatchObject({
        items: [],
        watermark: before.watermark,
      });

      yield* store.recordHostEvents([compactionEvent(13, "late")]);
      const compacted = { ...current, continuityEpoch: 2 };
      expect(yield* store.readNativeSession(turn)).toEqual(compacted);
      const feed = yield* store.observations(scope, pluginId, { cursor: before.cursor });
      expect(feed.items.map((item) => item.nativeBoundary)).toEqual([
        { reason: "compacted", session: compacted },
      ]);
    }).pipe(Effect.provide(storageLayer())),
  );

  // Rewinding to a kept turn, Codex, Claude, Cursor and OpenCode 2 stay on the native thread.
  // ACP agents, OpenCode and Pi continue on another one.
  it.effect.each([
    { nativeId: "native:rewound", reason: "rolled-back" },
    { nativeId: "native:fork", reason: "replaced" },
  ])("forgets what rolled-back turns were told exactly once ($reason)", ({ nativeId, reason }) =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const deliver = Effect.fnUntraced(function* (key: string, nativeThreadId: string) {
        const turn = { ...request(key), nativeThreadId };
        yield* projectContextTurn(turn);
        yield* store.settle(yield* store.begin(turn, plan), "accepted");
      });
      yield* store.recordHostEvents([nativeEvent(1, "native:rewound")]);
      for (const key of ["kept", "second", "third"]) yield* deliver(key, "native:rewound");
      const told = yield* store.readNativeSession(request("kept"));
      const before = yield* store.observations(scope, pluginId, {});

      yield* store.recordHostEvents([
        nativeEvent(2, nativeId),
        rolledBackEvent(3, "second"),
        rolledBackEvent(4, "third"),
      ]);
      const session = yield* store.readNativeSession(request("kept"));
      expect(session).toEqual({
        ...told,
        nativeThreadId: nativeId,
        continuityEpoch: told.continuityEpoch + 1,
      });
      const nativeSession = { id: session.id, continuityEpoch: session.continuityEpoch };
      expect(yield* store.query(scope, pluginId, { nativeSession })).toMatchObject({
        items: [],
        coverage: "complete",
      });
      const feed = yield* store.observations(scope, pluginId, { cursor: before.cursor });
      expect(feed.items.map((item) => item.nativeBoundary)).toEqual([{ reason, session }]);

      yield* deliver("after", nativeId);
      const restarted = yield* ContextDeliveryStore.ContextDeliveryStore.pipe(
        Effect.provide(
          Layer.fresh(ContextDeliveryStore.layer).pipe(Layer.provide(SecureRandom.layerWebCrypto)),
        ),
      );
      for (const events of [
        [rolledBackEvent(3, "second"), rolledBackEvent(4, "third")],
        [rolledBackEvent(5, "second"), rolledBackEvent(6, "third")],
      ])
        yield* restarted.recordHostEvents(events);
      expect(yield* restarted.readNativeSession(request("kept"))).toEqual(session);
      expect((yield* restarted.query(scope, pluginId, { nativeSession })).items).toHaveLength(1);
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("reads history holding a boundary reason from a newer build", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const sql = yield* SqlClient.SqlClient;
      const turn = { ...request("newer"), nativeThreadId: "native:rewound" };
      yield* projectContextTurn(turn);
      yield* store.settle(yield* store.begin(turn, plan), "accepted");
      yield* store.recordHostEvents([rolledBackEvent(1, "newer")]);
      yield* sql`UPDATE plugin_context_history SET observation_json =
        json_set(observation_json, '$.nativeBoundary.reason', 'added-later')
        WHERE json_extract(observation_json, '$.kind') = 'native-boundary'`;

      const session = yield* store.readNativeSession(turn);
      const boundary = {
        kind: "native-boundary",
        nativeSession: { continuityEpoch: 0 },
        nativeBoundary: { reason: "unknown", session },
      };
      expect(yield* store.query(scope, pluginId, {})).toMatchObject({ items: [boundary] });
      expect((yield* store.observations(scope, pluginId, {})).items.at(-1)).toMatchObject(boundary);
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("keeps an unsettled receipt uncertain in both delivery and boundary observations", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const turn = { ...request("pending"), nativeThreadId: "native:pending" };
      yield* projectContextTurn(turn);
      const deliveryId = yield* store.begin(turn, plan);
      const receipt = { deliveryId, status: "uncertain" };
      const nativeSession = yield* store.readNativeSession(turn);
      expect(nativeSession.retention).toBe("unknown");

      yield* store.recordHostEvents([compactionEvent(1, "pending")]);
      expect(yield* Effect.flip(store.checkSources([], undefined, deliveryId))).toMatchObject({
        reason: "stale",
      });
      const boundary = {
        kind: "native-boundary",
        receipt,
        nativeSession,
        nativeBoundary: {
          reason: "compacted",
          session: { ...nativeSession, continuityEpoch: 1 },
        },
      };
      expect(yield* store.query(scope, pluginId, {})).toMatchObject({
        coverage: "unknown",
        items: [boundary],
      });
      const feed = yield* store.observations(scope, pluginId, {});
      expect(feed.items).toMatchObject([{ kind: "delivery", receipt, nativeSession }, boundary]);
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("creates scoped sessions before delivery and tracks later host events", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const turn = { ...request("no-deliveries"), nativeThreadId: "native:given" };
      yield* projectContextTurn(turn);
      const session = yield* store.readNativeSession(turn);
      expect(session).toMatchObject({
        continuityEpoch: 0,
        nativeThreadId: turn.nativeThreadId,
        retention: "unknown",
      });
      yield* projectContextTurn(request("different-turn"));
      expect(yield* store.readNativeSession(request("different-turn"))).toEqual(session);

      const otherThread = { ...turn, scope: { ...scope, threadId: ThreadId.make("thread:other") } };
      const otherProvider = {
        ...turn,
        providerThreadId: ProviderThreadId.make("provider-thread:other"),
      };
      const sessionIds = [session.id];
      for (const other of [
        { ...turn, scope: { ...scope, environmentId: EnvironmentId.make("environment:other") } },
        { ...turn, scope: { ...scope, projectId: ProjectId.make("project:other") } },
        otherThread,
        otherProvider,
      ]) {
        yield* projectContextTurn(other);
        const scoped = yield* store.readNativeSession(other);
        expect(scoped).toEqual({ ...session, id: scoped.id });
        sessionIds.push(scoped.id);
      }
      expect(new Set(sessionIds).size).toBe(sessionIds.length);

      yield* store.recordHostEvents([nativeEvent(1, "native:later")]);
      expect(yield* store.readNativeSession(turn)).toEqual({
        ...session,
        continuityEpoch: 1,
        nativeThreadId: "native:later",
      });
      for (const other of [otherThread, otherProvider]) {
        yield* projectContextTurn(other);
        expect(yield* store.readNativeSession(other)).toMatchObject({
          continuityEpoch: 0,
          nativeThreadId: turn.nativeThreadId,
        });
      }
      const page = yield* store.query(scope, pluginId, { nativeSession: { id: session.id } });
      expect(page).toMatchObject({ coverage: "complete", items: [] });
      expect((yield* store.observations(scope, pluginId, {})).items).toEqual([]);
    }).pipe(Effect.provide(storageLayer())),
  );
});
