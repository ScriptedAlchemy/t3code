import { describe, expect, it } from "effect-rstest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import type { FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";

// Final delivery and the erased-thread path driven through the host's own writers: projects
// through ProjectStoreV2, threads through EventSinkV2 and its projection, and the stored event
// log handed to the delivery journal exactly as the host records it.
const { layerAll, layerDatabase } = makePersistenceLayers();
const layer = Layer.mergeAll(
  layerAll,
  OrchestrationEventStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ContextDeliveryStore.layer.pipe(
    Layer.provide(layerDatabase),
    Layer.provide(SecureRandom.layerWebCrypto),
  ),
).pipe(Layer.provide(NodeCrypto.layer));

const environmentId = EnvironmentId.make("environment:host-stores");
const projectA = ProjectId.make("project:host-stores-a");
const projectB = ProjectId.make("project:host-stores-b");
const pluginId = "example/context";
const start = DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 0, 0, 0));
const at = (second: number) => DateTime.add(start, { seconds: second });
const secret = "Cited paragraph that must not survive the thread.";

const scopeOf = (threadId: ThreadId, projectId = projectA): PluginOperationScope => ({
  environmentId,
  projectId,
  threadId,
});

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(start),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(start),
        updatedAt: DateTime.formatIso(start),
      },
    }),
  );

const write = (event: OrchestrationV2DomainEvent) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) => sink.write({ events: [event] }));

const threadEvent = (
  id: string,
  type: "thread.metadata-updated" | "thread.deleted",
  thread: OrchestrationV2AppThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type,
  threadId: thread.id,
  providerInstanceId: thread.providerInstanceId,
  occurredAt: thread.updatedAt,
  payload: thread,
});

/** Hands every stored event after `after` to the journal, as the host's event sink does. */
const recordHost = (after: number) =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
    const stored = yield* Stream.runCollect(events.readAgentEvents({ afterSequence: after }));
    yield* journal.recordHostEvents(Array.from(stored));
    return stored.length === 0 ? after : Math.max(...Array.from(stored, (event) => event.sequence));
  });

const threadSource = (scope: PluginOperationScope) =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sequence = yield* events.scopeRevision({
      projectId: scope.projectId,
      threadId: scope.threadId,
    });
    return {
      evidenceVersion: "2",
      pluginId,
      scope,
      revision: OrchestrationEventStore.evidenceRevision(sequence, "thread"),
    } satisfies ContextDeliveryStore.ContextSourceRevision;
  });

const request = (scope: PluginOperationScope, key: string): FeatureContextRequest => ({
  scope,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
  phase: "start",
  text: "Deliver the cited context.",
});

const plan = (revision: string): ReadonlyArray<ContextDeliveryStore.ContextPlanEntry> => [
  {
    pluginId,
    releaseId: `${pluginId}@1`,
    generation: "activation:1",
    contributorId: "notes",
    contributorVersion: 1,
    items: [{ localId: "a", sourceId: "source:thread", sourceRevision: revision, text: secret }],
  },
];

const storedText = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ body: string }>`
    SELECT plan_json || request_json AS body FROM plugin_context_deliveries
    UNION ALL SELECT observation_json FROM plugin_context_history`;
  return rows.map((row) => row.body).join("\n");
});

describe("context delivery against the host's project and thread writers", () => {
  it.layer(layer)((it) => {
    it.effect("refuses final delivery once a projected move changes the cited thread", () =>
      Effect.gen(function* () {
        const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
        yield* createProject(projectA);
        yield* createProject(projectB);
        const threadId = ThreadId.make("thread:host-stores-moved");
        const created = makeThread(threadId, at(1), { projectId: projectA });
        yield* write(threadCreatedEvent("event:moved:created", created));

        const scope = scopeOf(threadId);
        const source = yield* threadSource(scope);
        yield* projectContextTurn(request(scope, "moved"));
        const deliveryId = yield* journal.begin(request(scope, "moved"), plan(source.revision));
        expect(yield* journal.checkSources([source], undefined, deliveryId)).toEqual([]);

        // The host projects the move; the reserved delivery still cites the old project.
        yield* write(
          threadEvent("event:moved:metadata", "thread.metadata-updated", {
            ...created,
            projectId: projectB,
            updatedAt: at(2),
          }),
        );
        expect(yield* journal.checkSources([source])).toEqual([source]);
        expect(
          yield* Effect.flip(journal.checkSources([source], undefined, deliveryId)),
        ).toMatchObject({ reason: "stale" });

        // The same thread under its new project is a different, current citation.
        const moved = yield* threadSource(scopeOf(threadId, projectB));
        expect(moved.revision).not.toBe(source.revision);
        expect(yield* journal.checkSources([moved])).toEqual([]);
        // A generation that stopped being current refuses before any source is read.
        const stale = yield* journal
          .checkSources([moved], Effect.succeed(false), deliveryId)
          .pipe(Effect.flip);
        expect(stale.reason).toBe("stale");
        yield* journal.settle(deliveryId, "dropped");
      }),
    );

    it.effect("erases a deleted thread's context and refuses its reserved and new deliveries", () =>
      Effect.gen(function* () {
        const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
        yield* createProject(projectA);
        const threadId = ThreadId.make("thread:host-stores-deleted");
        const survivorId = ThreadId.make("thread:host-stores-survivor");
        const created = makeThread(threadId, at(1), { projectId: projectA });
        yield* write(threadCreatedEvent("event:deleted:created", created));
        yield* write(
          threadCreatedEvent(
            "event:survivor:created",
            makeThread(survivorId, at(1), { projectId: projectA }),
          ),
        );
        let recorded = yield* recordHost(0);

        const scope = scopeOf(threadId);
        const survivor = scopeOf(survivorId);
        const source = yield* threadSource(scope);
        const survivorSource = yield* threadSource(survivor);
        // The thread cited the same source ids before a move, and for another plugin.
        const earlier = request(scopeOf(threadId, projectB), "before-move");
        yield* projectContextTurn(earlier);
        yield* journal.settle(yield* journal.begin(earlier, plan(source.revision)), "accepted");
        for (const key of ["delivered", "reserved", "after-delete"])
          yield* projectContextTurn(request(scope, key));
        yield* projectContextTurn(request(survivor, "survivor"));
        const delivered = yield* journal.begin(request(scope, "delivered"), [
          ...plan(source.revision),
          ...plan(source.revision).map((entry) => ({ ...entry, pluginId: "example/neighbour" })),
        ]);
        yield* journal.settle(delivered, "accepted");
        const reserved = yield* journal.begin(request(scope, "reserved"), plan(source.revision));
        const kept = yield* journal.begin(
          request(survivor, "survivor"),
          plan(survivorSource.revision),
        );
        expect(yield* journal.checkSources([source], undefined, reserved)).toEqual([]);

        yield* write(
          threadEvent("event:deleted:deleted", "thread.deleted", {
            ...created,
            deletedAt: at(3),
            updatedAt: at(3),
          }),
        );
        recorded = yield* recordHost(recorded);
        expect(recorded).toBeGreaterThan(0);

        // The reserved send is refused at final delivery, and so is any new turn on the thread.
        const refused = yield* journal
          .checkSources([source], undefined, reserved)
          .pipe(Effect.flip);
        expect(refused.reason).toBe("stale");
        const fresh = yield* journal
          .begin(request(scope, "after-delete"), plan(source.revision))
          .pipe(Effect.flip);
        expect(fresh.reason).toBe("stale");

        // No copy of the deleted thread's cited text or prompt remains; the survivor keeps its own.
        const remaining = yield* journal.read(scope);
        expect(remaining.length).toBeGreaterThan(0);
        for (const delivery of remaining) {
          expect(delivery.request.text).toBe("");
          for (const entry of delivery.plan)
            for (const item of entry.items) expect(item.text).toBe("");
        }
        const survivorDeliveries = yield* journal.read(survivor);
        expect(survivorDeliveries.map((delivery) => delivery.deliveryId)).toEqual([kept]);
        expect(survivorDeliveries[0]!.plan[0]!.items[0]!.text).toBe(secret);
        const sql = yield* SqlClient.SqlClient;
        const holders = yield* sql<{ place: string }>`
          SELECT 'delivery:' || thread_id AS place FROM plugin_context_deliveries
            WHERE plan_json LIKE ${`%${secret}%`} OR request_json LIKE ${`%${secret}%`}
          UNION ALL SELECT 'history:' || thread_id FROM plugin_context_history
            WHERE observation_json LIKE ${`%${secret}%`}`;
        // The layer is shared, so the earlier test's dropped delivery may also hold the text.
        expect(
          holders.map((row) => row.place).filter((place) => !place.endsWith("host-stores-moved")),
        ).toEqual([`delivery:${survivorId}`]);

        // Replaying the same host events changes nothing further.
        const before = yield* storedText;
        yield* recordHost(0);
        expect(yield* storedText).toBe(before);
        expect(yield* journal.checkSources([survivorSource], undefined, kept)).toEqual([]);
      }),
    );
  });
});
