import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";

type Source = ContextDeliveryStore.ContextSourceRevision;

// Stale citations at final delivery: every cited source is recomputed from the migrated host
// schema, and any one stale, erased, moved, pruned or rolled-back source refuses the delivery.
const layer = Layer.mergeAll(ContextDeliveryStore.layer, OrchestrationEventStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(SecureRandom.layerWebCrypto),
);

const environmentId = EnvironmentId.make("environment:citation");
const pluginId = "example/citations";
const linkKey = { host: "github.com", repository: "example/repo", number: 11 };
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

let eventCounter = 0;
const appendEvent = (
  aggregateKind: "thread" | "project",
  streamId: string,
  eventType: string,
  payload: object = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = ++eventCounter;
    const [row] = yield* sql<{ sequence: number }>`INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (${`citation-event:${id}`}, ${aggregateKind}, ${streamId}, ${id}, ${eventType},
        '2026-12-01T00:00:00.000Z', 'system', ${JSON.stringify({ id: streamId, ...payload })}, '{}', 2)
      RETURNING sequence`;
    return row!.sequence;
  });

/** Two projects and three threads in the first, unique to one test. */
const fixture = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const home = ProjectId.make(`project:${name}-home`);
    const away = ProjectId.make(`project:${name}-away`);
    const threads = [1, 2, 3].map((n) => ThreadId.make(`thread:${name}-${n}`));
    for (const projectId of [home, away]) {
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${projectId}, ${projectId}, ${`/work/${projectId}`}, '[]', '2026-12-01', '2026-12-01')`;
    }
    for (const threadId of threads) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
         interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
        VALUES (${threadId}, ${home}, ${threadId}, 'fixture', 'fixture', 'full-access', 'default',
          NULL, '2026-12-01', '2026-12-01', NULL, NULL, ${JSON.stringify({ id: threadId, projectId: home, branch: null, worktreePath: null, pullRequests: [link] })})`;
      yield* appendEvent("thread", threadId, "thread.created", { projectId: home });
      yield* appendEvent("thread", threadId, "thread.pull-request-link-updated", { linked: true });
    }
    return { home, away, threads: threads as [ThreadId, ThreadId, ThreadId] };
  });

const scopeOf = (projectId: ProjectId, threadId: ThreadId): PluginOperationScope => ({
  environmentId,
  projectId,
  threadId,
});

const threadSource = (projectId: ProjectId, threadId: ThreadId, version: "1" | "2" | "3" = "2") =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const execution = version === "3";
    const sequence = yield* events.scopeRevision({
      projectId,
      threadId,
      ...(execution ? { includeExecutionInvalidations: true as const } : {}),
    });
    return {
      evidenceVersion: version,
      pluginId,
      scope: scopeOf(projectId, threadId),
      revision: OrchestrationEventStore.evidenceRevision(
        sequence,
        execution ? "execution" : "thread",
      ),
    } satisfies Source;
  });

const linkedPullRequestSource = (projectId: ProjectId, threadId: ThreadId) =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sequence = yield* events.linkedPullRequestRevision({ projectId, threadId });
    return {
      pluginId,
      scope: scopeOf(projectId, threadId),
      linkKey,
      binding: binding(projectId),
      revision: OrchestrationEventStore.evidenceRevision(sequence, "linked-pr"),
    } satisfies Source;
  });

const setCollection = (projectId: ProjectId, collectionId: string, revision: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO plugin_project_collections
      (plugin_id, collection_id, project_id, revision, schema_version, minimum_reader_version, migrations_json)
      VALUES (${pluginId}, ${collectionId}, ${projectId}, ${revision}, 1, 1, '[]')
      ON CONFLICT(plugin_id, collection_id, project_id) DO UPDATE SET revision = excluded.revision`;
    return { pluginId, collectionId, projectId, revision } satisfies Source;
  });

const setDomain = (threadId: ThreadId, domainId: string, revision: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR IGNORE INTO plugin_domain_namespaces (plugin_id, domain_id)
      VALUES (${pluginId}, ${domainId})`;
    yield* sql`INSERT INTO plugin_domain_aggregates
      (plugin_id, domain_id, thread_id, state_version, revision, snapshot_json)
      VALUES (${pluginId}, ${domainId}, ${threadId}, 1, ${revision}, '{}')
      ON CONFLICT(plugin_id, domain_id, thread_id) DO UPDATE SET revision = excluded.revision`;
    return {
      pluginId,
      domainId,
      threadId,
      stateVersion: 1,
      revision,
      relations: [],
    } satisfies Source;
  });

const setPrunedThrough = (sequence: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
      VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${sequence}, '2026-12-02')
      ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
  });

const stale = (sources: ReadonlyArray<Source>) =>
  Effect.gen(function* () {
    const store = yield* ContextDeliveryStore.ContextDeliveryStore;
    return yield* store.checkSources(sources);
  });

const keysOf = (changes: ReadonlyArray<object>) =>
  changes.map((change) =>
    "erasedContributorId" in change
      ? `erased:${JSON.stringify(change)}`
      : ContextDeliveryStore.contextSourceKey(change as Source),
  );

const permutations = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
          item,
          ...rest,
        ]),
      );

const request = (scope: PluginOperationScope, name: string) => ({
  scope,
  runId: `run:${name}` as never,
  attemptId: `attempt:${name}` as never,
  messageId: `message:${name}` as never,
  providerThreadId: `provider-thread:${name}` as never,
  phase: "start" as const,
  text: "Deliver the cited context.",
});

const planEntry = (
  contributorId: string,
  items: ReadonlyArray<{ readonly sourceId: string; readonly revision: string }>,
) => ({
  pluginId,
  releaseId: "citations-v1",
  generation: "activation:1",
  contributorId,
  contributorVersion: 1,
  items: items.map((item, index) => ({
    localId: `${contributorId}-${index}`,
    sourceId: item.sourceId,
    sourceRevision: item.revision,
    text: `context from ${item.sourceId}`,
  })),
});

const deliveryStatus = (deliveryId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ status: string }>`
      SELECT status FROM plugin_context_deliveries WHERE delivery_id = ${deliveryId}`;
    return row?.status;
  });

describe("stale source citations at final delivery", () => {
  it.layer(layer)((it) => {
    it.effect.each(["missing", "changed"] as const)(
      "refuses a pending receipt with a %s source revision",
      (change) =>
        Effect.gen(function* () {
          const store = yield* ContextDeliveryStore.ContextDeliveryStore;
          const sql = yield* SqlClient.SqlClient;
          const { home, threads } = yield* fixture(change);
          const turn = yield* projectContextTurn(request(scopeOf(home, threads[0]), change));
          const id = yield* store.begin(turn, [
            planEntry("instructions", [
              { sourceId: "source:one", revision: "revision:1" },
              { sourceId: "source:two", revision: "revision:2" },
            ]),
          ]);
          expect(yield* store.checkSources([], undefined, id)).toEqual([]);
          if (change === "missing")
            yield* sql`DELETE FROM plugin_context_sources WHERE delivery_id = ${id} AND source_id = 'source:one'`;
          else
            yield* sql`UPDATE plugin_context_sources SET source_revision = 'revision:2'
            WHERE delivery_id = ${id} AND source_id = 'source:one'`;
          expect(yield* Effect.flip(store.checkSources([], undefined, id))).toMatchObject({
            reason: "stale",
          });
        }),
    );

    it.effect("refuses a delivery whose generation stops being current during the check", () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const { home, threads } = yield* fixture("current");
        const source = yield* threadSource(home, threads[0]);
        const deliveryId = yield* store.begin(
          yield* projectContextTurn(request(scopeOf(home, threads[0]), "current")),
          [planEntry("instructions", [{ sourceId: "source:current", revision: source.revision }])],
        );

        // Current for the first look, then superseded before the check can commit.
        const looks = yield* Ref.make(0);
        const flips = Ref.getAndUpdate(looks, (n) => n + 1).pipe(Effect.map((n) => n === 0));
        const error = yield* store.checkSources([source], flips, deliveryId).pipe(Effect.flip);
        expect(error.reason).toBe("stale");
        expect(yield* Ref.get(looks)).toBe(2);

        // Superseded before the check starts: the same refusal, with no source read at all.
        const before = yield* store
          .checkSources([source], Effect.succeed(false), deliveryId)
          .pipe(Effect.flip);
        expect(before.reason).toBe("stale");

        // Nothing was recorded as delivered; the reservation stays open for an unsent settle.
        expect(yield* deliveryStatus(deliveryId)).toBe("pending");
        const history = yield* store.query(scopeOf(home, threads[0]), pluginId, {});
        expect(history.items.map((item) => item.receipt.status)).toEqual(["uncertain"]);
        yield* store.settle(deliveryId, "unsent");
        expect(yield* deliveryStatus(deliveryId)).toBe("unsent");
        // A settled reservation can no longer pass a final check.
        const settled = yield* store
          .checkSources([source], undefined, deliveryId)
          .pipe(Effect.flip);
        expect(settled.reason).toBe("stale");
      }),
    );

    it.effect("reports exactly the stale sources of a mixed plan in every order", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { home, threads } = yield* fixture("mixed");
        const [first, second, third] = threads;
        const thread = yield* threadSource(home, first);
        const execution = yield* threadSource(home, second, "3");
        const pr = yield* linkedPullRequestSource(home, third);
        const collection = yield* setCollection(home, "notes", 4);
        const domain = yield* setDomain(first, "tasks", 2);
        const all = [thread, execution, pr, collection, domain];
        for (const order of permutations(all)) expect(yield* stale(order)).toEqual([]);

        // One stale source refuses the plan and is the only one reported.
        const node = yield* appendEvent("thread", third, "node.updated");
        yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence)
          VALUES (${second}, ${node})`;
        const expected = [ContextDeliveryStore.contextSourceKey(execution)];
        for (const order of permutations(all))
          expect(keysOf(yield* stale(order))).toEqual(expected);

        // Two stale sources of different kinds come back in one canonical order.
        yield* setCollection(home, "notes", 5);
        const both = keysOf(yield* stale(all));
        expect(both).toHaveLength(2);
        expect(new Set(both)).toEqual(
          new Set([
            ContextDeliveryStore.contextSourceKey(execution),
            ContextDeliveryStore.contextSourceKey(collection),
          ]),
        );
        for (const order of permutations(all)) expect(keysOf(yield* stale(order))).toEqual(both);

        // A citation repeated in another spelling is one stale source, not two.
        const respelled = {
          revision: collection.revision,
          projectId: collection.projectId,
          collectionId: collection.collectionId,
          pluginId: collection.pluginId,
        };
        expect(keysOf(yield* stale([collection, respelled, thread]))).toEqual([
          ContextDeliveryStore.contextSourceKey(collection),
        ]);
      }),
    );

    it.effect("never reports a revision cited below the prune floor as current", () =>
      Effect.gen(function* () {
        const { home, threads } = yield* fixture("floor");
        const [first, second, third] = threads;
        const cited = [
          yield* threadSource(home, first),
          yield* threadSource(home, second, "3"),
          yield* linkedPullRequestSource(home, third),
        ];
        // Pruning exactly through the oldest cited event keeps every citation verifiable.
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const oldest = yield* events.scopeRevision({ projectId: home, threadId: first });
        const head = yield* appendEvent("thread", ThreadId.make("thread:floor-elsewhere"), "x");
        expect(yield* stale(cited)).toEqual([]);
        yield* setPrunedThrough(oldest);
        expect(yield* stale(cited)).toEqual([]);

        // Past them, no kind of citation may be taken as current, even with no new thread event.
        yield* setPrunedThrough(head);
        const unverifiable = yield* stale(cited);
        expect(keysOf(unverifiable).toSorted()).toEqual(
          cited.map(ContextDeliveryStore.contextSourceKey).toSorted(),
        );
        // A revision forged above the head is no more current than a pruned one.
        const forged = {
          ...cited[0],
          revision: OrchestrationEventStore.evidenceRevision(head + 1_000, "thread"),
        } as Source;
        expect(keysOf(yield* stale([forged]))).toHaveLength(1);
        // Citations taken after the prune read the floor itself and stay current.
        expect(
          yield* stale([
            yield* threadSource(home, first),
            yield* threadSource(home, second, "3"),
            yield* linkedPullRequestSource(home, third),
          ]),
        ).toEqual([]);
      }),
    );

    it.effect("refuses a reserved delivery once one of its cited sources is erased", () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const { home, threads } = yield* fixture("erased");
        const scope = scopeOf(home, threads[0]);
        const source = yield* threadSource(home, threads[0]);
        const deliveryId = yield* store.begin(yield* projectContextTurn(request(scope, "erased")), [
          planEntry("policy", [{ sourceId: "source:policy", revision: source.revision }]),
          planEntry("notes", [{ sourceId: "source:notes", revision: source.revision }]),
        ]);
        expect(yield* store.checkSources([source], undefined, deliveryId)).toEqual([]);

        // The revision did not move, but the erased contributor's content is gone.
        yield* store.eraseSource(scope, pluginId, "source:policy");
        expect(yield* store.checkSources([source], undefined, deliveryId)).toEqual([
          { pluginId, erasedContributorId: "policy" },
        ]);
        // Erasing a second contributor reports both, deterministically.
        yield* store.eraseSource(scope, pluginId, "source:notes");
        expect(yield* store.checkSources([source], undefined, deliveryId)).toEqual([
          { pluginId, erasedContributorId: "notes" },
          { pluginId, erasedContributorId: "policy" },
        ]);
        expect(yield* deliveryStatus(deliveryId)).toBe("pending");
        // A new reservation citing an erased source is refused before it is recorded.
        yield* projectContextTurn(request(scope, "erased-again"));
        const refused = yield* store
          .begin(request(scope, "erased-again"), [
            planEntry("policy", [{ sourceId: "source:policy", revision: source.revision }]),
          ])
          .pipe(Effect.flip);
        expect(refused.reason).toBe("stale");
        expect(refused.erased).toEqual({ pluginId, erasedContributorId: "policy" });
      }),
    );

    it.effect("rejects every evidence kind once its thread moves to another project", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { home, away, threads } = yield* fixture("moved");
        const [first, second] = threads;
        const cited = [
          yield* threadSource(home, first),
          yield* threadSource(home, first, "3"),
          yield* linkedPullRequestSource(home, first),
        ];
        const bystander = yield* threadSource(home, second);
        expect(yield* stale([...cited, bystander])).toEqual([]);

        // The projection moved the thread before any event reached its stream.
        yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = ${away}
          WHERE thread_id = ${first}`;
        expect(keysOf(yield* stale([...cited, bystander])).toSorted()).toEqual(
          cited.map(ContextDeliveryStore.contextSourceKey).toSorted(),
        );
        // The move event that follows keeps the earlier citations stale.
        yield* appendEvent("thread", first, "thread.metadata-updated", { projectId: away });
        expect(keysOf(yield* stale(cited))).toHaveLength(3);
      }),
    );

    it.effect("rejects project storage rolled back, removed, or behind a deleted project", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { home, away } = yield* fixture("storage");
        const notes = yield* setCollection(home, "notes", 3);
        const absent = { pluginId, collectionId: "never-written", projectId: home, revision: 0 };
        expect(yield* stale([notes, absent])).toEqual([]);

        // Restored from an older snapshot: the cited newer revision is no longer what readers see.
        yield* setCollection(home, "notes", 2);
        expect(keysOf(yield* stale([notes, absent]))).toEqual([
          ContextDeliveryStore.contextSourceKey(notes),
        ]);
        // Removed entirely.
        yield* sql`DELETE FROM plugin_project_collections
          WHERE plugin_id = ${pluginId} AND collection_id = 'notes' AND project_id = ${home}`;
        expect(keysOf(yield* stale([notes]))).toHaveLength(1);
        // The same collection id in another project is a different source.
        yield* setCollection(away, "notes", 3);
        expect(keysOf(yield* stale([notes]))).toHaveLength(1);

        // A deleted project invalidates even a never-written collection citation.
        const kept = yield* setCollection(away, "kept", 1);
        expect(yield* stale([kept])).toEqual([]);
        yield* sql`UPDATE projection_projects SET deleted_at = '2026-12-02'
          WHERE project_id = ${away}`;
        const awayAbsent = { ...absent, projectId: away };
        expect(keysOf(yield* stale([kept, awayAbsent]))).toHaveLength(2);
        // The surviving project's citations are untouched.
        expect(yield* stale([absent])).toEqual([]);
      }),
    );
  });
});

describe("context source keys", () => {
  const environment = EnvironmentId.make("environment:keys");
  const project = ProjectId.make("project:keys");
  const thread = ThreadId.make("thread:keys");
  const scope = { environmentId: environment, projectId: project, threadId: thread };
  const key = ContextDeliveryStore.contextSourceKey;

  it("gives every spelling of one source a single key", () => {
    const evidence = { evidenceVersion: "2", pluginId, scope, revision: "core:2:1" } as const;
    expect(
      key({
        revision: "core:2:9",
        scope: { threadId: thread, projectId: project, environmentId: environment },
        pluginId,
        evidenceVersion: "2",
      }),
    ).toBe(key(evidence));
    // Version 1 and version 2 thread metadata are the same read.
    expect(key({ ...evidence, evidenceVersion: "1" })).toBe(key(evidence));
    const collection = { pluginId, collectionId: "notes", projectId: project, revision: 1 };
    expect(key({ revision: 7, projectId: project, collectionId: "notes", pluginId })).toBe(
      key(collection),
    );
    const domain = {
      pluginId,
      domainId: "tasks",
      threadId: thread,
      stateVersion: 1,
      revision: 1,
      relations: [],
    };
    expect(
      key({
        ...domain,
        stateVersion: 2,
        revision: 5,
        relations: [{ localId: "a", targetThreadId: "t" }],
      }),
    ).toBe(key(domain));
    const pr = { pluginId, scope, linkKey, revision: "core:3", binding: binding(project) };
    expect(
      key({
        revision: "core:4",
        binding: binding(project),
        linkKey: { number: linkKey.number, repository: linkKey.repository, host: linkKey.host },
        scope,
        pluginId,
      }),
    ).toBe(key(pr));
  });

  it("never shares a key across kinds or distinct sources", () => {
    const sources: ReadonlyArray<Source> = [
      { evidenceVersion: "2", pluginId, scope, revision: "r" },
      { evidenceVersion: "3", pluginId, scope, revision: "r" },
      { pluginId, scope, linkKey, revision: "r", binding: binding(project) },
      {
        pluginId,
        scope,
        binding: binding(project),
        linkKey: { ...linkKey, number: linkKey.number + 1 },
        revision: "r",
      },
      {
        pluginId,
        scope,
        binding: binding(project),
        linkKey: { ...linkKey, repository: "example/other" },
        revision: "r",
      },
      { evidenceVersion: "2", pluginId: "example/other", scope, revision: "r" },
      {
        evidenceVersion: "2",
        pluginId,
        scope: { ...scope, environmentId: EnvironmentId.make("environment:other") },
        revision: "r",
      },
      // Ids that would collide if parts were joined instead of encoded.
      { pluginId, collectionId: `${thread}","tasks`, projectId: project, revision: 0 },
      { pluginId, collectionId: "tasks", projectId: ProjectId.make(String(thread)), revision: 0 },
      {
        pluginId,
        domainId: "tasks",
        threadId: thread,
        stateVersion: 1,
        revision: 0,
        relations: [],
      },
      // Opaque host ids compare byte-exactly in SQLite: case, Unicode form and spacing differ.
      { pluginId, collectionId: "Notes", projectId: project, revision: 0 },
      { pluginId, collectionId: "notes", projectId: project, revision: 0 },
      { pluginId, collectionId: "notes ", projectId: project, revision: 0 },
      { pluginId, collectionId: "caf\u00e9", projectId: project, revision: 0 },
      { pluginId, collectionId: "cafe\u0301", projectId: project, revision: 0 },
    ];
    const keys = sources.map(key);
    expect(new Set(keys).size).toBe(sources.length);
  });
});
