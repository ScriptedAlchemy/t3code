import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PLUGIN_SUBSCRIPTION_MAX_EVENTS } from "@t3tools/contracts/plugins";
import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import migrateDomain from "../persistence/FederationMigrations/135_FeatureDomainTransactions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainStore from "./DomainStore.ts";

const identity = {
  pluginId: "example/atomic-domain",
  domainId: "counter",
  scope: {
    environmentId: EnvironmentId.make("environment:atomic-domain"),
    projectId: ProjectId.make("project:atomic-domain"),
    threadId: ThreadId.make("thread:atomic-domain"),
  },
};
const domain: FeatureDomainImplementation = {
  declaration: {
    localId: identity.domainId,
    stateVersion: 1,
    commands: [{ localId: "change", version: "1" }],
    events: [{ localId: "changed", version: 1 }],
    tasks: [],
  },
  state: Schema.Struct({ count: Schema.Int }),
  initialState: { count: 0 },
  commands: [],
  events: [],
  tasks: [],
};

const write = (revision: number): DomainStore.DomainWrite => ({
  ...identity,
  commandId: `change:${revision}`,
  commandName: "change",
  commandVersion: "1",
  fingerprint: `change:${revision}`,
  stateVersion: 1,
  expectedRevision: revision - 1,
  coreRevisions: [],
  logicalTime: "2026-11-30T00:00:00.000Z",
  eventIds: [`changed:${revision}`],
  plan: {
    state: { count: revision },
    events: [{ localId: "changed", version: 1, payload: { count: revision } }],
    intents: [
      {
        type: "relation.put",
        localId: "related",
        targetThreadId: ThreadId.make(`thread:related:${revision}`),
      },
    ],
    jobs: [],
    result: { count: revision },
  },
});

const storageLayer = (filename: string) => {
  const database = NodeSqliteClient.layer({ filename, readerWorker: true });
  return DomainStore.layer.pipe(
    Layer.provideMerge(Layer.effectDiscard(migrateDomain).pipe(Layer.provideMerge(database))),
  );
};

describe("DomainStore atomic reads", () => {
  it.effect("checks durable and legacy receipt identities inside the transaction", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* store.install(identity.pluginId, domain.declaration);
      const pending = write(1);
      const saved = yield* sql.withTransaction(store.persist(pending, 0));
      expect(yield* sql.withTransaction(store.check(pending))).toEqual(saved);
      const digestAsInput = { ...pending, fingerprint: saved.fingerprint };
      expect(
        (yield* sql.withTransaction(store.check(digestAsInput)).pipe(Effect.flip)).reason,
      ).toBe("command-conflict");

      yield* sql`
        UPDATE plugin_domain_commands
        SET receipt_json = json_set(receipt_json, '$.fingerprint', ${pending.fingerprint})
        WHERE plugin_id = ${pending.pluginId} AND domain_id = ${pending.domainId}
          AND command_id = ${pending.commandId}
      `;
      expect(yield* sql.withTransaction(store.check(pending))).toEqual({
        ...saved,
        fingerprint: pending.fingerprint,
      });
      expect(
        (yield* sql.withTransaction(store.check(digestAsInput)).pipe(Effect.flip)).reason,
      ).toBe("command-conflict");
    }).pipe(Effect.provide(storageLayer(":memory:")), Effect.scoped),
  );

  it.effect("keeps aggregate state and relations from the same committed revision", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "feature-domain-snapshot-" });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* DomainStore.DomainStore;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* store.install(identity.pluginId, domain.declaration);
        yield* sql.withTransaction(store.persist(write(1), 0));
        const betweenReads = yield* Deferred.make<void>();
        const continueRead = yield* Deferred.make<void>();
        let readCount = 0;
        const pauseBetweenReads: Statement.Transformer = (statement) =>
          /^\s*(SELECT|WITH)\b/i.test(statement.compile()[0]) && ++readCount === 2
            ? Deferred.succeed(betweenReads, undefined).pipe(
                Effect.andThen(Deferred.await(continueRead)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        const reading = yield* store
          .inspect(identity)
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, pauseBetweenReads),
            Effect.forkScoped,
          );
        yield* Effect.raceFirst(
          Deferred.await(betweenReads),
          Fiber.join(reading).pipe(Effect.asVoid),
        );
        yield* sql.withTransaction(store.persist(write(2), 0));
        yield* Deferred.succeed(continueRead, undefined);
        expect(yield* Fiber.join(reading)).toMatchObject({
          revision: 1,
          state: { count: 1 },
          relations: [{ localId: "related", targetThreadId: "thread:related:1" }],
        });
        expect(yield* store.inspect(identity)).toMatchObject({
          revision: 2,
          state: { count: 2 },
          relations: [{ localId: "related", targetThreadId: "thread:related:2" }],
        });
      }).pipe(Effect.provide(storageLayer(path.join(root, "state.sqlite"))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

// The remaining suites run against the full host schema so scope fences, thread
// ownership and outbox cancellation read the same tables the server writes.
const hostLayer = DomainStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const checksum = (seed: string) => seed.repeat(64).slice(0, 64);
const sqlNow = "2026-12-01T00:00:00.000Z";

const seedScope = Effect.fn("seedScope")(function* (
  scope: DomainStore.DomainIdentity["scope"],
  options?: { readonly branch?: string },
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${scope.projectId}, 'Project', ${`/work/${scope.projectId}`}, '[]', ${sqlNow}, ${sqlNow})
    ON CONFLICT (project_id) DO NOTHING
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, payload_json)
    VALUES (${scope.threadId}, ${scope.projectId}, 'Thread', 'codex', 'full-access', 'default',
      ${sqlNow}, ${sqlNow}, ${JSON.stringify({ branch: options?.branch ?? "main", worktreePath: null })})
  `;
});

const versionedDomain = (
  stateVersion: number,
  migrations: FeatureDomainImplementation["migrations"] = [],
  state: Schema.Codec<unknown, unknown> = Schema.Struct({ count: Schema.Int }),
): FeatureDomainImplementation => ({
  declaration: {
    localId: identity.domainId,
    stateVersion,
    commands: [],
    events: [],
    tasks: [],
    ...(stateVersion > 1
      ? {
          migrations: migrations.map(({ id, checksum, fromVersion, toVersion }) => ({
            id,
            checksum,
            fromVersion,
            toVersion,
          })),
        }
      : {}),
  },
  state,
  initialState: stateVersion === 1 ? { count: 0 } : { total: 0, label: "" },
  commands: [],
  events: [],
  tasks: [],
  ...(stateVersion > 1 ? { migrations } : {}),
});

const toTotal = (
  migrate: (state: { readonly count: number }) => Result.Result<unknown, unknown> = (state) =>
    Result.succeed({ total: state.count, label: `migrated:${state.count}` }),
) => ({
  id: "count-to-total",
  checksum: checksum("a"),
  fromVersion: 1,
  toVersion: 2,
  migrate: (state: unknown) => migrate(state as { readonly count: number }),
});
const TotalState = Schema.Struct({ total: Schema.Int, label: Schema.String });

const plainWrite = (
  revision: number,
  overrides: Partial<DomainStore.DomainWrite> = {},
): DomainStore.DomainWrite => ({
  ...write(revision),
  plan: { ...write(revision).plan, intents: [] },
  ...overrides,
});

describe("DomainStore mutable migrations", () => {
  it.effect("migrates a stored aggregate once and records verifiable history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* seedScope(identity.scope);
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      yield* sql.withTransaction(store.persist(plainWrite(1), 0));
      yield* sql.withTransaction(store.persist(plainWrite(2), 0));

      let calls = 0;
      const v2 = versionedDomain(
        2,
        [
          toTotal((state) => {
            calls++;
            return Result.succeed({ total: state.count * 10, label: "migrated" });
          }),
        ],
        TotalState,
      );
      const changed = yield* store.watchTaskSources(identity);
      yield* store.prepare(identity, v2);
      expect(Deferred.isDoneUnsafe(changed)).toBe(true);
      expect(yield* store.inspect(identity)).toMatchObject({
        stateVersion: 2,
        revision: 3,
        state: { total: 20, label: "migrated" },
      });
      expect(
        yield* sql`SELECT migration_id, checksum, from_version, to_version, source_revision, target_revision
          FROM plugin_domain_migrations WHERE thread_id = ${identity.scope.threadId}`,
      ).toEqual([
        {
          migration_id: "count-to-total",
          checksum: checksum("a"),
          from_version: 1,
          to_version: 2,
          source_revision: 2,
          target_revision: 3,
        },
      ]);
      expect(
        yield* sql`SELECT state_version, migration_base_version, revision FROM plugin_domain_aggregates
          WHERE thread_id = ${identity.scope.threadId}`,
      ).toEqual([{ state_version: 2, migration_base_version: 1, revision: 3 }]);

      // A second prepare at the current version neither reruns the callback nor writes.
      yield* store.prepare(identity, v2);
      expect(calls).toBe(1);
      expect((yield* store.snapshot(identity, v2)).revision).toBe(3);
      // The stored history no longer matches a reader that still expects version one.
      expect((yield* store.snapshot(identity, versionedDomain(1)).pipe(Effect.flip)).reason).toBe(
        "incompatible",
      );
    }).pipe(Effect.provide(hostLayer), Effect.scoped),
  );

  it.effect("leaves a missing aggregate alone and refuses orphaned history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* seedScope(identity.scope);
      const v2 = versionedDomain(2, [toTotal()], TotalState);
      yield* store.prepare(identity, v2);
      expect(yield* store.inspect(identity)).toBeNull();

      yield* sql`INSERT INTO plugin_domain_migrations
        (plugin_id, domain_id, thread_id, migration_id, checksum, from_version, to_version,
         source_revision, target_revision)
        VALUES (${identity.pluginId}, ${identity.domainId}, ${identity.scope.threadId},
          'count-to-total', ${checksum("a")}, 1, 2, 1, 2)`;
      expect((yield* store.prepare(identity, v2).pipe(Effect.flip)).reason).toBe("incompatible");
    }).pipe(Effect.provide(hostLayer)),
  );

  it.effect("refuses tampered, divergent, downgraded and invalid migration results", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* seedScope(identity.scope);
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      yield* sql.withTransaction(store.persist(plainWrite(1), 0));
      const unchanged = { stateVersion: 1, revision: 1, state: { count: 1 } };

      // Refused, throwing, mutating and schema-invalid conversions never write.
      for (const migrate of [
        () => Result.fail("no"),
        () => {
          throw new Error("boom");
        },
        (state: { count: number }) => {
          state.count = 99;
          return Result.succeed({ total: 1, label: "mutated" });
        },
        () => Result.succeed({ total: "one", label: 1 }),
      ]) {
        const refused = yield* store
          .prepare(identity, versionedDomain(2, [toTotal(migrate)], TotalState))
          .pipe(Effect.flip);
        expect(refused.reason).toBe("incompatible");
        expect(yield* store.inspect(identity)).toMatchObject(unchanged);
      }
      expect(yield* sql`SELECT 1 FROM plugin_domain_migrations`).toEqual([]);

      const v2 = versionedDomain(2, [toTotal()], TotalState);
      yield* store.prepare(identity, v2);
      // A reader that only knows version one cannot downgrade migrated state.
      const v1WithHistory = versionedDomain(1);
      expect(
        (yield* store
          .prepare(identity, {
            ...v1WithHistory,
            declaration: { ...v1WithHistory.declaration, migrations: [] },
            migrations: [],
          })
          .pipe(Effect.flip)).reason,
      ).toBe("incompatible");

      // A release whose migration checksum diverges from recorded history is refused.
      const divergent = versionedDomain(2, [{ ...toTotal(), checksum: checksum("b") }], TotalState);
      expect((yield* store.prepare(identity, divergent).pipe(Effect.flip)).reason).toBe(
        "incompatible",
      );
      // So is history that was edited after it was recorded.
      yield* sql`UPDATE plugin_domain_migrations SET checksum = ${checksum("c")}`;
      expect((yield* store.prepare(identity, v2).pipe(Effect.flip)).reason).toBe("incompatible");
    }).pipe(Effect.provide(hostLayer)),
  );

  it.effect("drops a migration when its generation goes stale or its thread is deleted", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* seedScope(identity.scope);
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      yield* sql.withTransaction(store.persist(plainWrite(1), 0));
      const v2 = versionedDomain(2, [toTotal()], TotalState);

      let checks = 0;
      // Current through the read and conversion, stale inside the write transaction.
      const staleAtCommit = () => ++checks < 2;
      expect((yield* store.prepare(identity, v2, staleAtCommit).pipe(Effect.flip)).reason).toBe(
        "stale",
      );
      expect((yield* store.prepare(identity, v2, () => false).pipe(Effect.flip)).reason).toBe(
        "stale",
      );
      expect(yield* store.inspect(identity)).toMatchObject({ stateVersion: 1, revision: 1 });

      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${sqlNow}
        WHERE thread_id = ${identity.scope.threadId}`;
      expect((yield* store.prepare(identity, v2).pipe(Effect.flip)).reason).toBe("invalid-scope");
      expect(yield* store.inspect(identity)).toMatchObject({ stateVersion: 1, revision: 1 });
      expect(yield* sql`SELECT 1 FROM plugin_domain_migrations`).toEqual([]);
    }).pipe(Effect.provide(hostLayer)),
  );
});

describe("DomainStore command admission", () => {
  it.effect("fences commands to the project and thread state they were planned against", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* seedScope(identity.scope, { branch: "feature" });
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      const fence = yield* store.readCommandScopeFence(identity.scope);
      expect(fence).toMatchObject({
        projectRoot: `/work/${identity.scope.projectId}`,
        projectArchivedAt: null,
        threadArchivedAt: null,
        threadRevision: 0,
        branch: "feature",
        worktreePath: null,
      });
      const fenced = plainWrite(1, { commandScopeFence: fence });
      expect(yield* sql.withTransaction(store.check(fenced))).toBeNull();

      // A thread lifecycle change bumps the core revision and invalidates the fence.
      yield* store.bumpCoreRevisions([identity.scope.threadId]);
      expect((yield* sql.withTransaction(store.check(fenced)).pipe(Effect.flip)).reason).toBe(
        "unavailable",
      );
      const refreshed = plainWrite(1, {
        commandScopeFence: yield* store.readCommandScopeFence(identity.scope),
      });
      expect(yield* sql.withTransaction(store.check(refreshed))).toBeNull();

      // Archiving is unavailable to active commands and changes the include-archived fence.
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${sqlNow}
        WHERE thread_id = ${identity.scope.threadId}`;
      expect((yield* store.readCommandScopeFence(identity.scope).pipe(Effect.flip)).reason).toBe(
        "unavailable",
      );
      expect(
        (yield* store.readCommandScopeFence(identity.scope, "include-archived")).threadArchivedAt,
      ).toBe(sqlNow);
      expect((yield* sql.withTransaction(store.check(refreshed)).pipe(Effect.flip)).reason).toBe(
        "unavailable",
      );

      // A deleted project is unavailable even to maintenance reads.
      yield* sql`UPDATE projection_projects SET deleted_at = ${sqlNow}
        WHERE project_id = ${identity.scope.projectId}`;
      expect(
        (yield* store.readCommandScopeFence(identity.scope, "include-archived").pipe(Effect.flip))
          .reason,
      ).toBe("unavailable");
    }).pipe(Effect.provide(hostLayer)),
  );

  it.effect("rejects stale sources before any other admission check", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* seedScope(identity.scope);
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      yield* sql.withTransaction(store.persist(plainWrite(1), 0));
      const source = { domainId: identity.domainId, stateVersion: 1, revision: 1 };
      yield* store.assertTaskSources(identity, [source]);

      yield* sql.withTransaction(store.persist(plainWrite(2), 0));
      expect((yield* store.assertTaskSources(identity, [source]).pipe(Effect.flip)).reason).toBe(
        "stale",
      );
      // The stale source wins over a coincident scope change.
      yield* store.bumpCoreRevisions([identity.scope.threadId]);
      const obsolete = plainWrite(3, {
        sources: [source],
        commandScopeFence: {
          ...(yield* store.readCommandScopeFence(identity.scope)),
          threadRevision: 0,
        },
      });
      expect((yield* sql.withTransaction(store.check(obsolete)).pipe(Effect.flip)).reason).toBe(
        "stale",
      );
      expect(
        (yield* store
          .assertTaskSources(identity, [{ domainId: "missing", stateVersion: 1, revision: 1 }])
          .pipe(Effect.flip)).reason,
      ).toBe("stale");
    }).pipe(Effect.provide(hostLayer)),
  );

  it.effect("rejects revision, state version, project storage and core revision drift", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* seedScope(identity.scope);
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      yield* sql.withTransaction(store.persist(plainWrite(1), 0));
      const reason = (pending: DomainStore.DomainWrite) =>
        sql.withTransaction(store.check(pending)).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );

      // The committed command replays its receipt; a new command at that revision conflicts.
      expect(yield* sql.withTransaction(store.check(plainWrite(1)))).toMatchObject({
        commandId: "change:1",
        revision: 1,
      });
      expect(yield* reason(plainWrite(1, { commandId: "change:late" }))).toBe("conflict");
      expect(yield* reason(plainWrite(2, { stateVersion: 2 }))).toBe("incompatible");
      expect(yield* sql.withTransaction(store.check(plainWrite(2)))).toBeNull();

      yield* sql`INSERT INTO plugin_project_collections
        (plugin_id, collection_id, project_id, revision, schema_version, minimum_reader_version, migrations_json)
        VALUES (${identity.pluginId}, 'facts', ${identity.scope.projectId}, 4, 1, 1, '[]')`;
      const storage = (revision: number) =>
        plainWrite(2, { projectStorageRevisions: [{ collectionId: "facts", revision }] });
      expect(yield* sql.withTransaction(store.check(storage(4)))).toBeNull();
      expect(yield* reason(storage(3))).toBe("conflict");
      // A collection this project never created reads as revision zero.
      expect(
        yield* sql.withTransaction(
          store.check(
            plainWrite(2, { projectStorageRevisions: [{ collectionId: "absent", revision: 0 }] }),
          ),
        ),
      ).toBeNull();

      const related = ThreadId.make("thread:atomic-domain:related");
      const core = plainWrite(2, { coreRevisions: [{ threadId: related, revision: 0 }] });
      expect(yield* sql.withTransaction(store.check(core))).toBeNull();
      yield* store.bumpCoreRevisions([related]);
      expect(yield* reason(core)).toBe("conflict");
    }).pipe(Effect.provide(hostLayer)),
  );
});

describe("DomainStore thread lifecycle", () => {
  const otherThread = ThreadId.make("thread:atomic-domain:other");
  const insertTask = (
    effectId: string,
    threadId: ThreadId,
    status: string,
    task: Record<string, unknown> = {},
    domainId = identity.domainId,
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_effect_outbox
        (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at)
        VALUES (${effectId}, ${`command:${effectId}`}, ${threadId}, 'plugin.task',
          ${JSON.stringify({ pluginId: identity.pluginId, domainId, task })}, ${status},
          ${sqlNow}, ${sqlNow}, ${sqlNow})`;
    });
  const statuses = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ effect_id: string; status: string }>`
      SELECT effect_id, status FROM orchestration_v2_effect_outbox ORDER BY effect_id`;
    return Object.fromEntries(rows.map((row) => [row.effect_id, row.status]));
  });

  it.effect("cancels a thread's relations, inbound relations on delete and pending tasks", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      const otherScope = { ...identity.scope, threadId: otherThread };
      // This thread relates outward; the other thread relates back to it.
      yield* sql.withTransaction(store.persist(write(1), 0));
      yield* sql.withTransaction(
        store.persist(
          {
            ...write(1),
            scope: otherScope,
            commandId: "other:1",
            eventIds: ["other:1"],
            plan: {
              ...write(1).plan,
              intents: [
                { type: "relation.put", localId: "back", targetThreadId: identity.scope.threadId },
              ],
            },
          },
          0,
        ),
      );
      yield* insertTask("a-pending", identity.scope.threadId, "pending");
      yield* insertTask("b-running", identity.scope.threadId, "running");
      yield* insertTask("c-done", identity.scope.threadId, "succeeded");
      yield* insertTask("d-other", otherThread, "pending");

      const changed = yield* store.watchTaskSources(identity);
      // Archive: only this thread's own relations end.
      const archived = yield* sql.withTransaction(store.cancelThreadWork(identity.scope.threadId));
      expect(Deferred.isDoneUnsafe(changed)).toBe(false);
      expect([...archived].sort()).toEqual(["a-pending", "b-running"]);
      expect(yield* statuses).toEqual({
        "a-pending": "cancelled",
        "b-running": "cancelled",
        "c-done": "succeeded",
        "d-other": "pending",
      });
      expect((yield* store.inspect(identity))?.relations).toEqual([]);
      expect((yield* store.inspect({ ...identity, scope: otherScope }))?.relations).toEqual([
        { localId: "back", targetThreadId: identity.scope.threadId },
      ]);
      expect(yield* store.coreRevisions([identity.scope.threadId, otherThread])).toEqual([
        { threadId: identity.scope.threadId, revision: 1 },
        { threadId: otherThread, revision: 0 },
      ]);

      // Delete: inbound relations end too and their owners see a new core revision.
      yield* sql.withTransaction(
        store.cancelThreadWork(identity.scope.threadId, { deleted: true }),
      );
      expect((yield* store.inspect({ ...identity, scope: otherScope }))?.relations).toEqual([]);
      expect(yield* store.coreRevisions([identity.scope.threadId, otherThread])).toEqual([
        { threadId: identity.scope.threadId, revision: 2 },
        { threadId: otherThread, revision: 1 },
      ]);
      expect((yield* statuses)["d-other"]).toBe("pending");
      const replace = {
        ...write(2),
        scope: otherScope,
        coreRevisions: [{ threadId: otherThread, revision: 1 }],
      };
      yield* sql.withTransaction(store.persist(replace, 1));
      expect((yield* store.inspect(replace))?.relations).toEqual([
        { localId: "related", targetThreadId: "thread:related:2" },
      ]);
    }).pipe(Effect.provide(hostLayer), Effect.scoped),
  );

  it.effect("cancels only owned work that matches the command's key and root", () =>
    Effect.gen(function* () {
      const store = yield* DomainStore.DomainStore;
      const sql = yield* SqlClient.SqlClient;
      const thread = identity.scope.threadId;
      yield* insertTask("a-key", thread, "pending", { key: "sync", cancellationRoot: "r1" });
      yield* insertTask("b-key-self", thread, "running", { key: "sync", cancellationRoot: "r1" });
      yield* insertTask("c-root", thread, "pending", { key: "other", cancellationRoot: "r2" });
      yield* insertTask("d-domain", thread, "pending", { key: "sync" }, "elsewhere");
      yield* insertTask("e-thread", otherThread, "pending", { key: "sync" });
      const cancel = (intents: DomainStore.DomainWrite["plan"]["intents"], completing?: string) =>
        sql.withTransaction(
          store.cancelOwnedWork(
            plainWrite(1, { plan: { ...plainWrite(1).plan, intents } }),
            completing,
          ),
        );

      expect(yield* cancel([{ type: "work.cancel", key: "sync" }], "b-key-self")).toEqual([
        "a-key",
      ]);
      expect(yield* cancel([{ type: "work.cancel", root: "r2" }])).toEqual(["c-root"]);
      expect(yield* statuses).toEqual({
        "a-key": "cancelled",
        "b-key-self": "running",
        "c-root": "cancelled",
        "d-domain": "pending",
        "e-thread": "pending",
      });
    }).pipe(Effect.provide(hostLayer)),
  );
});

describe("DomainStore feed cutoff", () => {
  it.effect("replays after a retained cursor and resynchronizes otherwise", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      const v1 = versionedDomain(1);
      yield* store.install(identity.pluginId, v1.declaration);
      const empty = yield* store.readFeed(identity, v1);
      expect(empty).toEqual({
        snapshot: expect.objectContaining({ revision: 0, state: { count: 0 } }),
        position: 0,
        coreRevision: 0,
        events: [],
      });
      for (let revision = 1; revision <= 3; revision++)
        yield* sql.withTransaction(store.persist(plainWrite(revision), revision));
      const head = yield* store.readFeed(identity, v1);
      expect(head.snapshot.revision).toBe(3);

      const caughtUp = yield* store.readFeed(identity, v1, {
        position: 0,
        revision: 0,
        coreRevision: 0,
      });
      expect(caughtUp.resync).toBeUndefined();
      expect(caughtUp.events.map((event) => event.eventId)).toEqual([
        "changed:1",
        "changed:2",
        "changed:3",
      ]);
      const [first] = caughtUp.events;
      const fromFirst = yield* store.readFeed(identity, v1, {
        position: first!.cursor,
        revision: 1,
        coreRevision: 0,
      });
      expect(fromFirst.events.map((event) => event.revision)).toEqual([2, 3]);

      for (const after of [
        { position: head.position + 1, revision: 3, coreRevision: 0 },
        { position: head.position, revision: 4, coreRevision: 0 },
        { position: head.position, revision: 3, coreRevision: 1 },
      ])
        expect((yield* store.readFeed(identity, v1, after)).resync).toBe("invalid-cursor");

      // Retention removed the anchor: the client must take the snapshot again.
      yield* sql`DELETE FROM plugin_domain_events WHERE cursor = ${first!.cursor}`;
      const expired = yield* store.readFeed(identity, v1, {
        position: first!.cursor,
        revision: 1,
        coreRevision: 0,
      });
      expect(expired).toMatchObject({ resync: "expired", events: [] });
      expect(expired.snapshot.revision).toBe(3);
    }).pipe(Effect.provide(hostLayer)),
  );

  it.effect("refuses an oversized catch-up instead of truncating it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      const v1 = versionedDomain(1);
      yield* store.install(identity.pluginId, v1.declaration);
      const events = PLUGIN_SUBSCRIPTION_MAX_EVENTS + 1;
      yield* sql.withTransaction(
        store.persist(
          plainWrite(1, {
            eventIds: Array.from({ length: events }, (_, index) => `bulk:${index}`),
            plan: {
              ...plainWrite(1).plan,
              events: Array.from({ length: events }, (_, index) => ({
                localId: "changed",
                version: 1,
                payload: { index },
              })),
            },
          }),
          0,
        ),
      );
      const overflow = yield* store.readFeed(identity, v1, {
        position: 0,
        revision: 0,
        coreRevision: 0,
      });
      expect(overflow).toMatchObject({ resync: "overflow", events: [] });
    }).pipe(Effect.provide(hostLayer)),
  );

  it.effect("never returns events journaled under a different scope", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      const v1 = versionedDomain(1);
      yield* store.install(identity.pluginId, v1.declaration);
      yield* sql.withTransaction(store.persist(plainWrite(1), 0));
      yield* sql`UPDATE plugin_domain_events
        SET observation_json = json_set(observation_json, '$.scope.projectId', 'project:intruder')`;
      expect((yield* store.readCommitted(identity).pipe(Effect.flip)).reason).toBe("invalid-scope");
      expect(
        (yield* store
          .readFeed(identity, v1, { position: 0, revision: 0, coreRevision: 0 })
          .pipe(Effect.flip)).reason,
      ).toBe("invalid-scope");
      yield* sql`UPDATE plugin_domain_aggregates
        SET snapshot_json = json_set(snapshot_json, '$.scope.environmentId', 'environment:intruder')`;
      expect((yield* store.inspect(identity).pipe(Effect.flip)).reason).toBe("invalid-scope");
    }).pipe(Effect.provide(hostLayer)),
  );
});

describe("DomainStore derived-state resets", () => {
  const derivedId = "summary";
  const derived = (threadId: ThreadId, projectRevision: number, stateVersion = 1) =>
    plainWrite(1, {
      domainId: derivedId,
      scope: { ...identity.scope, threadId },
      commandId: `summary:${threadId}`,
      eventIds: [`summary:${threadId}`],
      stateVersion,
      plan: {
        ...plainWrite(1).plan,
        events: [],
        state: { source: { revision: projectRevision }, text: `summary of ${projectRevision}` },
      },
    });
  const reset = (revision: number): DomainStore.DerivedStateReset => ({
    domainId: derivedId,
    revisionPath: ["source", "revision"],
    revision,
    stateVersion: 1,
    initialState: { source: { revision: 0 }, text: "" },
  });

  it.effect("resets only derived aggregates built from the erased project revision", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      const stale = ThreadId.make("thread:atomic-domain:stale");
      const fresh = ThreadId.make("thread:atomic-domain:fresh");
      const foreign = ThreadId.make("thread:atomic-domain:foreign");
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      yield* store.install(identity.pluginId, {
        ...versionedDomain(1).declaration,
        localId: derivedId,
      });
      yield* sql.withTransaction(store.persist(derived(stale, 7), 0));
      yield* sql.withTransaction(store.persist(derived(fresh, 8), 0));
      yield* sql.withTransaction(
        store.persist(
          {
            ...derived(foreign, 7),
            scope: {
              ...identity.scope,
              projectId: ProjectId.make("project:other"),
              threadId: foreign,
            },
          },
          0,
        ),
      );

      const watch = (threadId: ThreadId) =>
        store.watchTaskSources({
          ...identity,
          scope: { ...identity.scope, threadId },
          sources: [{ domainId: derivedId, stateVersion: 1, revision: 1 }],
        });
      const changed = yield* watch(stale);
      const unchanged = yield* watch(fresh);
      const released = yield* Effect.scoped(watch(stale));
      const persist = store.persist(plainWrite(1, { resets: [reset(7)] }), 0);
      yield* sql
        .withTransaction(persist.pipe(Effect.andThen(Effect.fail("rollback"))))
        .pipe(Effect.flip);
      expect(Deferred.isDoneUnsafe(changed)).toBe(false);
      yield* sql.withTransaction(persist);
      expect(Deferred.isDoneUnsafe(changed)).toBe(true);
      expect(Deferred.isDoneUnsafe(unchanged)).toBe(false);
      expect(Deferred.isDoneUnsafe(released)).toBe(false);
      const read = (threadId: ThreadId, projectId = identity.scope.projectId) =>
        store.inspect({
          ...identity,
          domainId: derivedId,
          scope: { ...identity.scope, projectId, threadId },
        });
      expect(yield* read(stale)).toMatchObject({
        revision: 2,
        state: { source: { revision: 0 }, text: "" },
      });
      expect(yield* read(fresh)).toMatchObject({ revision: 1, state: { text: "summary of 8" } });
      expect(yield* read(foreign, ProjectId.make("project:other"))).toMatchObject({
        revision: 1,
        state: { text: "summary of 7" },
      });
    }).pipe(Effect.provide(hostLayer), Effect.scoped),
  );

  it.effect("refuses a reset over aggregates it cannot interpret and rolls back the command", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* DomainStore.DomainStore;
      const older = ThreadId.make("thread:atomic-domain:older");
      yield* store.install(identity.pluginId, versionedDomain(1).declaration);
      yield* store.install(identity.pluginId, {
        ...versionedDomain(1).declaration,
        localId: derivedId,
      });
      yield* sql.withTransaction(store.persist(derived(older, 7, 2), 0));
      const refused = yield* sql
        .withTransaction(store.persist(plainWrite(1, { resets: [reset(7)] }), 0))
        .pipe(Effect.flip);
      expect(refused.reason).toBe("incompatible");
      expect(yield* store.inspect(identity)).toBeNull();
      expect(yield* store.receipt(identity.pluginId, identity.domainId, "change:1")).toBeNull();
    }).pipe(Effect.provide(hostLayer)),
  );
});
