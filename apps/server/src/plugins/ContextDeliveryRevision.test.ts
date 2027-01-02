import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { makeMessage, messageUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";

// Final delivery recomputes each cited revision from the fully migrated host schema, inside
// one transaction, against the same SQL the evidence reads use.
const layer = Layer.mergeAll(ContextDeliveryStore.layer, OrchestrationEventStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(SecureRandom.layerWebCrypto),
);

const environmentId = EnvironmentId.make("environment:revision");
const projectA = ProjectId.make("project:revision-a");
const projectB = ProjectId.make("project:revision-b");
const threadA = ThreadId.make("thread:revision-a");
const threadB = ThreadId.make("thread:revision-b");
const threadC = ThreadId.make("thread:revision-c");
const unrelated = ThreadId.make("thread:revision-unrelated");
const pluginId = "example/context";
const linkKey = { host: "github.com", repository: "example/repo", number: 7 };
const link = {
  ...linkKey,
  url: `https://github.com/example/repo/pull/${linkKey.number}`,
  linkedAt: "2026-12-01T00:00:00.000Z",
  source: "manual" as const,
  stack: null,
  snapshot: null,
};
const binding = (projectId: ProjectId) => ({
  workspaceRoot: `/work/${projectId}`,
  branch: null,
  worktreePath: null,
  linkedAt: link.linkedAt,
  url: link.url,
  source: link.source,
});

const scopeOf = (threadId: ThreadId, projectId = projectA): PluginOperationScope => ({
  environmentId,
  projectId,
  threadId,
});

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const projectId of [projectA, projectB]) {
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${projectId}, ${`/work/${projectId}`}, '[]', '2026-12-01', '2026-12-01')`;
  }
  for (const threadId of [threadA, threadB, threadC, unrelated]) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
       interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (${threadId}, ${projectA}, ${threadId}, 'fixture', 'fixture', 'full-access', 'default',
        NULL, '2026-12-01', '2026-12-01', NULL, NULL, ${JSON.stringify({ id: threadId, projectId: projectA, branch: null, worktreePath: null, pullRequests: [link] })})`;
    yield* appendThreadEvent(threadId, "thread.created", { projectId: projectA });
  }
});

let eventCounter = 0;
const appendThreadEvent = (threadId: ThreadId, eventType: string, payload: object = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = ++eventCounter;
    const [row] = yield* sql<{ sequence: number }>`INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (${`revision-event:${id}`}, 'thread', ${threadId}, ${id}, ${eventType},
        '2026-12-01T00:00:00.000Z', 'system', ${JSON.stringify({ id: threadId, ...payload })}, '{}', 2)
      RETURNING sequence`;
    return row!.sequence;
  });

/** What the projection writes when a provider moves owners through an event on another stream. */
const markForeignChange = (threadId: ThreadId, sequence: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence, metadata_sequence)
      VALUES (${threadId}, ${sequence}, ${sequence})
      ON CONFLICT(thread_id) DO UPDATE SET sequence = MAX(sequence, excluded.sequence),
        metadata_sequence = MAX(COALESCE(metadata_sequence, 0), excluded.metadata_sequence)`;
  });

const threadSource = (threadId: ThreadId, evidenceVersion: "2" | "3" = "2") =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const scope = scopeOf(threadId);
    const sequence = yield* events.scopeRevision({
      projectId: scope.projectId,
      threadId,
      ...(evidenceVersion === "3" ? { includeExecutionInvalidations: true as const } : {}),
    });
    return {
      evidenceVersion,
      pluginId,
      scope,
      revision: OrchestrationEventStore.evidenceRevision(
        sequence,
        evidenceVersion === "3" ? "execution" : "thread",
      ),
    } satisfies ContextDeliveryStore.ContextSourceRevision;
  });

const linkedPullRequestSource = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const scope = scopeOf(threadId);
    const sequence = yield* events.linkedPullRequestRevision({ projectId: projectA, threadId });
    return {
      pluginId,
      scope,
      linkKey,
      binding: binding(scope.projectId),
      revision: OrchestrationEventStore.evidenceRevision(sequence, "linked-pr"),
    } as ContextDeliveryStore.ContextSourceRevision;
  });

const changed = (sources: ReadonlyArray<ContextDeliveryStore.ContextSourceRevision>) =>
  Effect.gen(function* () {
    const store = yield* ContextDeliveryStore.ContextDeliveryStore;
    return (yield* store.checkSources(sources)).length;
  });

describe("final context delivery revisions", () => {
  it.layer(layer)((it) => {
    it.effect("accepts an unchanged citation and rejects one changed on another stream", () =>
      Effect.gen(function* () {
        yield* setup;
        const a = yield* threadSource(threadA);
        yield* appendThreadEvent(unrelated, "message.updated");
        expect(yield* changed([a])).toBe(0);

        // Provider P leaves A for B through an event written on C's stream.
        const move = yield* appendThreadEvent(threadC, "provider-thread.updated");
        yield* markForeignChange(threadA, move);
        yield* markForeignChange(threadB, move);
        expect(yield* changed([a])).toBe(1);

        const refreshed = yield* threadSource(threadA);
        expect(yield* changed([refreshed])).toBe(0);
        // C's own event moved only C; an untouched thread keeps its revision.
        const other = yield* threadSource(unrelated);
        yield* appendThreadEvent(threadC, "message.updated");
        expect(yield* changed([other, refreshed])).toBe(0);
      }),
    );

    it.effect("tracks execution changes separately from thread metadata", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const thread = yield* threadSource(threadB);
        const execution = yield* threadSource(threadB, "3");
        const node = yield* appendThreadEvent(threadC, "node.updated");
        // An execution-only invalidation leaves v2 metadata readers alone.
        yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence)
          VALUES (${threadB}, ${node})
          ON CONFLICT(thread_id) DO UPDATE SET sequence = MAX(sequence, excluded.sequence)`;
        expect(yield* changed([thread])).toBe(0);
        expect(yield* changed([execution])).toBe(1);
      }),
    );

    it.effect("keeps versions 1 and 2 context while an agent works on, and only then", () =>
      Effect.gen(function* () {
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        events.nameProgressChanges();
        const sql = yield* SqlClient.SqlClient;
        const progress = Effect.fn(function* (id: string) {
          const revision = events.recent.reserveSequence(
            (yield* events.latestEvidenceSequence) + 1,
          );
          const message = makeMessage(unrelated, MessageId.make(id), DateTime.makeUnsafe(0));
          yield* sql.withTransaction(
            events.recordProgressChanges(revision, [
              { sequence: 1, commandId: null, event: messageUpdatedEvent(id, message) },
            ]),
          );
        });
        const before = yield* threadSource(unrelated);
        yield* progress("one");
        const between = yield* threadSource(unrelated);
        expect(between.revision).not.toBe(before.revision);
        yield* progress("two");
        expect(yield* changed([before])).toBe(0);
        expect(yield* changed([between])).toBe(0);
        // Version 3 reads the steps themselves, so a step that changed makes its context stale.
        const execution = yield* threadSource(unrelated, "3");
        yield* progress("three");
        expect(yield* changed([execution])).toBe(1);
        yield* appendThreadEvent(unrelated, "message.updated");
        expect(yield* changed([before])).toBe(1);
        expect(yield* changed([between])).toBe(1);
      }),
    );

    it.effect("ignores message traffic for PR-only reads but rejects unlink and relink", () =>
      Effect.gen(function* () {
        const pr = yield* linkedPullRequestSource(threadA);
        yield* appendThreadEvent(threadA, "message.updated");
        yield* appendThreadEvent(threadA, "run.updated");
        expect(yield* changed([pr])).toBe(0);

        yield* appendThreadEvent(threadA, "thread.pull-request-link-updated", { linked: false });
        yield* appendThreadEvent(threadA, "thread.pull-request-link-updated", { linked: true });
        // The same PR relinked is not the same authorization.
        expect(yield* changed([pr])).toBe(1);
        expect(yield* changed([yield* linkedPullRequestSource(threadA)])).toBe(0);
      }),
    );

    it.effect("rejects citations after a project move, deletion or pruning", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const moved = yield* threadSource(threadB);
        const deleted = yield* threadSource(threadC);
        const pruned = yield* threadSource(unrelated);

        yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = ${projectB}
          WHERE thread_id = ${threadB}`;
        yield* appendThreadEvent(threadB, "thread.metadata-updated", { projectId: projectB });
        expect(yield* changed([moved])).toBe(1);

        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-12-02'
          WHERE thread_id = ${threadC}`;
        expect(yield* changed([deleted])).toBe(1);

        expect(yield* changed([pruned])).toBe(0);
        const head = yield* appendThreadEvent(threadA, "message.updated");
        yield* sql`INSERT INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
          VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${head}, '2026-12-02')
          ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
        expect(yield* changed([pruned])).toBe(1);
      }),
    );

    it.effect("refuses a reserved delivery once its thread is erased", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const source = yield* threadSource(threadA);
        const deliveryId = yield* store.begin(
          yield* projectContextTurn({
            scope: scopeOf(threadA),
            runId: "run:revision" as never,
            attemptId: "attempt:revision" as never,
            messageId: "message:revision" as never,
            providerThreadId: "provider-thread:revision" as never,
            phase: "start",
            text: "Deliver the cited context.",
          }),
          [
            {
              pluginId,
              releaseId: "context-v1",
              generation: "activation:1",
              contributorId: "instructions",
              contributorVersion: 1,
              items: [
                { localId: "a", sourceId: "source:a", sourceRevision: source.revision, text: "A" },
              ],
            },
          ],
        );
        expect((yield* store.checkSources([source], undefined, deliveryId)).length).toBe(0);
        yield* sql`INSERT INTO plugin_context_erased_threads (thread_id) VALUES (${threadA})`;
        const error = yield* store.checkSources([source], undefined, deliveryId).pipe(Effect.flip);
        expect(error.reason).toBe("stale");
      }),
    );
  });
});
