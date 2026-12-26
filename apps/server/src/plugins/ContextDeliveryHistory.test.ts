import { describe, expect, it } from "effect-rstest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProviderSessionId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  FeatureContextDeliveryObservation,
  FeatureContextDeliveryQuery,
  FeatureContextRequest,
} from "@t3tools/plugin-api/feature-context";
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

const scope: PluginOperationScope = {
  environmentId: EnvironmentId.make("environment:context-history"),
  projectId: ProjectId.make("project:context-history"),
  threadId: ThreadId.make("thread:context-history"),
};
const pluginId = "example/history";
const otherPluginId = "example/neighbor";
const providerThreadId = ProviderThreadId.make("provider-thread:context-history");
const sourceText = "Retained history source text.";
const neighborText = "Neighbor plugin source text.";
const timestamp = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");

const request = (key: string, owner: PluginOperationScope = scope): FeatureContextRequest => ({
  scope: owner,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId,
  phase: "start",
  text: "Prompt text the journal must not expose.",
});

const entry = (
  owner: string,
  sourceId: string,
  sourceRevision: string,
  text: string,
): ContextDeliveryStore.ContextPlanEntry => ({
  pluginId: owner,
  releaseId: `${owner}:release`,
  generation: "activation:1",
  contributorId: "history",
  contributorVersion: 1,
  items: [{ localId: "item", sourceId, sourceRevision, text }],
});
const plan = (sourceId = "source:policy", sourceRevision = "revision:1") => [
  entry(pluginId, sourceId, sourceRevision, sourceText),
];

const providerUpdate = (
  sequence: number,
  nativeId: string,
  sessionId: string,
  threadId = scope.threadId,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`history-native:${sequence}`),
    type: "provider-thread.updated",
    threadId,
    occurredAt: timestamp,
    payload: {
      id: providerThreadId,
      driver: ProviderDriverKind.make("fixture"),
      providerInstanceId: ProviderInstanceId.make("instance-fixture"),
      providerSessionId: ProviderSessionId.make(sessionId),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver: ProviderDriverKind.make("fixture"), nativeId, strength: "strong" },
      nativeConversationHeadRef: null,
      status: "active",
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

const storageLayer = () =>
  ContextDeliveryStore.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(
        runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD }).pipe(
          Effect.andThen(migrateContextDeliveries),
          Effect.andThen(migrateContextHistory),
        ),
      ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );

/** Follows nextCursor to the end, asserting every page reports the first page's watermark. */
const walk = Effect.fn("walk")(function* (
  owner: PluginOperationScope,
  plugin: string,
  query: Omit<FeatureContextDeliveryQuery, "cursor">,
  betweenPages: Effect.Effect<void, never, SqlClient.SqlClient> = Effect.void,
) {
  const store = yield* ContextDeliveryStore.ContextDeliveryStore;
  const pages = [yield* store.query(owner, plugin, query)];
  while (pages.at(-1)!.nextCursor !== null) {
    yield* betweenPages;
    pages.push(yield* store.query(owner, plugin, { ...query, cursor: pages.at(-1)!.nextCursor! }));
  }
  expect(new Set(pages.map((page) => page.watermark)).size).toBe(1);
  return pages.flatMap((page) => page.items);
});
const ids = (items: ReadonlyArray<FeatureContextDeliveryObservation>) =>
  items.map((item) => item.receipt.deliveryId);

describe("context delivery history boundaries", () => {
  it.effect(
    "pins every page to the first watermark while sends settle, arrive and cross native boundaries",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const delivered: string[] = [];
        for (let index = 0; index < 5; index++)
          delivered.push(
            yield* store.begin(yield* projectContextTurn(request(`pinned:${index}`)), plan()),
          );
        let round = 0;
        const items = yield* walk(
          scope,
          pluginId,
          { limit: 2 },
          Effect.gen(function* () {
            round++;
            // Each change lands after the pinned watermark: a settlement of an unread send,
            // a settlement of an already read send, a new send and a native boundary.
            yield* store.settle(delivered[round === 1 ? 1 : 0]!, "accepted");
            yield* store.settle(delivered[4]!, "dropped");
            yield* store.begin(yield* projectContextTurn(request(`late:${round}`)), plan());
            yield* store.recordHostEvents([
              providerUpdate(round, "native:first", `session:${round}`),
            ]);
          }).pipe(Effect.orDie),
        );
        expect(round).toBe(2);
        expect(ids(items)).toEqual([...delivered].reverse());
        expect(items.every((item) => item.kind === "delivery")).toBe(true);
        expect(items.every((item) => item.receipt.status === "uncertain")).toBe(true);

        const fresh = yield* walk(scope, pluginId, { limit: 3 });
        expect(new Set(ids(fresh)).size).toBe(fresh.length);
        expect(fresh).toHaveLength(7);
        const latest = new Map(fresh.map((item) => [item.receipt.deliveryId, item]));
        expect(latest.get(delivered[0]!)?.receipt.status).toBe("accepted");
        expect(latest.get(delivered[1]!)?.receipt.status).toBe("accepted");
        expect(latest.get(delivered[4]!)?.receipt.status).toBe("dropped");
        expect(
          fresh
            .filter((item) => item.kind === "native-boundary")
            .map((item) => item.nativeBoundary?.reason),
        ).toEqual(["replaced", "identified"]);
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect(
    "applies source, revision and native session filters before pagination and exhausts only matches",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        yield* projectContextTurn(request("session"));
        const sessionId = (yield* store.readNativeSession(request("session"))).id;
        const expected = {
          revision: [] as string[],
          epochZero: [] as string[],
          later: [] as string[],
        };
        for (let index = 0; index < 4; index++) {
          const matching = yield* store.begin(
            yield* projectContextTurn(request(`match:${index}`)),
            plan(),
          );
          expected.revision.push(matching);
          expected.epochZero.push(matching);
          expected.epochZero.push(
            yield* store.begin(
              yield* projectContextTurn(request(`revision:${index}`)),
              plan("source:policy", "revision:2"),
            ),
          );
          expected.epochZero.push(
            yield* store.begin(
              yield* projectContextTurn(request(`other-source:${index}`)),
              plan("source:other"),
            ),
          );
          // Another plugin shares the source identity; its rows never satisfy this plugin's filter.
          yield* store.begin(yield* projectContextTurn(request(`neighbor:${index}`)), [
            entry(otherPluginId, "source:policy", "revision:1", neighborText),
          ]);
        }
        yield* store.recordHostEvents([providerUpdate(1, "native:a", "session:a")]);
        yield* store.recordHostEvents([providerUpdate(2, "native:b", "session:b")]);
        for (let index = 0; index < 3; index++) {
          const later = yield* store.begin(
            yield* projectContextTurn(request(`after-boundary:${index}`)),
            plan(),
          );
          expected.revision.push(later);
          expected.later.push(later);
        }

        const byRevision = yield* walk(scope, pluginId, {
          source: { sourceId: "source:policy", sourceRevision: "revision:1" },
          limit: 2,
        });
        expect(ids(byRevision)).toEqual([...expected.revision].reverse());
        expect(
          byRevision.every((item) =>
            item.receipt.sources.every((source) => source.sourceRevision === "revision:1"),
          ),
        ).toBe(true);

        const epochZero = yield* walk(scope, pluginId, {
          nativeSession: { id: sessionId, continuityEpoch: 0 },
          limit: 4,
        });
        expect(ids(epochZero)).toEqual([...expected.epochZero].reverse());
        expect(epochZero.every((item) => item.nativeSession.continuityEpoch === 0)).toBe(true);

        const epochOne = yield* walk(scope, pluginId, {
          nativeSession: { id: sessionId, continuityEpoch: 1 },
          limit: 1,
        });
        expect(ids(epochOne)).toEqual([...expected.later].reverse());
        expect(
          (yield* store.query(scope, pluginId, {
            nativeSession: { id: sessionId, continuityEpoch: 1 },
            limit: 1,
          })).coverage,
        ).toBe("unknown");

        const neighbor = yield* walk(scope, otherPluginId, {
          source: { sourceId: "source:policy" },
          limit: 3,
        });
        expect(neighbor).toHaveLength(4);
        expect(JSON.stringify([byRevision, epochZero, neighbor])).not.toContain(sourceText);
        expect(JSON.stringify(neighbor)).not.toContain(neighborText);
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect(
    "rejects cursors bound elsewhere and expires them after erasure, epoch replacement or rollback",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sql = yield* SqlClient.SqlClient;
        for (let index = 0; index < 4; index++)
          yield* store.begin(yield* projectContextTurn(request(`cursor:${index}`)), plan());
        const sessionId = (yield* store.readNativeSession(request("cursor:0"))).id;
        const filtered = {
          nativeSession: { id: sessionId, continuityEpoch: 0 },
          source: { sourceId: "source:policy" },
          limit: 1,
        } satisfies FeatureContextDeliveryQuery;
        const page = yield* store.query(scope, pluginId, filtered);
        const cursor = page.nextCursor!;
        const feed = yield* store.observations(scope, pluginId, { limit: 1 });
        expect(feed.hasMore).toBe(true);

        const rebound: ReadonlyArray<[PluginOperationScope, FeatureContextDeliveryQuery]> = [
          [scope, { ...filtered, nativeSession: { id: sessionId }, cursor }],
          [scope, { ...filtered, nativeSession: { id: "session:other" }, cursor }],
          [scope, { source: filtered.source, cursor }],
          [scope, { nativeSession: filtered.nativeSession, cursor }],
          [
            scope,
            {
              ...filtered,
              source: { sourceId: "source:policy", sourceRevision: "revision:1" },
              cursor,
            },
          ],
          [
            { ...scope, projectId: ProjectId.make("project:moved") },
            { ...filtered, cursor },
          ],
          [
            { ...scope, threadId: ThreadId.make("thread:other") },
            { ...filtered, cursor },
          ],
          [scope, { ...filtered, cursor: feed.cursor }],
          [scope, { ...filtered, cursor: "not-a-cursor" }],
        ];
        for (const [owner, query] of rebound)
          expect(yield* store.query(owner, pluginId, query).pipe(Effect.flip)).toMatchObject({
            reason: "invalid-query",
          });
        for (const bad of [cursor, "not-a-cursor", feed.cursor.slice(0, -2)])
          expect(yield* store.observations(scope, pluginId, { cursor: bad })).toMatchObject({
            items: [],
            resync: "invalid-cursor",
          });
        expect(
          yield* store.observations(scope, otherPluginId, { cursor: feed.cursor }),
        ).toMatchObject({ items: [], resync: "invalid-cursor" });
        // The bound cursor still continues while the journal is unchanged.
        expect(
          ids((yield* store.query(scope, pluginId, { ...filtered, cursor })).items),
        ).toHaveLength(1);

        // Journal epoch replacement: nothing from the old journal is served, not even partially.
        yield* sql`UPDATE plugin_context_history_epoch SET epoch = 7 WHERE id = 1`;
        expect(yield* store.query(scope, pluginId, { ...filtered, cursor })).toMatchObject({
          items: [],
          nextCursor: null,
          coverage: "expired",
        });
        const resynced = yield* store.observations(scope, pluginId, { cursor: feed.cursor });
        expect(resynced).toMatchObject({ items: [], hasMore: false, resync: "expired" });
        const newer = yield* store.begin(yield* projectContextTurn(request("after-epoch")), plan());
        const caughtUp = yield* store.observations(scope, pluginId, { cursor: resynced.cursor });
        expect(caughtUp.resync).toBeUndefined();
        expect(ids(caughtUp.items)).toEqual([newer]);

        // A journal rolled back behind a cursor's watermark is expired, never re-read from the middle.
        const beforeRollback = yield* store.observations(scope, pluginId, { limit: 1 });
        expect(beforeRollback.hasMore).toBe(true);
        yield* sql`DELETE FROM plugin_context_history WHERE sequence > ${beforeRollback.items[0]!.sequence}`;
        expect(
          yield* store.observations(scope, pluginId, { cursor: beforeRollback.cursor }),
        ).toMatchObject({ items: [], resync: "expired" });
        yield* store.begin(yield* projectContextTurn(request("after-rollback:0")), plan());
        yield* store.begin(yield* projectContextTurn(request("after-rollback:1")), plan());
        const rolledBackPage = yield* store.query(scope, pluginId, { limit: 1 });
        yield* sql`DELETE FROM plugin_context_history WHERE sequence >= ${rolledBackPage.watermark}`;
        expect(
          yield* store.query(scope, pluginId, { limit: 1, cursor: rolledBackPage.nextCursor! }),
        ).toMatchObject({ items: [], coverage: "expired" });

        // Source erasure expires both readers.
        yield* store.begin(yield* projectContextTurn(request("before-erasure")), plan());
        const beforeErasure = yield* store.query(scope, pluginId, { limit: 1 });
        const feedBeforeErasure = yield* store.observations(scope, pluginId, { limit: 1 });
        yield* store.eraseSource(scope, pluginId, "source:policy");
        expect(
          yield* store.query(scope, pluginId, { limit: 1, cursor: beforeErasure.nextCursor! }),
        ).toMatchObject({ items: [], coverage: "expired" });
        expect(
          yield* store.observations(scope, pluginId, { cursor: feedBeforeErasure.cursor }),
        ).toMatchObject({ items: [], resync: "expired" });
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect(
    "keeps observations per plugin and conversation scope and reports erasure without text",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sql = yield* SqlClient.SqlClient;
        const neighbors: ReadonlyArray<PluginOperationScope> = [
          { ...scope, environmentId: EnvironmentId.make("environment:other") },
          { ...scope, projectId: ProjectId.make("project:other") },
          { ...scope, threadId: ThreadId.make("thread:other") },
        ];
        const shared = yield* store.begin(yield* projectContextTurn(request("shared")), [
          entry(pluginId, "source:policy", "revision:1", sourceText),
          entry(otherPluginId, "source:policy", "revision:1", neighborText),
        ]);
        yield* store.settle(shared, "accepted");
        const neighborOnly = yield* store.begin(
          yield* projectContextTurn(request("neighbor-only")),
          [entry(otherPluginId, "source:neighbor", "revision:1", neighborText)],
        );
        for (const owner of neighbors)
          yield* store.begin(yield* projectContextTurn(request("elsewhere", owner)), plan());

        const mine = yield* store.observations(scope, pluginId, {});
        expect(mine.items.map((item) => [item.receipt.deliveryId, item.receipt.status])).toEqual([
          [shared, "uncertain"],
          [shared, "accepted"],
        ]);
        expect(mine.items.every((item) => item.receipt.releaseId === `${pluginId}:release`)).toBe(
          true,
        );
        const theirs = yield* store.observations(scope, otherPluginId, {});
        expect(ids(theirs.items)).toEqual([shared, shared, neighborOnly]);
        expect(
          theirs.items.every((item) => item.receipt.releaseId === `${otherPluginId}:release`),
        ).toBe(true);
        for (const owner of neighbors) {
          const elsewhere = yield* store.observations(owner, pluginId, {});
          expect(elsewhere.items).toHaveLength(1);
          expect(ids(elsewhere.items)).not.toContain(shared);
          expect((yield* store.observations(owner, otherPluginId, {})).items).toEqual([]);
        }

        yield* store.eraseSource(scope, pluginId, "source:policy");
        const erased = yield* store.observations(scope, pluginId, { cursor: mine.cursor });
        expect(erased.resync).toBe("expired");
        const rebuilt = yield* store.observations(scope, pluginId, {});
        expect(rebuilt.items.at(-1)).toMatchObject({
          kind: "erasure",
          contentErased: true,
          receipt: {
            deliveryId: shared,
            status: "accepted",
            sources: [{ sourceId: "source:policy" }],
          },
        });
        expect((yield* store.query(scope, pluginId, {})).items).toMatchObject([
          { kind: "erasure", contentErased: true },
        ]);
        // The neighbor's copy of the same source identity is untouched and still reads as present.
        const neighborFeed = yield* store.observations(scope, otherPluginId, {});
        expect(neighborFeed.items.map((item) => item.kind)).toEqual([
          "delivery",
          "delivery",
          "delivery",
        ]);
        expect(neighborFeed.items.every((item) => !item.contentErased)).toBe(true);
        // Other scopes keep their own unerased copy of the source.
        expect((yield* store.observations(neighbors[2]!, pluginId, {})).items).toMatchObject([
          { kind: "delivery", contentErased: false },
        ]);
        const journal = yield* sql<{ observation_json: string }>`SELECT observation_json
          FROM plugin_context_history`;
        expect(JSON.stringify(journal)).not.toContain(sourceText);
        expect(JSON.stringify(journal)).not.toContain(neighborText);
        expect(JSON.stringify([rebuilt, neighborFeed])).not.toContain("Prompt text");
        const [retained] = yield* sql<{ plan_json: string }>`SELECT plan_json
          FROM plugin_context_deliveries WHERE delivery_id = ${shared}`;
        expect(retained!.plan_json).not.toContain(sourceText);
        expect(retained!.plan_json).toContain(neighborText);
      }).pipe(Effect.provide(storageLayer())),
  );

  it.effect(
    "never exposes a moved thread's earlier project history under its new project scope",
    () =>
      Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const moved: PluginOperationScope = { ...scope, projectId: ProjectId.make("project:new") };
        const earlier = yield* store.begin(
          yield* projectContextTurn(request("before-move")),
          plan(),
        );
        yield* store.settle(earlier, "accepted");
        const earlierSession = yield* store.readNativeSession(request("before-move"));
        const earlierPage = yield* store.query(scope, pluginId, {});
        const earlierFeed = yield* store.observations(scope, pluginId, {});

        expect(yield* store.query(moved, pluginId, {})).toMatchObject({
          items: [],
          coverage: "complete",
          nextCursor: null,
        });
        expect((yield* store.observations(moved, pluginId, {})).items).toEqual([]);
        expect(
          yield* store.query(moved, pluginId, { nativeSession: { id: earlierSession.id } }),
        ).toMatchObject({ items: [], coverage: "unknown" });
        expect(
          yield* store.query(moved, pluginId, { source: { sourceId: "source:policy" } }),
        ).toMatchObject({ items: [], coverage: "complete" });
        expect(
          yield* store.observations(moved, pluginId, { cursor: earlierFeed.cursor }),
        ).toMatchObject({ items: [], resync: "invalid-cursor" });
        yield* projectContextTurn(request("after-move", moved));
        const movedSession = yield* store.readNativeSession(request("after-move", moved));
        expect(movedSession.id).not.toBe(earlierSession.id);
        expect(movedSession.continuityEpoch).toBe(0);

        const later = yield* store.begin(request("after-move", moved), plan());
        yield* store.recordHostEvents([providerUpdate(1, "native:a", "session:a")]);
        yield* store.recordHostEvents([providerUpdate(2, "native:b", "session:b")]);

        const movedHistory = yield* walk(moved, pluginId, { limit: 1 });
        expect(new Set(ids(movedHistory))).toEqual(new Set([later]));
        expect(movedHistory.every((item) => item.nativeSession.id === movedSession.id)).toBe(true);
        const movedFeed = yield* store.observations(moved, pluginId, {});
        expect(ids(movedFeed.items)).not.toContain(earlier);
        expect(movedFeed.items.map((item) => item.nativeBoundary?.reason ?? item.kind)).toEqual([
          "delivery",
          "identified",
          "replaced",
        ]);

        const earlierHistory = yield* store.query(scope, pluginId, {});
        expect(new Set(ids(earlierHistory.items))).toEqual(new Set([earlier]));
        expect(earlierHistory.items).toEqual(earlierPage.items);
        expect(
          (yield* store.observations(scope, pluginId, { cursor: earlierFeed.cursor })).items,
        ).toEqual([]);
        expect((yield* store.read(scope))[0]?.request.nativeThreadId).toBeUndefined();
        expect(earlierHistory.watermark).toBeGreaterThan(earlierPage.watermark);
        expect(
          yield* store.query(scope, pluginId, { nativeSession: { id: movedSession.id } }),
        ).toMatchObject({ items: [], coverage: "unknown" });
      }).pipe(Effect.provide(storageLayer())),
  );
});
