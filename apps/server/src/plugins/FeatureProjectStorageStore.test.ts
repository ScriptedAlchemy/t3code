import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type FeatureProjectCollectionImplementation,
  type FeatureProjectStorageCommit,
} from "@t3tools/plugin-api/feature-project-storage";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStorage from "./FeatureProjectStorageStore.ts";

const environmentId = EnvironmentId.make("project-storage-environment");
const projectId = ProjectId.make("project-storage-a");
const otherProjectId = ProjectId.make("project-storage-b");
const threadId = ThreadId.make("project-storage-thread");
const pluginId = "test/project-storage";
const decodeMemory = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }));
const collection: FeatureProjectCollectionImplementation = {
  declaration: { localId: "memory", schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
  schema: Schema.Struct({ text: Schema.String }),
  migrations: [],
};
const invocation = (
  project = projectId,
  plugin = pluginId,
): FeatureServiceInvocation["Service"] => ({
  scope: { type: "project", environmentId, projectId: project },
  principal: { taskId: "task-1", commandId: "command-1" },
  pluginId: plugin,
  consumerPluginId: plugin,
});
const task = (project = projectId): ProjectStorage.ProjectStorageTask["Service"] => ({
  taskId: "task-1",
  commandId: "command-1",
  projectId: project,
  isCurrent: Effect.succeed(true),
  claimCommit: () => () => {},
});
const testLayer = (filename?: string) =>
  ProjectStorage.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        ProjectStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ),
    ),
    Layer.provideMerge(
      filename
        ? SqlitePersistence.layerFromPath(filename).pipe(Layer.provide(NodeServices.layer))
        : SqlitePersistence.layerMemory,
    ),
  );
const seed = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  for (const id of [projectId, otherProjectId]) {
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make(`created:${id}`),
      aggregateKind: "project",
      aggregateId: id,
      occurredAt: "2026-12-10T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: id,
        title: id,
        workspaceRoot: `/workspace/${id}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    });
  }
});
const put = (
  mutationId: string,
  expectedRevision: number,
  key: string,
  text: string,
): FeatureProjectStorageCommit => ({
  mutationId,
  expectedRevision,
  changes: [{ type: "put" as const, key, value: { text } }],
});

const failureReason = <A>(result: Result.Result<A, { readonly reason: unknown }>) =>
  Result.isFailure(result) ? result.failure.reason : undefined;

describe("FeatureProjectStorageStore", () => {
  it.effect("scans past unreadable rows without exposing their values", () =>
    Effect.gen(function* () {
      yield* seed;
      const store = yield* ProjectStorage.FeatureProjectStorageStore;
      const sql = yield* SqlClient.SqlClient;
      const { reader, writer } = store.bind({
        pluginId,
        environmentId,
        collections: [collection],
        isCurrent: () => true,
      });
      yield* writer.commit("memory", {
        mutationId: "seed",
        expectedRevision: 0,
        changes: [
          { type: "put", key: "a", value: { text: "a" } },
          { type: "put", key: "b", value: { text: "b" } },
          { type: "put", key: "c", value: { text: "c" } },
          { type: "put", key: "d", value: { text: "d" } },
          { type: "put", key: "e", value: { text: "e" } },
        ],
      });
      yield* sql`UPDATE plugin_project_records SET value_json = '{"text":"truncated'
        WHERE record_key = 'b'`;
      yield* sql`UPDATE plugin_project_records SET value_json = '{"text":42}'
        WHERE record_key = 'd'`;

      const first = yield* reader.scan("memory", { limit: 1 });
      expect(first.entries).toEqual([
        { type: "record", key: "a", schemaVersion: 1, value: { text: "a" } },
      ]);
      expect(first.complete).toBe(false);
      expect(first.nextCursor?.afterKey).toBe("a");

      const second = yield* reader.scan("memory", { limit: 1, cursor: first.nextCursor! });
      expect(second.entries).toEqual([{ type: "unreadable", key: "b" }]);
      expect(second.complete).toBe(false);
      expect(second.nextCursor?.afterKey).toBe("b");

      const last = yield* reader.scan("memory", { cursor: second.nextCursor! });
      expect(last).toEqual({
        revision: 1,
        entries: [
          { type: "record", key: "c", schemaVersion: 1, value: { text: "c" } },
          { type: "unreadable", key: "d" },
          { type: "record", key: "e", schemaVersion: 1, value: { text: "e" } },
        ],
        complete: true,
      });

      expect((yield* reader.list("memory", { limit: 1 }).pipe(Effect.flip)).reason).toBe("storage");
      expect((yield* reader.read("memory", "b").pipe(Effect.flip)).reason).toBe("storage");
      expect((yield* reader.list("memory", { prefix: "d" }).pipe(Effect.flip)).reason).toBe(
        "invalid-record",
      );
      expect((yield* reader.read("memory", "d").pipe(Effect.flip)).reason).toBe("invalid-record");
      const invalidPut = yield* writer
        .commit("memory", {
          mutationId: "invalid",
          expectedRevision: 1,
          changes: [{ type: "put", key: "f", value: { text: 42 } }],
        })
        .pipe(Effect.flip);
      expect(invalidPut.reason).toBe("invalid-record");
      expect(yield* reader.read("memory", "f")).toEqual({ revision: 1, record: null });

      const denied = yield* reader
        .scan("memory", { cursor: first.nextCursor! })
        .pipe(
          Effect.provideService(FeatureServiceInvocation, invocation(projectId, "other/plugin")),
          Effect.flip,
        );
      expect(denied.reason).toBe("unavailable");

      yield* writer.commit("memory", put("update", 1, "a", "changed"));
      const stale = yield* reader.scan("memory", { cursor: second.nextCursor! }).pipe(Effect.flip);
      expect(stale.reason).toBe("conflict");
    }).pipe(
      Effect.provideService(FeatureServiceInvocation, invocation()),
      Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
      Effect.provide(testLayer()),
    ),
  );

  it.effect("isolates a failed record migration but enforces the collection journal", () =>
    Effect.gen(function* () {
      yield* seed;
      const store = yield* ProjectStorage.FeatureProjectStorageStore;
      const bind = (implementation: FeatureProjectCollectionImplementation) =>
        store.bind({
          pluginId,
          environmentId,
          collections: [implementation],
          isCurrent: () => true,
        });
      const first = bind(collection);
      yield* first.writer.commit("memory", put("first", 0, "a", "rejected"));
      yield* first.writer.commit("memory", put("second", 1, "b", "retained"));
      const migration = { id: "add-index", fromVersion: 1, toVersion: 2, checksum: "a".repeat(64) };
      const upgraded: FeatureProjectCollectionImplementation = {
        declaration: { ...collection.declaration, schemaVersion: 2, migrations: [migration] },
        schema: Schema.Struct({ text: Schema.String, indexed: Schema.Boolean }),
        migrations: [
          {
            ...migration,
            migrate: (value) => {
              const memory = decodeMemory(value);
              return memory.text === "rejected"
                ? Result.fail("migration rejected the row")
                : Result.succeed({ ...memory, indexed: true });
            },
          },
        ],
      };
      const { reader, writer } = bind(upgraded);
      yield* writer.commit("memory", {
        mutationId: "upgrade",
        expectedRevision: 2,
        changes: [{ type: "put", key: "c", value: { text: "new", indexed: false } }],
      });
      expect((yield* reader.scan("memory", {})).entries).toEqual([
        { type: "unreadable", key: "a" },
        { type: "record", key: "b", schemaVersion: 2, value: { text: "retained", indexed: true } },
        { type: "record", key: "c", schemaVersion: 2, value: { text: "new", indexed: false } },
      ]);
      expect((yield* reader.list("memory", {}).pipe(Effect.flip)).reason).toBe("invalid-record");

      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE plugin_project_collections SET migrations_json = '[]'`;
      expect((yield* reader.scan("memory", {}).pipe(Effect.flip)).reason).toBe("migration-history");
    }).pipe(
      Effect.provideService(FeatureServiceInvocation, invocation()),
      Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
      Effect.provide(testLayer()),
    ),
  );

  it.effect("keeps the environment's records apart from every project's", () =>
    Effect.gen(function* () {
      yield* seed;
      const storage = yield* ProjectStorage.FeatureProjectStorageStore;
      const { reader, writer } = storage.bind({
        pluginId,
        environmentId,
        collections: [collection],
        isCurrent: () => true,
      });
      yield* writer
        .commit("memory", put("project", 0, "memory", "project"))
        .pipe(
          Effect.provideService(FeatureServiceInvocation, invocation()),
          Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
        );
      const everywhere: FeatureServiceInvocation["Service"] = {
        ...invocation(),
        scope: { type: "environment", environmentId },
      };
      const session = { ...everywhere, principal: { sessionId: "session:one" } };
      const read = (caller: typeof everywhere) =>
        reader.list("memory", {}).pipe(Effect.provideService(FeatureServiceInvocation, caller));
      expect(yield* read(session)).toMatchObject({ revision: 0, records: [] });
      // A task belongs to a project, so it neither reads nor writes here.
      expect(failureReason(yield* read(everywhere).pipe(Effect.result))).toBe("unavailable");
      for (const caller of [everywhere, session])
        expect(
          failureReason(
            yield* writer
              .commit("memory", put("environment", 0, "memory", "all"))
              .pipe(
                Effect.provideService(FeatureServiceInvocation, caller),
                Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
                Effect.result,
              ),
          ),
        ).toBeDefined();
      expect(yield* read(session)).toMatchObject({ revision: 0, records: [] });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reports each read at the collection revision it observed", () =>
    Effect.gen(function* () {
      yield* seed;
      const storage = yield* ProjectStorage.FeatureProjectStorageStore;
      const binding = storage.bind({
        pluginId,
        environmentId,
        collections: [collection],
        isCurrent: () => true,
      });
      const reads: ProjectStorage.ProjectStorageSource[] = [];
      const observed = Effect.provideService(ProjectStorage.ProjectStorageObservation, {
        record: (source) => reads.push(source),
      });
      yield* binding.reader.list("memory", {}).pipe(observed);
      yield* binding.writer.commit("memory", put("other-contributor", 0, "memory", "updated"));
      yield* binding.reader.read("memory", "memory").pipe(observed);
      yield* binding.reader.read("memory", "").pipe(observed, Effect.result);
      expect(reads).toEqual([
        { pluginId, collectionId: "memory", projectId, revision: 0 },
        { pluginId, collectionId: "memory", projectId, revision: 1 },
      ]);
    }).pipe(
      Effect.provideService(FeatureServiceInvocation, invocation()),
      Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
      Effect.provide(testLayer()),
    ),
  );

  it.effect("serializes project writes, fences lost tasks and replays only the same mutation", () =>
    Effect.gen(function* () {
      yield* seed;
      const store = yield* ProjectStorage.FeatureProjectStorageStore;
      const binding = store.bind({
        pluginId,
        environmentId,
        collections: [collection],
        isCurrent: () => true,
      });
      const results = yield* Effect.all(
        [
          binding.writer.commit("memory", put("a", 0, "first", "one")).pipe(Effect.result),
          binding.writer.commit("memory", put("b", 0, "second", "two")).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.filter(Result.isSuccess)).toHaveLength(1);
      expect(results.map(failureReason)).toContain("conflict");
      const accepted = Result.isSuccess(results[0]!)
        ? put("a", 99, "first", "one")
        : put("b", 99, "second", "two");
      const duplicate = yield* binding.writer.commit("memory", accepted);
      expect(duplicate).toEqual({ revision: 1, replayed: true });
      let replayChecks = 0;
      const revoked = yield* binding.writer.commit("memory", accepted).pipe(
        Effect.provideService(ProjectStorage.ProjectStorageTask, {
          ...task(),
          isCurrent: Effect.sync(() => ++replayChecks === 1),
        }),
        Effect.result,
      );
      expect(failureReason(revoked)).toBe("stale");
      const conflict = yield* binding.writer
        .commit("memory", { ...accepted, changes: [{ type: "clear" }] })
        .pipe(Effect.result);
      expect(failureReason(conflict)).toBe("replay-conflict");
      let checks = 0;
      const stale = yield* binding.writer
        .commit("memory", put("lost-task", 1, "lost", "must roll back"))
        .pipe(
          Effect.provideService(ProjectStorage.ProjectStorageTask, {
            ...task(),
            isCurrent: Effect.sync(() => ++checks === 1),
          }),
          Effect.result,
        );
      expect(failureReason(stale)).toBe("stale");
      expect(yield* binding.reader.read("memory", "lost")).toEqual({ revision: 1, record: null });
      for (const read of [
        binding.reader.read("memory", "first").pipe(Effect.asVoid),
        binding.reader.list("memory", {}).pipe(Effect.asVoid),
        binding.reader.scan("memory", {}).pipe(Effect.asVoid),
      ]) {
        let live = true;
        const result = yield* read.pipe(
          Effect.provideService(ProjectStorage.ProjectStorageTask, {
            ...task(),
            isCurrent: Effect.sync(() => live),
          }),
          Effect.provideService(ProjectStorage.ProjectStorageObservation, {
            record: () => {
              live = false;
            },
          }),
          Effect.result,
        );
        expect(failureReason(result)).toBe("stale");
      }
      const readonly = yield* binding.writer
        .commit("memory", put("read-only", 1, "lost", "forbidden"))
        .pipe(
          Effect.provideService(FeatureServiceInvocation, {
            ...invocation(),
            principal: { sessionId: "read-session" },
          }),
          Effect.result,
        );
      expect(failureReason(readonly)).toBe("read-only");
    }).pipe(
      Effect.provideService(FeatureServiceInvocation, invocation()),
      Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
      Effect.provide(testLayer()),
    ),
  );

  it.effect(
    "isolates plugin and project data, rejects stale pages and preserves explicit deletion receipts",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const store = yield* ProjectStorage.FeatureProjectStorageStore;
        let current = true;
        const binding = store.bind({
          pluginId,
          environmentId,
          collections: [collection],
          isCurrent: () => current,
        });
        yield* binding.writer.commit("memory", {
          mutationId: "batch",
          expectedRevision: 0,
          changes: [
            { type: "put", key: "a", value: { text: "a" } },
            { type: "put", key: "b", value: { text: "b" } },
            { type: "put", key: "c", value: { text: "c" } },
          ],
        });
        expect(
          (yield* binding.reader
            .read("memory", "a")
            .pipe(
              Effect.provideService(ProjectStorage.ProjectStorageTask, task(otherProjectId)),
              Effect.flip,
            )).reason,
        ).toBe("unavailable");
        const page = yield* binding.reader.list("memory", { limit: 1 });
        expect(page.records.map((record) => record.key)).toEqual(["a"]);
        expect(page.complete).toBe(false);
        const next = yield* binding.reader.list("memory", { cursor: page.nextCursor!, limit: 1 });
        expect(next.records.map((record) => record.key)).toEqual(["b"]);
        expect(
          yield* binding.reader
            .read("memory", "a")
            .pipe(
              Effect.provideService(FeatureServiceInvocation, invocation(otherProjectId)),
              Effect.provideService(ProjectStorage.ProjectStorageTask, task(otherProjectId)),
            ),
        ).toEqual({ revision: 0, record: null });
        expect(
          failureReason(
            yield* binding.reader
              .list("memory", { cursor: page.nextCursor! })
              .pipe(
                Effect.provideService(FeatureServiceInvocation, invocation(otherProjectId)),
                Effect.provideService(ProjectStorage.ProjectStorageTask, task(otherProjectId)),
                Effect.result,
              ),
          ),
        ).toBe("conflict");
        const otherPlugin = store.bind({
          pluginId: "another/plugin",
          environmentId,
          collections: [collection],
          isCurrent: () => true,
        });
        expect(
          yield* otherPlugin.reader
            .read("memory", "a")
            .pipe(
              Effect.provideService(
                FeatureServiceInvocation,
                invocation(projectId, "another/plugin"),
              ),
            ),
        ).toEqual({ revision: 0, record: null });
        const clear: FeatureProjectStorageCommit = {
          mutationId: "clear",
          expectedRevision: 1,
          changes: [{ type: "clear" as const }],
        };
        yield* binding.writer.commit("memory", clear);
        expect(
          failureReason(
            yield* binding.reader.list("memory", { cursor: page.nextCursor! }).pipe(Effect.result),
          ),
        ).toBe("conflict");
        yield* binding.writer.commit("memory", put("new", 2, "new", "keep after retry"));
        expect(yield* binding.writer.commit("memory", clear)).toEqual({
          revision: 2,
          replayed: true,
        });
        expect(
          (yield* binding.reader.list("memory", {})).records.map((record) => record.key),
        ).toEqual(["new"]);
        current = false;
        expect(failureReason(yield* binding.reader.read("memory", "new").pipe(Effect.result))).toBe(
          "unavailable",
        );
        const sql = yield* SqlClient.SqlClient;
        expect((yield* sql`SELECT record_key FROM plugin_project_records`).length).toBe(1);
      }).pipe(
        Effect.provideService(FeatureServiceInvocation, invocation()),
        Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
        Effect.provide(testLayer()),
      ),
  );

  it.effect(
    "refuses to recreate a cleared collection whose commit history survived loss of its header",
    () =>
      Effect.gen(function* () {
        const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const filename = (yield* Path.Path).join(root, "collections.sqlite");
        const binding = Effect.map(ProjectStorage.FeatureProjectStorageStore, (store) =>
          store.bind({ pluginId, environmentId, collections: [collection], isCurrent: () => true }),
        );
        const original = put("initial", 0, "note", "deleted on purpose");
        yield* Effect.gen(function* () {
          yield* seed;
          const { writer } = yield* binding;
          yield* writer.commit("memory", original);
          yield* writer.commit("memory", {
            mutationId: "clear",
            expectedRevision: 1,
            changes: [{ type: "clear" }],
          });
        }).pipe(Effect.provide(testLayer(filename)));
        yield* Effect.gen(function* () {
          const { reader, writer } = yield* binding;
          const sql = yield* SqlClient.SqlClient;
          expect(yield* writer.commit("memory", original)).toEqual({ revision: 1, replayed: true });
          expect(yield* reader.read("memory", "note")).toEqual({ revision: 2, record: null });
          yield* sql`PRAGMA foreign_keys = OFF`;
          yield* sql`DELETE FROM plugin_project_collections`;
          yield* sql`PRAGMA foreign_keys = ON`;
        }).pipe(Effect.provide(testLayer(filename)));
        yield* Effect.gen(function* () {
          const { reader, writer } = yield* binding;
          const sql = yield* SqlClient.SqlClient;
          expect(yield* reader.list("memory", {}).pipe(Effect.flip)).toMatchObject({
            reason: "migration-history",
          });
          expect(
            yield* writer.commit("memory", { ...original, mutationId: "retry" }).pipe(Effect.flip),
          ).toMatchObject({ reason: "migration-history" });
          expect(yield* sql`SELECT * FROM plugin_project_records`).toHaveLength(0);
          expect(yield* sql`SELECT * FROM plugin_project_commits`).toHaveLength(2);
        }).pipe(Effect.provide(testLayer(filename)));
      }).pipe(
        Effect.provideService(FeatureServiceInvocation, invocation()),
        Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "migrates records lazily, rejects changed history and blocks older writers after an upgrade",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const store = yield* ProjectStorage.FeatureProjectStorageStore;
        const bind = (implementation: FeatureProjectCollectionImplementation) =>
          store.bind({
            pluginId,
            environmentId,
            collections: [implementation],
            isCurrent: () => true,
          });
        const first = bind(collection);
        yield* first.writer.commit("memory", put("initial", 0, "saved", "retained"));
        const migration = {
          id: "add-index",
          fromVersion: 1,
          toVersion: 2,
          checksum: "a".repeat(64),
        };
        const upgraded: FeatureProjectCollectionImplementation = {
          declaration: { ...collection.declaration, schemaVersion: 2, migrations: [migration] },
          schema: Schema.Struct({ text: Schema.String, indexed: Schema.Boolean }),
          migrations: [
            {
              ...migration,
              migrate: (value) =>
                Result.succeed({
                  ...decodeMemory(value),
                  indexed: true,
                }),
            },
          ],
        };
        const second = bind(upgraded);
        expect((yield* second.reader.read("memory", "saved")).record).toEqual({
          key: "saved",
          schemaVersion: 2,
          value: { text: "retained", indexed: true },
        });
        yield* second.writer.commit("memory", {
          mutationId: "upgrade",
          expectedRevision: 1,
          changes: [{ type: "put", key: "new", value: { text: "upgraded", indexed: false } }],
        });
        expect((yield* first.reader.read("memory", "new")).record?.value).toEqual({
          text: "upgraded",
          indexed: false,
        });
        expect(
          failureReason(
            yield* first.writer
              .commit("memory", put("old-writer", 2, "new", "must not drop fields"))
              .pipe(Effect.result),
          ),
        ).toBe("incompatible");
        const changed = bind({
          ...upgraded,
          declaration: {
            ...upgraded.declaration,
            migrations: [{ ...migration, checksum: "b".repeat(64) }],
          },
        });
        expect(
          failureReason(yield* changed.reader.read("memory", "saved").pipe(Effect.result)),
        ).toBe("migration-history");
        const changedFloor = bind({
          ...upgraded,
          declaration: { ...upgraded.declaration, minimumReaderVersion: 2 },
        });
        expect(
          failureReason(
            yield* changedFloor.writer
              .commit("memory", {
                mutationId: "reset",
                expectedRevision: 2,
                changes: [{ type: "clear" }],
              })
              .pipe(Effect.result),
          ),
        ).toBe("migration-history");
        const projects = yield* ProjectStore.ProjectStoreV2;
        yield* projects.apply({
          sequence: 2,
          eventId: EventId.make("deleted:project-storage"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-12-10T01:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId, deletedAt: "2026-12-10T01:00:00.000Z" },
        });
        expect(
          failureReason(yield* second.reader.read("memory", "saved").pipe(Effect.result)),
        ).toBe("unavailable");
        const sql = yield* SqlClient.SqlClient;
        expect((yield* sql`SELECT record_key FROM plugin_project_records`).length).toBe(2);
      }).pipe(
        Effect.provideService(FeatureServiceInvocation, invocation()),
        Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
        Effect.provide(testLayer()),
      ),
  );
  it.effect("admits a worker only under its current claim and keeps its receipts separate", () =>
    Effect.gen(function* () {
      yield* seed;
      const store = yield* ProjectStorage.FeatureProjectStorageStore;
      const binding = store.bind({
        pluginId,
        environmentId,
        collections: [collection],
        isCurrent: () => true,
      });
      const scope = yield* Scope.make();
      const claim: ProjectStorage.ProjectStorageWorker["Service"] = {
        claimCommit: () => () => {},
        workerId: "worker-1",
        generation: "generation-1",
        projectId,
        scope,
        isCurrent: Effect.succeed(true),
      };
      const asWorker = Effect.provideService(FeatureServiceInvocation, {
        ...invocation(),
        principal: { workerId: claim.workerId, generation: claim.generation },
      });
      const claimed =
        (worker: ProjectStorage.ProjectStorageWorker["Service"] = claim) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(ProjectStorage.ProjectStorageWorker, worker), asWorker);

      expect(
        failureReason(yield* binding.reader.read("memory", "a").pipe(asWorker, Effect.result)),
      ).toBe("unavailable");
      for (const worker of [
        { ...claim, generation: "generation-0" },
        { ...claim, workerId: "worker-2" },
        { ...claim, projectId: otherProjectId },
        { ...claim, isCurrent: Effect.succeed(false) },
      ]) {
        expect(
          failureReason(
            yield* binding.reader.read("memory", "a").pipe(claimed(worker), Effect.result),
          ),
        ).toBe("unavailable");
      }
      let readChecks = 0;
      expect(
        failureReason(
          yield* binding.reader
            .list("memory", {})
            .pipe(
              claimed({ ...claim, isCurrent: Effect.sync(() => ++readChecks === 1) }),
              Effect.result,
            ),
        ),
      ).toBe("unavailable");

      expect(
        failureReason(
          yield* binding.writer
            .commit("memory", put("w-1", 0, "a", "worker"))
            .pipe(asWorker, Effect.result),
        ),
      ).toBe("read-only");
      expect(
        failureReason(
          yield* binding.writer
            .commit("memory", put("w-1", 0, "a", "worker"))
            .pipe(claimed({ ...claim, generation: "generation-0" }), Effect.result),
        ),
      ).toBe("read-only");
      expect(
        yield* binding.writer.commit("memory", put("w-1", 0, "a", "worker")).pipe(claimed()),
      ).toEqual({ revision: 1, replayed: false });
      expect(
        yield* binding.writer.commit("memory", put("w-1", 0, "a", "worker")).pipe(claimed()),
      ).toEqual({ revision: 1, replayed: true });
      expect(
        failureReason(
          yield* binding.writer
            .commit("memory", put("w-1", 0, "a", "different"))
            .pipe(claimed(), Effect.result),
        ),
      ).toBe("replay-conflict");
      // A task reusing the worker's mutation id owns a different receipt.
      expect(yield* binding.writer.commit("memory", put("w-1", 1, "b", "task"))).toEqual({
        revision: 2,
        replayed: false,
      });

      let commitChecks = 0;
      expect(
        failureReason(
          yield* binding.writer
            .commit("memory", put("w-lost", 2, "lost", "rolled back"))
            .pipe(
              claimed({ ...claim, isCurrent: Effect.sync(() => ++commitChecks <= 2) }),
              Effect.result,
            ),
        ),
      ).toBe("stale");
      const page = yield* binding.reader.list("memory", {}).pipe(claimed());
      expect(page.revision).toBe(2);
      expect(page.records.map((record) => record.key)).toEqual(["a", "b"]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(
      Effect.provideService(FeatureServiceInvocation, invocation()),
      Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
      Effect.provide(testLayer()),
    ),
  );

  it.effect(
    "compiles domain writes per owner and accepts a newer revision only for an unchanged task record",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const now = DateTime.makeUnsafe("2026-12-10T00:00:00.000Z");
        const threads = yield* ProjectionStore.ProjectionStoreV2;
        yield* threads.apply(
          threadCreatedEvent("created:thread", makeThread(threadId, now, { projectId })),
        );
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectStorage.FeatureProjectStorageStore;
        const binding = store.bind({
          pluginId,
          environmentId,
          collections: [collection],
          isCurrent: () => true,
        });
        const scope = { environmentId, projectId, threadId };
        const command = (commandId: string, current = () => true) => ({
          scope,
          commandId,
          source: { type: "command" as const, sessionId: "session-1", domainId: "domain-1" },
          isCurrent: current,
        });
        const taskOwner = (taskId: string) => ({
          scope,
          commandId: `command-${taskId}`,
          source: { type: "task" as const, taskId },
          isCurrent: () => true,
        });
        const settle = (
          writes: Parameters<ProjectStorage.ProjectStorageBinding["compileWrites"]>[0],
          owner: Parameters<ProjectStorage.ProjectStorageBinding["compileWrites"]>[1],
        ) => sql.withTransaction(binding.compileWrites(writes, owner)).pipe(Effect.result);
        const write = (mutationId: string, expectedRevision: number, text: string) => ({
          collectionId: "memory",
          ...put(mutationId, expectedRevision, "a", text),
        });
        const stored = () => binding.reader.read("memory", "a");

        expect(Result.isSuccess(yield* settle([write("m-1", 0, "one")], command("c-1")))).toBe(
          true,
        );
        expect(Result.isSuccess(yield* settle([write("m-1", 0, "one")], command("c-1")))).toBe(
          true,
        );
        const prior = command("c-1");
        expect(
          failureReason(
            yield* settle([write("m-1", 0, "one")], {
              ...prior,
              source: { ...prior.source, sessionId: "session-2" },
            }),
          ),
        ).toBe("replay-conflict");
        expect((yield* stored()).revision).toBe(1);
        expect(failureReason(yield* settle([write("m-1", 0, "one")], command("c-2")))).toBe(
          "conflict",
        );
        expect(
          failureReason(
            yield* settle(
              [write("m-2", 1, "two")],
              command("c-3", () => false),
            ),
          ),
        ).toBe("stale");
        expect(() =>
          binding.compileWrites([write("m-3", 1, "x"), write("m-4", 1, "y")], command("c-4")),
        ).toThrow();
        const expectedRecord = { key: "a", schemaVersion: 1, value: { text: "one" } };
        expect(() =>
          binding.compileWrites([{ ...write("m-5", 0, "x"), expectedRecord }], command("c-5")),
        ).toThrow();

        yield* binding.writer.commit("memory", {
          mutationId: "unrelated",
          expectedRevision: 1,
          changes: [{ type: "put", key: "other", value: { text: "elsewhere" } }],
        });
        expect(
          Result.isSuccess(
            yield* settle([{ ...write("m-6", 1, "two"), expectedRecord }], taskOwner("t-1")),
          ),
        ).toBe(true);
        expect(yield* stored()).toEqual({
          revision: 3,
          record: { key: "a", schemaVersion: 1, value: { text: "two" } },
        });
        expect(
          failureReason(
            yield* settle([{ ...write("m-7", 1, "three"), expectedRecord }], taskOwner("t-2")),
          ),
        ).toBe("conflict");

        const elsewhere = ThreadId.make("project-storage-thread-b");
        yield* threads.apply(
          threadCreatedEvent(
            "created:thread-b",
            makeThread(elsewhere, now, { projectId: otherProjectId }),
          ),
        );
        expect(
          failureReason(
            yield* settle([write("m-8", 3, "foreign")], {
              ...command("c-8"),
              scope: { ...scope, threadId: elsewhere },
            }),
          ),
        ).toBe("unavailable");
        expect((yield* stored()).revision).toBe(3);
        expect(
          (yield* sql`SELECT owner_key FROM plugin_project_commits ORDER BY revision`).length,
        ).toBe(3);
      }).pipe(
        Effect.provideService(FeatureServiceInvocation, invocation()),
        Effect.provideService(ProjectStorage.ProjectStorageTask, task()),
        Effect.provide(testLayer()),
      ),
  );

  /** Never settles while a test runs, and never keeps a failed one from ending. */
  const releasedAtEnd = Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
    return release;
  });

  it.effect("everything a closing plugin waits for shares one five-second limit", () =>
    Effect.gen(function* () {
      const plugin = yield* Scope.make("sequential");
      const stuck: Array<string> = [];
      const release = yield* releasedAtEnd;
      const wait = (name: string) =>
        ProjectStorage.waitForCommit(
          plugin,
          Deferred.await(release),
          Effect.sync(() => stuck.push(name)),
        );
      // A wait that has ended does not shorten a later one while the plugin stays on.
      const earlier = yield* Effect.forkChild(wait("earlier"));
      yield* TestClock.adjust("5 seconds");
      expect(earlier.pollUnsafe()).toBeDefined();
      yield* TestClock.adjust("1 minute");

      yield* Scope.addFinalizer(plugin, wait("worker"));
      yield* Scope.addFinalizer(plugin, wait("task"));
      yield* Scope.addFinalizer(plugin, wait("command"));
      // This one's own deadline passes two seconds before the plugin turns off.
      const late = yield* Effect.forkChild(wait("late command"));
      yield* TestClock.adjust("2 seconds");
      const closing = yield* Effect.forkChild(Scope.close(plugin, Exit.void));
      yield* TestClock.adjust("2 seconds");
      expect(stuck).toEqual(["earlier"]);
      yield* TestClock.adjust("1 second");
      expect(late.pollUnsafe()).toBeDefined();
      expect(closing.pollUnsafe()).toBeDefined();
      expect(stuck.toSorted()).toEqual(["command", "earlier", "late command", "task", "worker"]);
    }),
  );

  it.effect.each(["back", "forward"] as const)(
    "a wall clock that steps %s does not change how long a closing plugin waits",
    (direction) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const plugin = yield* Scope.make("sequential");
        const release = yield* releasedAtEnd;
        const step = (direction === "back" ? -1 : 1) * 3_600_000;
        let offset = 0;
        const stepped: Clock.Clock = Object.assign(Object.create(clock), {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + offset,
          currentTimeMillis: Effect.map(clock.currentTimeMillis, (now) => now + offset),
          currentTimeNanosUnsafe: () =>
            clock.currentTimeNanosUnsafe() + BigInt(offset) * 1_000_000n,
          currentTimeNanos: Effect.map(
            clock.currentTimeNanos,
            (now) => now + BigInt(offset) * 1_000_000n,
          ),
        });
        let left = 0;
        const wait = ProjectStorage.waitForCommit(
          plugin,
          Deferred.await(release),
          Effect.sync(() => {
            left += 1;
            offset = step;
          }),
        );
        for (let index = 0; index < 4; index++) yield* Scope.addFinalizer(plugin, wait);
        const closing = yield* Scope.close(plugin, Exit.void).pipe(
          Effect.provideService(Clock.Clock, stepped),
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        offset = step;
        yield* TestClock.adjust("3 seconds");
        expect(left).toBe(0);
        yield* TestClock.adjust("1 second");
        expect(left).toBe(4);
        expect(closing.pollUnsafe()).toBeDefined();
      }),
  );

  it("a tracker that settles late leaves another tracker of the same owner alone", () => {
    const commits = ProjectStorage.trackCommitsByOwner();
    const earlier = commits.forOwner("worker");
    const later = commits.forOwner("worker");
    expect(later).not.toBe(earlier);
    const settleEarlier = earlier.claim();
    const settleLater = later.claim();
    settleEarlier();
    expect(commits.forOwner("worker")).toBe(later);
    settleLater();
    expect(commits.pendingOwners()).toEqual([]);
  });
});
