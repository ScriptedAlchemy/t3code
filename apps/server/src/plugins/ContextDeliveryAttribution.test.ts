import { describe, expect, it } from "effect-rstest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import type { FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";

// Attribution is checked against the fully migrated host projection that owns runs and threads.
const layer = ContextDeliveryStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(SecureRandom.layerWebCrypto),
);

const environmentId = EnvironmentId.make("environment:attribution");
const projectA = ProjectId.make("project:attribution-a");
const projectB = ProjectId.make("project:attribution-b");
const canonical = ThreadId.make("thread:attribution-canonical");
const sibling = ThreadId.make("thread:attribution-sibling");
const child = ThreadId.make("thread:attribution-child");
const runA = RunId.make("run:attribution-a");
const runB = RunId.make("run:attribution-b");
const attemptA = RunAttemptId.make("attempt:attribution-a");
const attemptB = RunAttemptId.make("attempt:attribution-b");
const parentProviderThread = ProviderThreadId.make("provider-thread:attribution-parent");
const childProviderThread = ProviderThreadId.make("provider-thread:attribution-child");
const pluginId = "example/context";

const scopeOf = (threadId: ThreadId, projectId = projectA): PluginOperationScope => ({
  environmentId,
  projectId,
  threadId,
});

const request = (
  threadId: ThreadId,
  overrides: Partial<FeatureContextRequest> = {},
): FeatureContextRequest => ({
  scope: scopeOf(threadId),
  runId: runA,
  attemptId: attemptA,
  messageId: MessageId.make("message:attribution-a"),
  providerThreadId: parentProviderThread,
  phase: "start",
  text: "Use the approved context.",
  ...overrides,
});

const plan = (
  contributors: ReadonlyArray<string> = ["instructions"],
  sourceRevision = "revision:1",
): ReadonlyArray<ContextDeliveryStore.ContextPlanEntry> =>
  contributors.map((contributorId) => ({
    pluginId,
    releaseId: "context-v1",
    generation: "activation:1",
    contributorId,
    contributorVersion: 1,
    items: [
      {
        localId: "policy",
        sourceId: `source:${contributorId}`,
        sourceRevision,
        text: `Context from ${contributorId}.`,
      },
    ],
  }));

/** Projects A and B; canonical and sibling threads in A; run A in canonical, run B in sibling. */
const project = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const projectId of [projectA, projectB]) {
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${projectId}, ${`/work/${projectId}`}, '[]', '2026-12-01', '2026-12-01')`;
  }
  for (const threadId of [canonical, sibling, child]) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
       interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (${threadId}, ${projectA}, ${threadId}, 'fixture', 'fixture', 'full-access', 'default',
        NULL, '2026-12-01', '2026-12-01', NULL, NULL, '{}')`;
  }
  for (const [runId, attemptId, threadId] of [
    [runA, attemptA, canonical],
    [runB, attemptB, sibling],
  ] as const) {
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
      VALUES (${runId}, ${threadId}, 1, 'fixture', ${parentProviderThread}, 'running', '2026-12-01', NULL,
        json_object('activeAttemptId', ${attemptId}))`;
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id,
       provider_turn_id, status, payload_json)
      VALUES (${attemptId}, ${threadId}, ${runId}, 1, ${`node:${runId}`}, 'fixture', ${parentProviderThread},
        NULL, 'running', '{}')`;
  }
  // A native child agent spawned by run A; the host also materialized it as its own thread.
  yield* sql`INSERT INTO orchestration_v2_projection_subagents
    (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id, child_thread_id,
     origin, status, started_at, completed_at, updated_at, payload_json)
    VALUES ('subagent:attribution', ${canonical}, ${runA}, ${`node:${runA}`}, 'fixture',
      ${childProviderThread}, ${child}, 'provider_native', 'running', '2026-12-01', NULL, '2026-12-01', '{}')`;
});

const journalCounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ deliveries: number; sources: number; history: number }>`SELECT
    (SELECT COUNT(*) FROM plugin_context_deliveries) AS deliveries,
    (SELECT COUNT(*) FROM plugin_context_sources) AS sources,
    (SELECT COUNT(*) FROM plugin_context_history) AS history`;
  return row!;
});

describe("context delivery attribution", () => {
  it.effect("refuses a run or attempt that the projection gives to another thread or project", () =>
    Effect.gen(function* () {
      yield* project;
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const misattributed = [
        request(canonical, { runId: RunId.make("run:missing") }),
        request(canonical, { attemptId: RunAttemptId.make("attempt:missing") }),
        request(canonical, {
          runId: RunId.make("run:missing"),
          attemptId: RunAttemptId.make("attempt:missing"),
        }),
        // Run A belongs to the canonical thread, not its sibling.
        request(sibling, { attemptId: RunAttemptId.make("attempt:unprojected") }),
        // Attempt B belongs to run B in the sibling thread.
        request(canonical, { attemptId: attemptB }),
        // The canonical thread belongs to project A.
        { ...request(canonical), scope: scopeOf(canonical, projectB) },
      ];
      for (const input of misattributed) {
        for (const call of [
          store.begin(input, plan()),
          store.hasPrior(input),
          store.assertReplayable(input),
        ] as const) {
          expect(yield* Effect.flip(call)).toMatchObject({
            _tag: "ContextDeliveryError",
            reason: "invalid-query",
          });
        }
      }
      expect(yield* journalCounts).toEqual({ deliveries: 0, sources: 0, history: 0 });

      const attributed = request(canonical);
      const deliveryId = yield* store.begin(attributed, plan());
      const runBDelivery = yield* store.begin(
        request(sibling, {
          runId: runB,
          attemptId: attemptB,
          messageId: MessageId.make("message:attribution-b"),
          phase: "steer",
        }),
        plan(),
      );
      yield* store.settle(deliveryId, "accepted");
      expect(yield* store.read(scopeOf(canonical))).toMatchObject([
        { deliveryId, request: attributed, status: "accepted" },
      ]);
      const receipts = (yield* store.observations(scopeOf(canonical), pluginId, {})).items.map(
        (item) => item.receipt,
      );
      expect(receipts).toHaveLength(2);
      for (const receipt of receipts)
        expect(receipt).toMatchObject({
          deliveryId,
          runId: runA,
          attemptId: attemptA,
          messageId: "message:attribution-a",
          phase: "start",
          providerThreadId: parentProviderThread,
        });
      expect(
        (yield* store.observations(scopeOf(sibling), pluginId, {})).items.map(
          (item) => item.receipt,
        ),
      ).toMatchObject([
        {
          deliveryId: runBDelivery,
          runId: runB,
          attemptId: attemptB,
          messageId: "message:attribution-b",
          phase: "steer",
          status: "uncertain",
        },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    "run",
    "attempt",
    "superseded",
    "cancelled",
    "different-active-attempt",
  ] as const)("refuses a pending delivery with a stale target (%s)", (missing) =>
    Effect.gen(function* () {
      yield* project;
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const sql = yield* SqlClient.SqlClient;
      const id = yield* store.begin(request(canonical), plan());
      expect(yield* store.checkSources([], undefined, id)).toEqual([]);
      if (missing === "run")
        yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${runA}`;
      else if (missing === "attempt")
        yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id = ${attemptA}`;
      else if (missing === "cancelled")
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'cancelled' WHERE run_id = ${runA}`;
      else if (missing === "superseded")
        yield* sql`UPDATE orchestration_v2_projection_run_attempts SET status = 'superseded' WHERE attempt_id = ${attemptA}`;
      else
        yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_object('activeAttemptId', 'attempt:next')
          WHERE run_id = ${runA}`;
      expect(yield* Effect.flip(store.checkSources([], undefined, id))).toMatchObject({
        reason: "stale",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("attributes a native child agent's request to the canonical requesting thread", () =>
    Effect.gen(function* () {
      yield* project;
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const fromChild = request(child, { providerThreadId: childProviderThread });
      expect(yield* store.hasPrior(fromChild)).toBe(false);
      const deliveryId = yield* store.begin(fromChild, plan());

      const attributed = { ...fromChild, scope: scopeOf(canonical) };
      expect(yield* store.read(scopeOf(child))).toEqual([]);
      expect(yield* store.read(scopeOf(canonical))).toMatchObject([
        { deliveryId, request: attributed, status: "uncertain" },
      ]);
      expect((yield* store.observations(scopeOf(child), pluginId, {})).items).toEqual([]);
      expect(
        (yield* store.observations(scopeOf(canonical), pluginId, {})).items.map(
          (item) => item.receipt,
        ),
      ).toMatchObject([
        { deliveryId, runId: runA, attemptId: attemptA, providerThreadId: childProviderThread },
      ]);

      // Both spellings name the same delivery: no second reservation under either thread.
      expect(yield* store.hasPrior(fromChild)).toBe(true);
      expect(yield* store.hasPrior(attributed)).toBe(true);
      for (const replay of [fromChild, attributed])
        expect(yield* Effect.flip(store.begin(replay, plan()))).toMatchObject({
          reason: "uncertain",
        });
      // The same message of the same attempt is one reservation whichever provider thread sends it.
      expect(yield* store.hasPrior(request(canonical))).toBe(true);
      expect(
        yield* store.hasPrior(
          request(canonical, { messageId: MessageId.make("message:attribution-next") }),
        ),
      ).toBe(false);

      // The child provider thread does not make an unrelated thread an owner of run A.
      expect(
        yield* Effect.flip(
          store.begin(request(sibling, { providerThreadId: childProviderThread }), plan()),
        ),
      ).toMatchObject({ reason: "invalid-query" });
      expect((yield* journalCounts).deliveries).toBe(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("never merges a conflicting plan into the reserved request", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      yield* project;
      const original = request(canonical);
      const deliveryId = yield* store.begin(original, plan(["instructions"]));
      const before = yield* journalCounts;
      for (const conflicting of [
        plan(["instructions", "examples"]),
        plan(["instructions"], "revision:2"),
        plan(["instructions"]),
      ])
        expect(yield* Effect.flip(store.begin(original, conflicting))).toMatchObject({
          reason: "uncertain",
        });
      expect(yield* journalCounts).toEqual(before);
      expect(yield* store.read(scopeOf(canonical))).toMatchObject([
        { deliveryId, plan: plan(["instructions"]) },
      ]);
      expect(
        (yield* store.query(scopeOf(canonical), pluginId, {
          source: { sourceId: "source:examples" },
        })).items,
      ).toEqual([]);
      // The other phase of the same message is its own request, not a merge target.
      const steer = yield* store.begin({ ...original, phase: "steer" }, plan(["examples"]));
      expect(steer).not.toBe(deliveryId);
      expect(
        (yield* store.read(scopeOf(canonical))).map((entry) => entry.request.phase).sort(),
      ).toEqual(["start", "steer"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects settling an unknown or contradicted delivery without moving attribution", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      yield* project;
      const first = yield* store.begin(request(canonical), plan());
      yield* store.settle(first, "unsent");
      const retried = request(canonical, { attemptId: RunAttemptId.make("attempt:retry") });
      yield* projectContextTurn(retried);
      expect(yield* store.hasPrior(retried)).toBe(false);
      const second = yield* store.begin(retried, plan());
      const before = yield* store.observations(scopeOf(canonical), pluginId, {});

      expect(yield* Effect.flip(store.settle("delivery:unknown", "accepted"))).toMatchObject({
        reason: "stale",
      });
      // The first attempt's send failed; a late acceptance cannot rewrite that receipt.
      expect(yield* Effect.flip(store.settle(first, "accepted"))).toMatchObject({
        reason: "uncertain",
      });
      yield* store.settle(first, "unsent");
      expect(yield* store.observations(scopeOf(canonical), pluginId, {})).toEqual(before);

      yield* store.settle(second, "accepted");
      expect(yield* Effect.flip(store.settle(second, "unsent"))).toMatchObject({
        reason: "already-delivered",
      });
      const receipts = new Map(
        (yield* store.read(scopeOf(canonical))).map((entry) => [entry.deliveryId, entry]),
      );
      expect(receipts.get(first)).toMatchObject({
        status: "unsent",
        request: { attemptId: attemptA },
      });
      expect(receipts.get(second)).toMatchObject({
        status: "accepted",
        request: { attemptId: "attempt:retry" },
      });
      expect(yield* Effect.flip(store.assertReplayable(retried))).toMatchObject({
        reason: "already-delivered",
      });
      yield* store.assertReplayable(request(canonical));
    }).pipe(Effect.provide(layer)),
  );
});
