import { assert, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type ThreadPolicyApprovalStatus,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position without attempting another allocation insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    // BEFORE INSERT runs even when ON CONFLICT would discard the allocation.
    yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_positions
        WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Existing item positions must be reused');
      END
    `;

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("places a run-start item ahead of the run's items, then appends once taken", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:run-start");
    const allocate = (id: string, placement?: "run_start") =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make("run:2"),
        runOrdinal: 2,
        ...(placement === undefined ? {} : { placement }),
      });
    const message = yield* allocate("item:message");
    const recovery = yield* allocate("item:recovery", "run_start");
    assert.isBelow(recovery, message);
    assert.isAbove(recovery, 1_999_999);
    assert.equal(yield* allocate("item:retry-recovery", "run_start"), message + 1);
    assert.equal(yield* allocate("item:reply"), message + 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "appends only policy notices across run ranges and preserves their identity on updates",
  () =>
    Effect.gen(function* () {
      const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const threadId = ThreadId.make("thread:policy-notice-position");
      const now = yield* DateTime.now;
      const notice = (
        id: string,
        status: ThreadPolicyApprovalStatus = "pending",
        target = threadId,
      ) => {
        const event = PolicyApproval.notice(
          {
            id,
            scope: {
              environmentId: EnvironmentId.make("position-environment"),
              projectId: ProjectId.make("position-project"),
              threadId: target,
            },
            sourceCommandId: CommandId.make(`${id}:source`),
            binding: BUILTIN_CHAT_POLICY_BINDING,
            digest: `${id}:digest`,
            summary: "Review this captured policy decision.",
            status,
            requestedAt: DateTime.formatIso(now),
            expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
          },
          CommandId.make(`${id}:${status}`),
          now,
        );
        assert.strictEqual(event.type, "turn-item.updated");
        if (event.type !== "turn-item.updated") throw new Error("Expected an approval notice.");
        return event.payload;
      };
      const first = yield* positions.normalize(notice("policy:no-runs"));
      assert.strictEqual(first.ordinal, 1);
      assert.isNull(first.runId);
      yield* positions.allocate({
        threadId: ThreadId.make("thread:other-history"),
        turnItemId: TurnItemId.make("item:other-result"),
        runId: RunId.make("run:other"),
        runOrdinal: 9,
      });
      const history = yield* positions.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:result"),
        runId: RunId.make("run:2"),
        runOrdinal: 2,
      });
      const pending = yield* positions.normalize(notice("policy:after-history"));
      assert.strictEqual(pending.ordinal, history + 1);
      assert.isNull(pending.runId);
      assert.isNull(pending.nodeId);
      assert.isNull(pending.providerThreadId);
      assert.isNull(pending.providerTurnId);

      const laterHistory = yield* positions.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:later-result"),
        runId: RunId.make("run:3"),
        runOrdinal: 3,
      });
      for (const status of ["approved", "declined", "cancelled", "expired", "stale"] as const) {
        const updated = yield* positions.normalize(notice("policy:after-history", status));
        assert.strictEqual(updated.id, pending.id);
        assert.strictEqual(updated.ordinal, pending.ordinal);
        assert.isNull(updated.runId);
      }
      assert.strictEqual(
        (yield* positions.normalize(notice("policy:no-runs", "approved"))).ordinal,
        first.ordinal,
      );
      assert.strictEqual(
        (yield* positions.normalize(notice("policy:latest"))).ordinal,
        laterHistory + 1,
      );
      assert.strictEqual(
        (yield* positions.normalize(
          notice("policy:fresh", "pending", ThreadId.make("thread:fresh")),
        )).ordinal,
        1,
      );
      const ordinary = notice("ordinary:runless");
      assert.strictEqual(ordinary.type, "system_notice");
      if (ordinary.type !== "system_notice") throw new Error("Expected a system notice.");
      const { policyApproval: _approval, ...withoutPolicy } = ordinary;
      assert.strictEqual((yield* positions.normalize(withoutPolicy)).ordinal, first.ordinal + 1);
    }).pipe(Effect.provide(layerTest)),
);
