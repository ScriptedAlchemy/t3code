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

const layer = ContextDeliveryStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(SecureRandom.layerWebCrypto),
);

const environmentId = EnvironmentId.make("environment:project-erasure");
const projectA = ProjectId.make("project:erasure-a");
const projectB = ProjectId.make("project:erasure-b");
const home = { environmentId, projectId: projectA, threadId: ThreadId.make("thread:home") };
const sibling = { ...home, threadId: ThreadId.make("thread:sibling") };
const other = { ...home, projectId: projectB, threadId: ThreadId.make("thread:other") };
const moved = { ...sibling, projectId: projectB };

const pluginA = "example/context";
const pluginB = "example/neighbour";
const collectionId = "notes";
const contributorId = "project-notes";
const sourceId = "source:project-notes";
const sourceQuery = { source: { sourceId } };
const erasedContributor = { pluginId: pluginA, erasedContributorId: contributorId };

const request = (scope: PluginOperationScope, key: string): FeatureContextRequest => ({
  scope,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId: ProviderThreadId.make(`provider-thread:${scope.threadId}`),
  phase: "start",
  text: "Use the project notes.",
});

const source = (revision = 1) => ({
  localId: "note",
  sourceId,
  sourceRevision: `revision:${revision}`,
});
const entry = (
  pluginId: string,
  text: string,
  revision = 1,
): ContextDeliveryStore.ContextPlanEntry => ({
  pluginId,
  releaseId: `${pluginId}@1`,
  generation: "activation:1",
  contributorId,
  contributorVersion: 1,
  items: [{ ...source(revision), text }],
});

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const projectId of [projectA, projectB]) {
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${projectId}, ${`/work/${projectId}`}, '[]', '2026-12-01', '2026-12-01')`;
  }
  for (const { projectId, threadId } of [home, sibling, other]) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
       interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (${threadId}, ${projectId}, ${threadId}, 'fixture', 'fixture', 'full-access',
        'default', NULL, '2026-12-01', '2026-12-01', NULL, NULL, '{}')`;
  }
});

const moveSibling = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = ${moved.projectId}
    WHERE thread_id = ${moved.threadId}`;
});

const deliver = Effect.fnUntraced(function* (
  turn: FeatureContextRequest,
  plan: ReadonlyArray<ContextDeliveryStore.ContextPlanEntry>,
) {
  const store = yield* ContextDeliveryStore.ContextDeliveryStore;
  yield* projectContextTurn(turn);
  const id = yield* store.begin(turn, plan);
  yield* store.settle(id, "accepted");
  return id;
});

const storedBodies = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ body: string }>`SELECT plan_json AS body FROM plugin_context_deliveries
    UNION ALL SELECT observation_json FROM plugin_context_history`;
  return rows.map(({ body }) => body).join("\n");
});

describe("project context source erasure", () => {
  it.effect("erases the owner's copies across project threads and spares other histories", () =>
    Effect.gen(function* () {
      yield* setup;
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const fixtures = [];
      for (const scope of [home, sibling, other]) {
        const plan = [
          entry(pluginA, `Owner notes for ${scope.threadId}.`),
          entry(pluginB, `Neighbour notes for ${scope.threadId}.`),
        ] as const;
        const id = yield* deliver(request(scope, scope.threadId), plan);
        fixtures.push({
          scope,
          plan,
          id,
          ownerFeed: yield* store.observations(scope, pluginA, {}),
          neighbourFeed: yield* store.observations(scope, pluginB, {}),
        });
      }

      yield* store.eraseProjectSource(home, pluginA, sourceId);

      for (const { scope, plan, id, ownerFeed, neighbourFeed } of fixtures) {
        const erased = scope.projectId === projectA;
        const expectedPlan = erased ? [entry(pluginA, ""), plan[1]] : plan;
        expect(yield* store.read(scope)).toMatchObject([{ deliveryId: id, plan: expectedPlan }]);
        const ownerLeaf = {
          kind: erased ? "erasure" : "delivery",
          contentErased: erased,
          receipt: { deliveryId: id, status: "accepted", sources: [source()] },
        };
        expect((yield* store.query(scope, pluginA, sourceQuery)).items).toMatchObject([ownerLeaf]);
        const ownerAfter = yield* store.observations(scope, pluginA, {});
        expect(ownerAfter.items.at(-1)).toMatchObject(ownerLeaf);
        expect(ownerAfter.items).toHaveLength(ownerFeed.items.length + (erased ? 1 : 0));
        const ownerCatchup = yield* store.observations(scope, pluginA, {
          cursor: ownerFeed.cursor,
        });
        expect(ownerCatchup.items).toEqual([]);
        expect(ownerCatchup.resync).toBe(erased ? "expired" : undefined);

        expect((yield* store.query(scope, pluginB, sourceQuery)).items).toMatchObject([
          {
            kind: "delivery",
            contentErased: false,
            receipt: { deliveryId: id, sources: [source()] },
          },
        ]);
        expect((yield* store.observations(scope, pluginB, {})).items).toEqual(neighbourFeed.items);
        const neighbourCatchup = yield* store.observations(scope, pluginB, {
          cursor: neighbourFeed.cursor,
        });
        expect(neighbourCatchup.items).toEqual([]);
        expect(neighbourCatchup.resync).toBeUndefined();
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("erases moved deliveries in the source project without exposing them elsewhere", () =>
    Effect.gen(function* () {
      yield* setup;
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const original = "Notes from the original project, before the move.";
      const id = yield* deliver(request(sibling, "before-move"), [entry(pluginA, original)]);
      yield* moveSibling;
      expect(yield* store.read(sibling)).toMatchObject([
        { deliveryId: id, plan: [entry(pluginA, original)] },
      ]);

      yield* store.eraseProjectSource(home, pluginA, sourceId);

      expect(yield* store.read(sibling)).toMatchObject([
        { deliveryId: id, plan: [entry(pluginA, "")] },
      ]);
      expect((yield* store.query(sibling, pluginA, sourceQuery)).items).toMatchObject([
        { kind: "erasure", contentErased: true, receipt: { deliveryId: id } },
      ]);
      expect(yield* store.read(moved)).toEqual([]);
      expect((yield* store.query(moved, pluginA, sourceQuery)).items).toEqual([]);
      expect((yield* store.observations(moved, pluginA, {})).items).toEqual([]);
      expect(yield* storedBodies).not.toContain(original);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("admits the same source ID in the new project of a moved, erased thread", () =>
    Effect.gen(function* () {
      yield* setup;
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const original = "Erased notes from the first project.";
      const replacement = "Independent notes from the second project.";
      const oldTurn = request(sibling, "same-turn-key");
      const oldId = yield* deliver(oldTurn, [entry(pluginA, original)]);
      yield* store.eraseProjectSource(home, pluginA, sourceId);
      yield* moveSibling;

      const newTurn = { ...oldTurn, scope: moved };
      expect(yield* store.hasPrior(newTurn)).toBe(false);
      yield* store.assertReplayable(newTurn);
      const newId = yield* deliver(newTurn, [entry(pluginA, replacement, 2)]);
      expect(newId).not.toBe(oldId);
      yield* store.eraseProjectSource(home, pluginA, sourceId);

      expect(yield* store.read(moved)).toMatchObject([
        { deliveryId: newId, plan: [entry(pluginA, replacement, 2)] },
      ]);
      expect((yield* store.query(moved, pluginA, sourceQuery)).items).toMatchObject([
        {
          kind: "delivery",
          contentErased: false,
          receipt: { deliveryId: newId, status: "accepted", sources: [source(2)] },
        },
      ]);
      expect(
        (yield* store.observations(moved, pluginA, {})).items.map(
          (item) => item.receipt.deliveryId,
        ),
      ).toEqual([newId, newId]);
      expect(yield* store.read(sibling)).toMatchObject([
        { deliveryId: oldId, plan: [entry(pluginA, "")] },
      ]);
      expect(yield* storedBodies).not.toContain(original);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reports pending erasure and keeps a late acceptance redacted", () =>
    Effect.gen(function* () {
      yield* setup;
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const sql = yield* SqlClient.SqlClient;
      const cited = { pluginId: pluginA, projectId: projectA, collectionId, revision: 1 };
      yield* sql`INSERT INTO plugin_project_collections
        (plugin_id, collection_id, project_id, revision, schema_version, minimum_reader_version, migrations_json)
        VALUES (${pluginA}, ${collectionId}, ${projectA}, ${cited.revision}, 1, 1, '[]')`;
      const original = "Reserved notes that must not survive erasure.";
      const turn = yield* projectContextTurn(request(sibling, "pending"));
      const id = yield* store.begin(turn, [entry(pluginA, original)]);
      expect(yield* store.checkSources([cited], undefined, id)).toEqual([]);
      expect(yield* storedBodies).toContain(original);

      yield* store.eraseProjectSource(home, pluginA, sourceId);
      expect(yield* store.checkSources([cited], undefined, id)).toEqual([erasedContributor]);
      expect((yield* store.query(sibling, pluginA, sourceQuery)).items).toMatchObject([
        { kind: "erasure", contentErased: true, receipt: { deliveryId: id, status: "uncertain" } },
      ]);
      yield* store.settle(id, "accepted");

      expect(yield* store.read(sibling)).toMatchObject([
        { deliveryId: id, status: "accepted", plan: [entry(pluginA, "")] },
      ]);
      expect((yield* store.query(sibling, pluginA, sourceQuery)).items).toMatchObject([
        { contentErased: true, receipt: { deliveryId: id, status: "accepted" } },
      ]);
      const feed = yield* store.observations(sibling, pluginA, {});
      expect(feed.items.at(-1)).toMatchObject({
        contentErased: true,
        receipt: { deliveryId: id, status: "accepted" },
      });
      expect(yield* storedBodies).not.toContain(original);
      expect(yield* store.hasPrior(turn)).toBe(true);
      expect(yield* store.assertReplayable(turn).pipe(Effect.flip)).toMatchObject({
        reason: "already-delivered",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects new revisions of a tombstoned source without repeating the erasure", () =>
    Effect.gen(function* () {
      yield* setup;
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const original = "Revision one of the erased project notes.";
      const recreated = "Revision two of the erased project notes.";
      const id = yield* deliver(request(sibling, "original"), [entry(pluginA, original)]);
      yield* store.eraseProjectSource(home, pluginA, sourceId);
      const page = yield* store.query(sibling, pluginA, sourceQuery);
      const feed = yield* store.observations(sibling, pluginA, {});

      const retry = yield* projectContextTurn(request(sibling, "recreated"));
      yield* store.assertReplayable(retry);
      expect(
        yield* store.begin(retry, [entry(pluginA, recreated, 2)]).pipe(Effect.flip),
      ).toMatchObject({
        reason: "stale",
        erased: erasedContributor,
      });
      expect(yield* store.hasPrior(retry)).toBe(false);
      yield* store.eraseProjectSource(home, pluginA, sourceId);

      expect(yield* store.read(sibling)).toMatchObject([
        { deliveryId: id, plan: [entry(pluginA, "")] },
      ]);
      expect(page.items).toMatchObject([
        { kind: "erasure", contentErased: true, receipt: { deliveryId: id, sources: [source()] } },
      ]);
      expect(yield* store.query(sibling, pluginA, sourceQuery)).toEqual(page);
      expect(yield* store.observations(sibling, pluginA, {})).toEqual(feed);
      const catchup = yield* store.observations(sibling, pluginA, { cursor: feed.cursor });
      expect(catchup.items).toEqual([]);
      expect(catchup.resync).toBeUndefined();
      const stored = yield* storedBodies;
      expect(stored).not.toContain(original);
      expect(stored).not.toContain(recreated);
    }).pipe(Effect.provide(layer)),
  );
});
