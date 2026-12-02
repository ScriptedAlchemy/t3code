import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as FeaturePreviews from "../plugins/FeaturePreviews.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("fences previews after committed Stop and deletion, without replaying the fence", () => {
  const ended: Array<{ threadId: ThreadId; deleted: boolean }> = [];
  const previews = Layer.mock(FeaturePreviews.FeaturePreviews)({
    bind: () => {
      throw new Error("The event sink does not bind plugin preview capabilities.");
    },
    stopThread: (threadId, deleted = false) =>
      Effect.sync(() => {
        ended.push({ threadId, deleted });
      }),
  });
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentId = ThreadId.make("preview-parent");
    const childId = ThreadId.make("preview-child");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const parent: OrchestrationV2AppThread = {
      id: parentId,
      projectId: ProjectId.make("project"),
      title: "Preview parent",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: parentId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    const child = { ...parent, id: childId };
    yield* sink.write({
      events: [parent, child].map((thread) => ({
        id: EventId.make(`created:${thread.id}`),
        type: "thread.created" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      })),
    });
    const stop = {
      commandId: CommandId.make("stop-preview"),
      commandType: "thread.stop",
      threadId: parentId,
      acceptedAt: now,
      events: [],
      effects: [],
    };
    const accepted = yield* sink.commitCommand(stop);
    assert.isTrue(accepted.committed);
    assert.deepEqual(ended, [{ threadId: parentId, deleted: false }]);
    const replay = yield* sink.commitCommand(stop);
    assert.isFalse(replay.committed);
    assert.equal(ended.length, 1);
    yield* sink.commitCommand({
      ...stop,
      commandId: CommandId.make("interrupt-preview"),
      commandType: "run.interrupt",
      events: [
        {
          id: EventId.make("interrupt-event"),
          type: "thread.metadata-updated",
          threadId: parentId,
          occurredAt: now,
          payload: parent,
        },
      ],
    });
    yield* sink.commitCommand({
      ...stop,
      commandId: CommandId.make("delete-preview"),
      commandType: "thread.delete",
      events: [parent, child].map((thread) => ({
        id: EventId.make(`deleted:${thread.id}`),
        type: "thread.deleted" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, deletedAt: now },
      })),
    });
    assert.deepEqual(ended, [
      { threadId: parentId, deleted: false },
      { threadId: parentId, deleted: false },
      { threadId: parentId, deleted: true },
      { threadId: childId, deleted: true },
    ]);
  }).pipe(Effect.provide(layer.pipe(Layer.provide(previews))));
});
