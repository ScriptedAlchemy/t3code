import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  PLUGIN_SUBSCRIPTION_MAX_BYTES,
  ProjectId,
  ThreadId,
  type PluginSubscriptionInput,
} from "@t3tools/contracts";
import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import migrateDomain from "../persistence/FederationMigrations/135_FeatureDomainTransactions.ts";
import type { PinnedDomainRegistration } from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as FeatureSubscriptions from "./FeatureSubscriptions.ts";

const identity = {
  pluginId: "example/progress",
  domainId: "progress",
  scope: {
    environmentId: EnvironmentId.make("environment:progress"),
    projectId: ProjectId.make("project:progress"),
    threadId: ThreadId.make("thread:progress"),
  },
};
const definition = { localId: "progress", version: "1", domainId: identity.domainId };
const domain: FeatureDomainImplementation = {
  declaration: {
    localId: identity.domainId,
    stateVersion: 1,
    commands: [{ localId: "advance", version: "1" }],
    events: [{ localId: "advanced", version: 1 }],
    tasks: [],
  },
  state: Schema.Struct({ count: Schema.Int }),
  initialState: { count: 0 },
  commands: [],
  events: [{ localId: "advanced", version: 1, payload: Schema.Json }],
  tasks: [],
};
const input = (cursor?: string): PluginSubscriptionInput => ({
  pluginId: identity.pluginId,
  releaseId: "progress-v1",
  generation: "generation-1",
  subscriptionId: definition.localId,
  subscriptionVersion: definition.version,
  requestId: "request:progress",
  scope: identity.scope,
  ...(cursor === undefined ? {} : { cursor }),
});
const database = NodeSqliteClient.layer({ filename: ":memory:" });
const storage = DomainStore.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(migrateDomain).pipe(Layer.provideMerge(database))),
);
const testLayer = FeatureSubscriptions.layer.pipe(Layer.provideMerge(storage));
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* DomainStore.DomainStore;
  const subscriptions = yield* FeatureSubscriptions.FeatureSubscriptions;
  yield* store.install(identity.pluginId, domain.declaration);
  const registration: PinnedDomainRegistration = {
    pluginId: identity.pluginId,
    releaseId: "progress-v1",
    generation: "generation-1",
    domain,
    scope: yield* Effect.scope,
    isCurrent: () => true,
  };
  const persist = Effect.fn("fixture.persist")(function* (
    revision: number,
    options: {
      readonly noEvent?: boolean;
      readonly padding?: number;
      readonly commandId?: string;
      readonly relations?: number;
    } = {},
  ) {
    yield* sql.withTransaction(
      store.persist(
        {
          ...identity,
          commandId: options.commandId ?? `advance:${revision}`,
          commandName: "advance",
          commandVersion: "1",
          fingerprint: `advance:${revision}`,
          stateVersion: 1,
          expectedRevision: revision - 1,
          coreRevisions: [],
          logicalTime: "2026-11-30T00:00:00.000Z",
          eventIds: [`advanced:${revision}`],
          plan: {
            state: { count: revision },
            events: options.noEvent
              ? []
              : [
                  {
                    localId: "advanced",
                    version: 1,
                    payload: { count: revision, padding: "x".repeat(options.padding ?? 0) },
                  },
                ],
            intents:
              options.relations === undefined
                ? []
                : Array.from({ length: options.relations }, (_, index) => ({
                    type: "relation.put" as const,
                    localId: `link-${index}`,
                    targetThreadId: ThreadId.make(`thread:target-${index}`),
                  })),
            jobs: [],
            result: { count: revision },
          },
        },
        0,
      ),
    );
  });
  const first = Effect.fn("fixture.first")(function* (cursor?: string) {
    const frames = yield* subscriptions
      .subscribe(input(cursor), definition, registration)
      .pipe(Stream.take(1), Stream.runCollect);
    const frame = frames[0]!;
    if (frame.type === "resync") return yield* Effect.die("Expected a snapshot frame");
    return frame;
  });
  return { sql, store, subscriptions, registration, persist, first };
});

describe("FeatureSubscriptions", () => {
  it.effect("does not lose a commit between the initial snapshot and live observation", () =>
    Effect.gen(function* () {
      const { store, registration, persist } = yield* setup;
      let inject = true;
      const raced = yield* Effect.provide(
        FeatureSubscriptions.FeatureSubscriptions,
        FeatureSubscriptions.layer.pipe(
          Layer.provide(
            Layer.succeed(DomainStore.DomainStore, {
              ...store,
              readFeed: (...args) =>
                store.readFeed(...args).pipe(
                  Effect.tap(() => {
                    if (!inject) return Effect.void;
                    inject = false;
                    return persist(1).pipe(Effect.orDie);
                  }),
                ),
            }),
          ),
          Layer.fresh,
        ),
      );
      const frames = yield* raced
        .subscribe(input(), definition, registration)
        .pipe(Stream.take(2), Stream.runCollect);
      expect(frames).toMatchObject([
        { type: "snapshot", snapshot: { revision: 0, state: { count: 0 } }, events: [] },
        {
          type: "update",
          snapshot: { revision: 1, state: { count: 1 } },
          events: [{ eventId: "advanced:1", revision: 1 }],
        },
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("resumes committed observations across observer disconnect and a new activation", () =>
    Effect.gen(function* () {
      const { subscriptions, registration, persist, first } = yield* setup;
      const checkpoint = yield* first();
      yield* persist(1);
      yield* persist(2);
      const frames = yield* subscriptions
        .subscribe({ ...input(checkpoint.cursor), generation: "generation-2" }, definition, {
          ...registration,
          generation: "generation-2",
        })
        .pipe(Stream.take(1), Stream.runCollect);
      expect(frames).toMatchObject([
        {
          type: "resume",
          snapshot: { revision: 2, state: { count: 2 } },
          events: [{ eventId: "advanced:1" }, { eventId: "advanced:2" }],
        },
      ]);
      const replay = frames[0]!;
      if (replay.type === "resync") return yield* Effect.die("Expected resumed state");
      expect((yield* first(replay.cursor)).events).toEqual([]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("delivers state-only changes and coalesces wakeups without duplicating events", () =>
    Effect.gen(function* () {
      const { subscriptions, registration, persist } = yield* setup;
      const pull = yield* Stream.toPull(subscriptions.subscribe(input(), definition, registration));
      const initial = (yield* pull)[0]!;
      yield* persist(1, { noEvent: true });
      yield* persist(2, { noEvent: true });
      const update = (yield* pull)[0]!;
      expect(update).toMatchObject({
        type: "update",
        snapshot: { revision: 2, state: { count: 2 } },
        events: [],
      });
      if (initial.type === "resync" || update.type === "resync")
        return yield* Effect.die("Expected snapshots");
      expect(update.cursor).not.toBe(initial.cursor);
      yield* persist(3);
      expect((yield* pull)[0]).toMatchObject({
        type: "update",
        snapshot: { revision: 3 },
        events: [{ eventId: "advanced:3" }],
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("keeps cursors bounded for valid long scope IDs and resumes the same feed", () =>
    Effect.gen(function* () {
      const { subscriptions, registration } = yield* setup;
      const scope = {
        environmentId: EnvironmentId.make(`environment:${"e".repeat(4_096)}`),
        projectId: ProjectId.make(`project:${"p".repeat(4_096)}`),
        threadId: ThreadId.make(`thread:${"t".repeat(4_096)}`),
      };
      const frames = yield* subscriptions
        .subscribe({ ...input(), scope }, definition, registration)
        .pipe(Stream.take(1), Stream.runCollect);
      const first = frames[0]!;
      if (first.type === "resync") return yield* Effect.die("Expected the long scope snapshot");
      expect(first.snapshot.scope).toEqual(scope);
      expect(first.cursor.length).toBeLessThanOrEqual(2_048);
      const resumed = yield* subscriptions
        .subscribe({ ...input(first.cursor), scope }, definition, registration)
        .pipe(Stream.take(1), Stream.runCollect);
      expect(resumed).toMatchObject([
        { type: "resume", cursor: first.cursor, snapshot: { scope } },
      ]);
      const crossed = yield* subscriptions
        .subscribe(
          {
            ...input(first.cursor),
            scope: { ...scope, threadId: ThreadId.make(`${scope.threadId}:other`) },
          },
          definition,
          registration,
        )
        .pipe(Stream.runCollect);
      expect(crossed).toEqual([
        { type: "resync", requestId: "request:progress", reason: "invalid-cursor" },
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("delivers a committed observation with a valid long command ID", () =>
    Effect.gen(function* () {
      const { subscriptions, registration, persist, first } = yield* setup;
      const checkpoint = yield* first();
      const commandId = `command:${"long".repeat(1_024)}`;
      yield* persist(1, { commandId });
      const frames = yield* subscriptions
        .subscribe(input(checkpoint.cursor), definition, registration)
        .pipe(Stream.take(1), Stream.runCollect);
      expect(frames).toMatchObject([
        { type: "resume", snapshot: { revision: 1 }, events: [{ commandId }] },
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect.each([
    { count: 65, padding: 0 },
    { count: 18, padding: 60_000 },
  ])(
    "requests resync when a consumer exceeds its replay or byte budget (%j)",
    ({ count, padding }) =>
      Effect.gen(function* () {
        const { subscriptions, registration, persist } = yield* setup;
        const pull = yield* Stream.toPull(
          subscriptions.subscribe(input(), definition, registration),
        );
        expect((yield* pull)[0]).toMatchObject({ type: "snapshot" });
        for (let revision = 1; revision <= count; revision++) yield* persist(revision, { padding });
        expect((yield* pull)[0]).toEqual({
          type: "resync",
          requestId: "request:progress",
          reason: "overflow",
        });
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect(
    "rejects malformed and cross-scope cursors and explicitly expires compacted history",
    () =>
      Effect.gen(function* () {
        const { sql, subscriptions, registration, persist, first } = yield* setup;
        yield* persist(1);
        const checkpoint = yield* first();
        yield* persist(2);
        for (const request of [
          input("invalid-json"),
          {
            ...input(checkpoint.cursor),
            scope: { ...identity.scope, threadId: ThreadId.make("other") },
          },
        ]) {
          expect(
            yield* subscriptions
              .subscribe(request, definition, registration)
              .pipe(Stream.runCollect),
          ).toEqual([{ type: "resync", requestId: "request:progress", reason: "invalid-cursor" }]);
        }
        yield* sql`DELETE FROM plugin_domain_events WHERE event_id = 'advanced:1'`;
        expect(
          yield* subscriptions
            .subscribe(input(checkpoint.cursor), definition, registration)
            .pipe(Stream.runCollect),
        ).toEqual([{ type: "resync", requestId: "request:progress", reason: "expired" }]);
        expect(yield* first()).toMatchObject({ snapshot: { revision: 2 }, events: [] });
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("reports an oversized snapshot as retryable and recovers once the domain shrinks", () =>
    Effect.gen(function* () {
      const { sql, subscriptions, registration, persist } = yield* setup;
      // Each relation serializes to roughly 50 bytes; 24,000 of them pass the 1 MiB frame budget.
      yield* persist(1, { noEvent: true, relations: 24_000 });
      const oversized = yield* subscriptions
        .subscribe(input(), definition, registration)
        .pipe(Stream.runCollect, Effect.flip);
      expect(oversized).toMatchObject({ code: "oversized", retryable: true });
      // Commands need no subscription, so the plugin can shrink its domain and resubscribe.
      yield* sql`DELETE FROM plugin_domain_relations WHERE local_id LIKE 'link-%' AND local_id <> 'link-1'`;
      const frames = yield* subscriptions
        .subscribe(input(), definition, registration)
        .pipe(Stream.take(1), Stream.runCollect);
      expect(frames).toMatchObject([
        { type: "snapshot", snapshot: { revision: 1, relations: [{ localId: "link-1" }] } },
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("stops reading replay events once the frame byte budget is spent", () =>
    Effect.gen(function* () {
      const { subscriptions, registration, persist, first } = yield* setup;
      const checkpoint = yield* first();
      // 64 events of ~20 KB each overflow the 1 MiB frame; none may be read past the budget.
      for (let revision = 1; revision <= 64; revision++)
        yield* persist(revision, { padding: 20_000 });
      let observationBytes = 0;
      const frames = yield* subscriptions
        .subscribe(input(checkpoint.cursor), definition, registration)
        .pipe(
          Stream.runCollect,
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [query] = statement.compile();
            if (!query.includes("FROM plugin_domain_events")) return Effect.succeed(statement);
            const observed = statement as unknown as {
              transformRows: ((rows: ReadonlyArray<object>) => ReadonlyArray<object>) | undefined;
            };
            const transformRows = observed.transformRows;
            observed.transformRows = (rows) => {
              for (const row of rows) {
                const observation = (row as { readonly observation_json?: unknown })
                  .observation_json;
                if (typeof observation === "string")
                  observationBytes += Buffer.byteLength(observation);
              }
              return transformRows === undefined ? rows : transformRows(rows);
            };
            return Effect.succeed(statement);
          }),
        );
      expect(frames).toEqual([
        { type: "resync", requestId: "request:progress", reason: "overflow" },
      ]);
      expect(observationBytes).toBeLessThan(PLUGIN_SUBSCRIPTION_MAX_BYTES);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("rejects a stale activation before exposing another committed update", () =>
    Effect.gen(function* () {
      const { subscriptions, registration, persist } = yield* setup;
      let current = true;
      const pull = yield* Stream.toPull(
        subscriptions.subscribe(input(), definition, {
          ...registration,
          isCurrent: () => current,
        }),
      );
      expect((yield* pull)[0]).toMatchObject({ type: "snapshot" });
      current = false;
      yield* persist(1);
      const stopped = yield* Effect.result(pull);
      expect(Result.isFailure(stopped)).toBe(true);
      if (Result.isFailure(stopped)) expect(stopped.failure).toMatchObject({ code: "unavailable" });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});
