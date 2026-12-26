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

// Erasure runs against the fully migrated host schema: project erasure enumerates projected threads.
const layer = ContextDeliveryStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(SecureRandom.layerWebCrypto),
);

const environmentId = EnvironmentId.make("environment:erasure");
const projectId = ProjectId.make("project:erasure");
const otherProjectId = ProjectId.make("project:erasure-other");
const scopeOf = (threadId: string, project = projectId): PluginOperationScope => ({
  environmentId,
  projectId: project,
  threadId: ThreadId.make(threadId),
});
const scope = scopeOf("thread:erasure");
const sibling = scopeOf("thread:erasure-sibling");
const elsewhere = scopeOf("thread:erasure", otherProjectId);

const owner = "example/context";
const neighbour = "example/neighbour";
const erased = "source:erased";
const kept = "source:kept";
const erasedText = "Secret paragraph that must be forgotten.";
const keptText = "Unrelated paragraph that stays.";
const neighbourText = "The neighbour's copy of the same source id.";

const request = (key: string, at: PluginOperationScope = scope): FeatureContextRequest => ({
  scope: at,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId: ProviderThreadId.make("provider-thread:erasure"),
  phase: "start",
  text: "Prompt text is not a cited source.",
});

const entry = (
  pluginId: string,
  contributorId: string,
  items: ReadonlyArray<{ sourceId: string; text: string }>,
): ContextDeliveryStore.ContextPlanEntry => ({
  pluginId,
  releaseId: `${pluginId}@1`,
  generation: "activation:1",
  contributorId,
  contributorVersion: 1,
  items: items.map((item, index) => ({
    localId: `item-${index}`,
    sourceId: item.sourceId,
    sourceRevision: "revision:1",
    text: item.text,
  })),
});

const ownerPlan = [
  entry(owner, "notes", [
    { sourceId: erased, text: erasedText },
    { sourceId: kept, text: keptText },
  ]),
];
const sharedPlan = [
  ...ownerPlan,
  entry(neighbour, "notes", [{ sourceId: erased, text: neighbourText }]),
];

const storedText = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ body: string }>`
    SELECT plan_json || request_json AS body FROM plugin_context_deliveries
    UNION ALL SELECT observation_json FROM plugin_context_history`;
  return rows.map((row) => row.body).join("\n");
});

const historyCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM plugin_context_history`;
  return row!.count;
});

const projectThreads = (threads: ReadonlyArray<PluginOperationScope>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const project of new Set(threads.map((thread) => thread.projectId))) {
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${project}, ${project}, ${`/work/${project}`}, '[]', '2026-12-01', '2026-12-01')`;
    }
    for (const thread of threads) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
         interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
        VALUES (${thread.threadId}, ${thread.projectId}, ${thread.threadId}, 'fixture', 'fixture', 'full-access',
          'default', NULL, '2026-12-01', '2026-12-01', NULL, NULL, '{}')`;
    }
  });

describe("context source erasure", () => {
  it.effect(
    "blanks only the erased owner's copies in scope and leaves a receipt skeleton that says so",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        yield* projectContextTurn(request("accepted"));
        yield* projectContextTurn(request("pending"));
        const accepted = yield* store.begin(request("accepted"), sharedPlan);
        yield* store.settle(accepted, "accepted");
        const pending = yield* store.begin(request("pending"), ownerPlan);
        const siblingDelivery = yield* store.begin(
          yield* projectContextTurn(request("sibling", sibling)),
          ownerPlan,
        );
        yield* store.settle(siblingDelivery, "accepted");
        const elsewhereDelivery = yield* store.begin(
          yield* projectContextTurn(request("elsewhere", elsewhere)),
          ownerPlan,
        );
        yield* store.settle(elsewhereDelivery, "accepted");

        yield* store.eraseSource(scope, owner, erased);

        for (const delivery of yield* store.read(scope)) {
          const ownerItems = delivery.plan.find((plan) => plan.pluginId === owner)!.items;
          // The cited identity stays so the receipt still accounts for the source.
          expect(ownerItems).toEqual([
            { localId: "item-0", sourceId: erased, sourceRevision: "revision:1", text: "" },
            { localId: "item-1", sourceId: kept, sourceRevision: "revision:1", text: keptText },
          ]);
          expect(delivery.request.text).toBe(request("accepted").text);
        }
        expect(
          (yield* store.read(scope)).find((delivery) => delivery.deliveryId === accepted)!.plan[1]!
            .items[0]!.text,
        ).toBe(neighbourText);

        const page = yield* store.query(scope, owner, { source: { sourceId: erased } });
        expect(
          page.items
            .map((item) => [
              item.receipt.deliveryId,
              item.kind,
              item.contentErased,
              item.receipt.status,
            ])
            .sort(),
        ).toEqual(
          [
            [pending, "erasure", true, "uncertain"],
            [accepted, "erasure", true, "accepted"],
          ].sort(),
        );
        expect(page.items.map((item) => item.receipt.sources)).toEqual([
          [
            { localId: "item-0", sourceId: erased, sourceRevision: "revision:1" },
            { localId: "item-1", sourceId: kept, sourceRevision: "revision:1" },
          ],
          [
            { localId: "item-0", sourceId: erased, sourceRevision: "revision:1" },
            { localId: "item-1", sourceId: kept, sourceRevision: "revision:1" },
          ],
        ]);

        // Another plugin, another thread, and another project keep their content and history.
        expect(
          (yield* store.query(scope, neighbour, {})).items.map((item) => [
            item.kind,
            item.contentErased,
          ]),
        ).toEqual([["delivery", false]]);
        for (const untouched of [sibling, elsewhere]) {
          expect((yield* store.read(untouched))[0]!.plan[0]!.items[0]!.text).toBe(erasedText);
          expect(
            (yield* store.observations(untouched, owner, {})).items.map((item) => item.kind),
          ).toEqual(["delivery", "delivery"]);
        }

        const sql = yield* SqlClient.SqlClient;
        const scoped = yield* sql<{ body: string }>`SELECT plan_json AS body
          FROM plugin_context_deliveries WHERE thread_id = ${scope.threadId} AND project_id = ${projectId}
          UNION ALL SELECT observation_json FROM plugin_context_history`;
        expect(scoped.map((row) => row.body).join("\n")).not.toContain(erasedText);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "settles a send that raced erasure without restoring its content or allowing replay",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        yield* projectContextTurn(request("raced"));
        yield* projectContextTurn(request("unsent"));
        const raced = yield* store.begin(request("raced"), ownerPlan);
        const unsent = yield* store.begin(request("unsent"), ownerPlan);
        yield* store.settle(unsent, "unsent");

        yield* store.eraseSource(scope, owner, erased);
        yield* store.settle(raced, "accepted");

        const settled = (yield* store.read(scope)).find((row) => row.deliveryId === raced)!;
        expect(settled).toMatchObject({ status: "accepted" });
        expect(settled.plan[0]!.items[0]!.text).toBe("");
        const latest = (yield* store.query(scope, owner, { messageId: request("raced").messageId }))
          .items;
        expect(latest).toMatchObject([
          {
            kind: "delivery",
            contentErased: true,
            receipt: { deliveryId: raced, status: "accepted" },
          },
        ]);

        expect(yield* store.hasPrior(request("raced"))).toBe(true);
        expect(yield* store.assertReplayable(request("raced")).pipe(Effect.flip)).toMatchObject({
          reason: "already-delivered",
        });

        // An unsent attempt may be retried, but never with the erased source re-attached.
        expect(yield* store.hasPrior(request("unsent"))).toBe(true);
        yield* store.assertReplayable(request("unsent"));
        expect(yield* store.begin(request("unsent"), ownerPlan).pipe(Effect.flip)).toMatchObject({
          reason: "stale",
          erased: { pluginId: owner, erasedContributorId: "notes" },
        });
        const withoutErased = [entry(owner, "notes", [{ sourceId: kept, text: keptText }])];
        const retry = yield* store.begin(request("unsent"), withoutErased);
        yield* store.settle(retry, "accepted");
        expect((yield* store.read(scope)).find((row) => row.deliveryId === retry)!.plan).toEqual(
          withoutErased,
        );
        expect(yield* storedText).not.toContain(erasedText);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps history cursors valid when an erasure has nothing left to remove", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      yield* projectThreads([scope, sibling, scopeOf("thread:erasure-other", otherProjectId)]);
      for (const key of ["first", "second", "third"]) {
        const deliveryId = yield* store.begin(yield* projectContextTurn(request(key)), sharedPlan);
        yield* store.settle(deliveryId, "accepted");
      }
      yield* store.eraseSource(scope, owner, erased);
      const page = yield* store.query(scope, owner, { limit: 1 });
      const feed = yield* store.observations(scope, owner, {});
      const rows = yield* historyCount;

      // Repeat, unknown source, uncited plugin, empty thread, and a project holding no copies.
      yield* store.eraseSource(scope, owner, erased);
      yield* store.eraseSource(scope, owner, "source:never-cited");
      yield* store.eraseSource(scope, "example/uncited", erased);
      yield* store.eraseSource(scopeOf("thread:erasure-empty"), owner, erased);
      yield* store.eraseProjectSource(
        scopeOf("thread:erasure-other", otherProjectId),
        owner,
        erased,
      );

      expect(yield* historyCount).toBe(rows);
      const next = yield* store.query(scope, owner, { limit: 1, cursor: page.nextCursor! });
      expect(next.coverage).toBe("complete");
      expect(next.items).toHaveLength(1);
      expect(yield* store.observations(scope, owner, { cursor: feed.cursor })).toMatchObject({
        items: [],
        hasMore: false,
      });
      expect(
        (yield* store.observations(scope, owner, { cursor: feed.cursor })).resync,
      ).toBeUndefined();
      expect(
        (yield* store.query(scope, neighbour, {})).items.every((item) => !item.contentErased),
      ).toBe(true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "expires only the cursors of histories that lost content, never returning a mixed page",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        yield* projectThreads([scope, sibling]);
        for (const at of [scope, sibling]) {
          for (const key of ["first", "second"]) {
            const deliveryId = yield* store.begin(
              yield* projectContextTurn(request(`${at.threadId}:${key}`, at)),
              sharedPlan,
            );
            yield* store.settle(deliveryId, "accepted");
          }
        }
        const cursors = (at: PluginOperationScope, pluginId: string) =>
          Effect.gen(function* () {
            return {
              page: (yield* store.query(at, pluginId, { limit: 1 })).nextCursor!,
              feed: (yield* store.observations(at, pluginId, {})).cursor,
            };
          });
        const expired = (
          at: PluginOperationScope,
          pluginId: string,
          cursor: { page: string; feed: string },
        ) =>
          Effect.gen(function* () {
            const page = yield* store.query(at, pluginId, { cursor: cursor.page });
            const feed = yield* store.observations(at, pluginId, { cursor: cursor.feed });
            return [page.coverage, feed.resync ?? "valid"] as const;
          });

        const scopeOwner = yield* cursors(scope, owner);
        const siblingOwner = yield* cursors(sibling, owner);
        const scopeNeighbour = yield* cursors(scope, neighbour);
        yield* store.eraseSource(sibling, owner, erased);
        // The sibling thread's owner history changed; the other histories did not.
        expect(yield* expired(sibling, owner, siblingOwner)).toEqual(["expired", "expired"]);
        expect(yield* expired(scope, owner, scopeOwner)).toEqual(["complete", "valid"]);
        expect(yield* expired(scope, neighbour, scopeNeighbour)).toEqual(["complete", "valid"]);

        // A project erasure expires every thread of the project that still held a copy.
        const before = yield* cursors(scope, owner);
        yield* store.eraseProjectSource(sibling, owner, erased);
        expect(yield* expired(scope, owner, before)).toEqual(["expired", "expired"]);
        const fresh = yield* store.query(scope, owner, {});
        expect(fresh.items.every((item) => item.kind === "erasure" && item.contentErased)).toBe(
          true,
        );
      }).pipe(Effect.provide(layer)),
  );
});
