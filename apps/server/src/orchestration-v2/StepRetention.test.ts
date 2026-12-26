import { assert, it } from "effect-rstest";
import {
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeDynamicToolItem,
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

it.effect("tool calls an unsent handoff points to stay until it is sent or passed over", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;

    const startThread = (id: string) => {
      const threadId = ThreadId.make(id);
      return sink.write({
        events: [
          threadCreatedEvent(`event:${id}`, makeThread(threadId, now)),
          turnItemUpdatedEvent(
            `event:${id}:tool`,
            makeDynamicToolItem(threadId, TurnItemId.make(`tool:${id}`), now),
          ),
        ],
      });
    };
    const addRun = (
      id: string,
      ordinal: number,
      status: OrchestrationV2Run["status"],
      text = "Continue",
    ) => {
      const threadId = ThreadId.make(id);
      const run = makeRun(threadId, RunId.make(`run:${id}:${ordinal}`), now, { ordinal, status });
      return sink.write({
        events: [
          runEvent(`event:${run.id}`, "run.created", run),
          messageUpdatedEvent(
            `event:${run.id}:message`,
            makeMessage(threadId, run.userMessageId ?? MessageId.make("none"), now, {
              role: "user",
              runId: run.id,
              text,
            }),
          ),
        ],
      });
    };
    const writeHandoff = (
      id: string,
      sourceId: string,
      revision: number,
      overrides: Partial<OrchestrationV2ContextHandoff> = {},
    ) => {
      const threadId = ThreadId.make(id);
      return sink.write({
        events: [
          {
            id: EventId.make(`event:${id}:handoff:${revision}`),
            type: "context-handoff.updated",
            threadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: ContextHandoffId.make(`handoff:${id}`),
              transferId: ContextTransferId.make(`transfer:${id}`),
              threadId,
              targetRunId: RunId.make(`run:${id}:1`),
              fromProviderThreadIds: [ProviderThreadId.make(`from:${id}`)],
              toProviderThreadId: ProviderThreadId.make(`to:${id}`),
              coveredRunOrdinals: { from: 1, to: 1 },
              strategy: "full_thread_summary",
              status: "ready",
              summaryMessageId: null,
              summaryText: "",
              history: {
                messages: [],
                coverage: "",
                omittedItems: 1,
                omittedItemIds: [TurnItemId.make(`tool:${sourceId}`)],
              },
              createdByProviderInstanceId: null,
              createdAt: now,
              updatedAt: now,
              ...overrides,
            },
          },
        ],
      });
    };
    const delivery = (id: string, status: "pending" | "inline") => ({
      delivery: { nativeThreadId: `native:${id}`, status, itemIds: [] },
    });

    for (const id of [
      "failed",
      "uncertain",
      "slash",
      "sent",
      "superseded",
      "passed-over",
      "finished",
      "merge-source",
      "merge-target",
    ])
      yield* startThread(id);

    yield* addRun("failed", 1, "failed");
    yield* writeHandoff("failed", "failed", 0);
    yield* addRun("uncertain", 1, "interrupted");
    yield* writeHandoff("uncertain", "uncertain", 0, delivery("uncertain", "pending"));
    yield* addRun("slash", 1, "completed", "\n\t/compact /Users/example");
    yield* writeHandoff("slash", "slash", 0);

    yield* addRun("sent", 1, "failed");
    yield* writeHandoff("sent", "sent", 0, delivery("sent", "inline"));
    yield* addRun("superseded", 1, "failed");
    yield* writeHandoff("superseded", "superseded", 0, { status: "superseded" });
    yield* addRun("passed-over", 1, "failed");
    yield* writeHandoff("passed-over", "passed-over", 0);
    yield* addRun("passed-over", 2, "completed");
    // A provider without a native thread never records a delivery.
    yield* addRun("finished", 1, "completed", "/Users/example/file.ts");
    yield* writeHandoff("finished", "finished", 0);

    yield* addRun("merge-target", 1, "failed");
    yield* writeHandoff("merge-target", "merge-source", 0, { strategy: "fork_delta_summary" });
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:merge-back"),
          type: "context-transfer.created",
          threadId: ThreadId.make("merge-target"),
          providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
          occurredAt: now,
          payload: {
            id: ContextTransferId.make("transfer:merge-target"),
            type: "merge_back",
            sourceThreadId: ThreadId.make("merge-source"),
            targetThreadId: ThreadId.make("merge-target"),
            sourcePoint: { threadId: ThreadId.make("merge-source") },
            basePoint: null,
            sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
            targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
            targetRunId: RunId.make("run:merge-target:1"),
            status: "consumed",
            resolution: {
              strategy: "fork_delta_context",
              contextHandoffId: ContextHandoffId.make("handoff:merge-target"),
            },
            createdBy: "user",
            error: null,
            createdAt: now,
            updatedAt: now,
            consumedAt: now,
          },
        },
      ],
    });

    const keepsTool = (id: string) =>
      Effect.map(projections.getThreadProjection(ThreadId.make(id)), ({ turnItems }) =>
        turnItems.some((item) => item.id === `tool:${id}`),
      );
    const keeping = Effect.filter(
      [
        "failed",
        "uncertain",
        "slash",
        "sent",
        "superseded",
        "passed-over",
        "finished",
        "merge-source",
        "merge-target",
      ],
      keepsTool,
    );

    const sql = yield* SqlClient.SqlClient;
    yield* startThread("damaged");
    yield* addRun("damaged", 1, "completed");
    yield* writeHandoff("damaged", "damaged", 0);
    yield* sql`UPDATE orchestration_v2_projection_context_handoffs SET payload_json = '' WHERE thread_id = 'damaged'`;

    yield* TestClock.adjust("31 days");
    yield* maintenance.pruneSteps();
    assert.deepEqual(yield* keeping, ["failed", "uncertain", "slash", "merge-source"]);

    assert.deepEqual(
      yield* sql`SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE thread_id = 'damaged'`,
      [{ thread_id: "damaged" }],
    );

    // Delivery releases them, including the thread a merge-back came from.
    yield* writeHandoff("failed", "failed", 1, delivery("failed", "inline"));
    yield* writeHandoff("merge-target", "merge-source", 1, {
      strategy: "fork_delta_summary",
      ...delivery("merge-target", "inline"),
    });
    yield* TestClock.adjust("31 days");
    yield* maintenance.pruneSteps();
    assert.deepEqual(yield* keeping, ["uncertain", "slash"]);

    yield* startThread("unrelated");
    const source = ThreadId.make("merge-source");
    yield* sink.write({
      events: [
        turnItemUpdatedEvent(
          "event:another-tool",
          makeDynamicToolItem(source, TurnItemId.make("tool:another"), now),
        ),
      ],
    });
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '' WHERE thread_id = 'slash'`;
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET payload_json = '' WHERE source_thread_id = 'merge-source'`;
    yield* TestClock.adjust("31 days");
    yield* maintenance.pruneSteps();
    assert.deepEqual(
      yield* sql`SELECT thread_id FROM orchestration_v2_projection_turn_items ORDER BY thread_id`,
      [
        { thread_id: "damaged" },
        { thread_id: "merge-source" },
        { thread_id: "slash" },
        { thread_id: "uncertain" },
      ],
    );
  }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
);
