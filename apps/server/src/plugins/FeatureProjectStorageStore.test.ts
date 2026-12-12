import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts";
import {
  type FeatureProjectCollectionImplementation,
  type FeatureProjectStorageCommit,
} from "@t3tools/plugin-api/feature-project-storage";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStorage from "./FeatureProjectStorageStore.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";

const environmentId = EnvironmentId.make("project-storage-environment");
const projectId = ProjectId.make("project-storage-a");
const otherProjectId = ProjectId.make("project-storage-b");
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
});
const testLayer = () => {
  const stores = Layer.merge(
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  return Layer.merge(ProjectStorage.layer, ContextDeliveryStore.layer).pipe(
    Layer.provideMerge(stores),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
};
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

const failureReason = <A>(result: Result.Result<A, { readonly reason: string }>) =>
  Result.isFailure(result) ? result.failure.reason : undefined;

describe("FeatureProjectStorageStore", () => {
  it.effect(
    "records project reads and fences a later collection mutation before context delivery",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const storage = yield* ProjectStorage.FeatureProjectStorageStore;
        const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
        const binding = storage.bind({
          pluginId,
          environmentId,
          collections: [collection],
          isCurrent: () => true,
        });
        const reads: ProjectStorage.ProjectStorageSource[] = [];
        yield* binding.reader.list("memory", {}).pipe(
          Effect.provideService(ProjectStorage.ProjectStorageObservation, {
            record: (source) => reads.push(source),
          }),
        );
        expect(reads).toEqual([{ pluginId, collectionId: "memory", projectId, revision: 0 }]);
        expect(yield* deliveries.checkSources(reads)).toEqual([]);
        yield* binding.writer.commit("memory", put("other-contributor", 0, "memory", "updated"));
        expect(yield* deliveries.checkSources(reads)).toEqual(reads);
        reads.length = 0;
        yield* binding.reader.read("memory", "memory").pipe(
          Effect.provideService(ProjectStorage.ProjectStorageObservation, {
            record: (source) => reads.push(source),
          }),
        );
        expect(reads[0]?.revision).toBe(1);
        expect(yield* deliveries.checkSources(reads)).toEqual([]);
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
        const page = yield* binding.reader.list("memory", { limit: 1 });
        expect(page.records.map((record) => record.key)).toEqual(["a"]);
        expect(page.complete).toBe(false);
        const next = yield* binding.reader.list("memory", { cursor: page.nextCursor!, limit: 1 });
        expect(next.records.map((record) => record.key)).toEqual(["b"]);
        expect(
          yield* binding.reader
            .read("memory", "a")
            .pipe(Effect.provideService(FeatureServiceInvocation, invocation(otherProjectId))),
        ).toEqual({ revision: 0, record: null });
        expect(
          failureReason(
            yield* binding.reader
              .list("memory", { cursor: page.nextCursor! })
              .pipe(
                Effect.provideService(FeatureServiceInvocation, invocation(otherProjectId)),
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
});
