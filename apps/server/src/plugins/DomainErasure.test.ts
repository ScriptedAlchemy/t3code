import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FeatureDomainCommandDeclaration,
  FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import migrateDomain from "../persistence/FederationMigrations/135_FeatureDomainTransactions.ts";
import migrateCollections from "../persistence/FederationMigrations/147_FeatureProjectCollections.ts";
import * as DomainStore from "./DomainStore.ts";

const pluginId = "example/erasure";
const collectionId = "facts";
const declaration = {
  localId: "notes",
  stateVersion: 1,
  commands: [
    { localId: "save", version: "1" },
    { localId: "save", version: "2" },
    { localId: "erase", version: "1" },
  ],
  events: [{ localId: "changed", version: 1 }],
  tasks: [],
} satisfies FeatureDomainDeclaration;
const scope = {
  environmentId: EnvironmentId.make("environment:erasure"),
  projectId: ProjectId.make("project:erasure"),
  threadId: ThreadId.make("thread:erasure"),
};

const storageLayer = DomainStore.layer.pipe(
  Layer.provideMerge(
    Layer.effectDiscard(Effect.andThen(migrateDomain, migrateCollections)).pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    ),
  ),
);

const command = (
  commandId: string,
  overrides: Partial<DomainStore.DomainWrite> = {},
): DomainStore.DomainWrite => ({
  pluginId,
  domainId: declaration.localId,
  scope,
  commandId,
  commandName: "save",
  commandVersion: "1",
  fingerprint: JSON.stringify({ text: `private input for ${commandId}` }),
  stateVersion: 1,
  expectedRevision: 0,
  coreRevisions: [],
  logicalTime: "2026-12-01T00:00:00.000Z",
  eventIds: [`event:${overrides.pluginId ?? pluginId}:${commandId}`],
  plan: {
    state: {},
    events: [{ localId: "changed", version: 1, payload: {} }],
    intents: [],
    jobs: [],
    result: { text: `saved result for ${commandId}` },
  },
  ...overrides,
});

const erase = (
  expectedRevision: number,
  retainResultFor: ReadonlyArray<FeatureDomainCommandDeclaration> = [],
): DomainStore.DomainWrite => {
  const write = command("erase", { commandName: "erase", expectedRevision });
  return {
    ...write,
    plan: {
      ...write.plan,
      intents: [{ type: "receipt.erase", collectionId, revision: 1, retainResultFor }],
      result: null,
    },
  };
};

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* DomainStore.DomainStore;
  yield* store.install(pluginId, declaration);

  const linkCommit = Effect.fn("DomainErasureTest.linkCommit")(function* (
    write: DomainStore.DomainWrite,
    {
      revision = 1,
      projectId = write.scope.projectId ?? scope.projectId,
      collection = collectionId,
      ownerKey = JSON.stringify(["command", write.domainId, write.commandId]),
    }: { revision?: number; projectId?: ProjectId; collection?: string; ownerKey?: string } = {},
  ) {
    yield* sql`
      INSERT INTO plugin_project_collections
        (plugin_id, collection_id, project_id, revision, schema_version,
         minimum_reader_version, migrations_json)
      VALUES (${write.pluginId}, ${collection}, ${projectId}, ${revision}, 1, 1, '[]')
      ON CONFLICT (plugin_id, collection_id, project_id) DO UPDATE SET
        revision = max(revision, excluded.revision)
    `;
    yield* sql`
      INSERT INTO plugin_project_commits
        (plugin_id, collection_id, project_id, owner_key, actor_session_id, mutation_id, command_id,
         request_hash, revision)
      VALUES (${write.pluginId}, ${collection}, ${projectId}, ${ownerKey}, ${write.sessionId ?? null}, ${write.commandId},
        ${write.commandId}, 'request-hash', ${revision})
    `;
  });
  const makeLegacy = (write: DomainStore.DomainWrite) => sql`
    UPDATE plugin_domain_commands
    SET receipt_json = json_set(receipt_json, '$.fingerprint', ${write.fingerprint})
    WHERE plugin_id = ${write.pluginId} AND domain_id = ${write.domainId}
      AND command_id = ${write.commandId}
  `;

  return {
    store,
    linkCommit,
    makeLegacy,
    persist: (write: DomainStore.DomainWrite) => sql.withTransaction(store.persist(write, 0)),
    receipt: ({ pluginId, domainId, commandId }: DomainStore.DomainWrite) =>
      store.receipt(pluginId, domainId, commandId),
    check: (write: DomainStore.DomainWrite) => sql.withTransaction(store.check(write)),
  };
});

describe("DomainStore receipt erasure", () => {
  it.effect("redacts the matching result and rejects an exact retry as erased", () =>
    Effect.gen(function* () {
      const { check, linkCommit, persist, receipt } = yield* setup;
      const write = command("saved");
      const saved = yield* persist(write);
      yield* linkCommit(write);

      yield* persist(erase(1));

      expect(saved.fingerprint).toMatch(/^sha256:v1:[0-9a-f]{64}$/);
      expect(yield* receipt(write)).toEqual({ ...saved, value: null, erased: true });
      expect(yield* check(write).pipe(Effect.flip)).toMatchObject({
        _tag: "DomainError",
        reason: "erased",
      });
    }).pipe(Effect.provide(storageLayer)),
  );

  it.effect("retains and canonicalizes only the listed command version", () =>
    Effect.gen(function* () {
      const { linkCommit, makeLegacy, persist, receipt, store } = yield* setup;
      const retained = command("retained");
      const removed = command("removed", { commandVersion: "2", expectedRevision: 1 });
      const retainedReceipt = yield* persist(retained);
      const removedReceipt = yield* persist(removed);
      yield* makeLegacy(retained);
      yield* linkCommit(retained);
      yield* linkCommit(removed);
      expect(yield* receipt(retained)).toEqual({
        ...retainedReceipt,
        fingerprint: retained.fingerprint,
      });

      yield* persist(erase(2, [{ localId: "save", version: "1" }]));

      expect(yield* receipt(retained)).toEqual(retainedReceipt);
      expect(yield* store.replayReceipt(retained)).toEqual(retainedReceipt);
      expect(yield* receipt(removed)).toEqual({ ...removedReceipt, value: null, erased: true });
      expect(yield* store.replayReceipt(removed).pipe(Effect.flip)).toMatchObject({
        reason: "erased",
      });
    }).pipe(Effect.provide(storageLayer)),
  );

  it.effect(
    "leaves receipts from other projects, plugins, collections, and revisions untouched",
    () =>
      Effect.gen(function* () {
        const { linkCommit, persist, receipt, store } = yield* setup;
        const target = command("target", {
          scope: { ...scope, threadId: ThreadId.make("thread:erasure-source") },
        });
        const otherRevision = command("later");
        const otherCollection = command("other-collection", { expectedRevision: 1 });
        const otherProject = command("foreign-project", {
          scope: {
            ...scope,
            projectId: ProjectId.make("project:foreign"),
            threadId: ThreadId.make("thread:foreign"),
          },
        });
        const otherPluginId = "example/foreign";
        yield* store.install(otherPluginId, declaration);
        const otherPlugin = command(otherRevision.commandId, { pluginId: otherPluginId });
        const targetReceipt = yield* persist(target);
        yield* linkCommit(target);
        const protectedReceipts = [
          [otherRevision, yield* persist(otherRevision)],
          [otherCollection, yield* persist(otherCollection)],
          [otherProject, yield* persist(otherProject)],
          [otherPlugin, yield* persist(otherPlugin)],
        ] as const;
        yield* linkCommit(otherRevision, { revision: 2 });
        yield* linkCommit(otherCollection, { collection: "other-facts" });
        yield* linkCommit(otherProject);
        yield* linkCommit(otherPlugin);
        // Stale owner links can point across projects in either direction.
        yield* linkCommit(otherRevision, { projectId: otherProject.scope.projectId! });
        yield* linkCommit(otherProject, { projectId: scope.projectId });

        yield* persist(erase(2));

        expect(yield* receipt(target)).toEqual({ ...targetReceipt, value: null, erased: true });
        for (const [write, saved] of protectedReceipts) {
          expect(yield* receipt(write), write.pluginId + ":" + write.commandId).toEqual(saved);
        }
      }).pipe(Effect.provide(storageLayer)),
  );

  it.effect("skips malformed owners and command IDs that disagree with their commit row", () =>
    Effect.gen(function* () {
      const { linkCommit, persist, receipt } = yield* setup;
      const malformed = command("malformed");
      const wrongKind = command("wrong-kind", { expectedRevision: 1 });
      const wrongShape = command("wrong-shape", { expectedRevision: 2 });
      const mismatch = command("mismatch", { expectedRevision: 3 });
      const saved = [
        [malformed, yield* persist(malformed)],
        [wrongKind, yield* persist(wrongKind)],
        [wrongShape, yield* persist(wrongShape)],
        [mismatch, yield* persist(mismatch)],
      ] as const;
      yield* linkCommit(malformed, { ownerKey: "{not-json" });
      yield* linkCommit(wrongKind, {
        ownerKey: JSON.stringify(["task", wrongKind.domainId, wrongKind.commandId]),
      });
      yield* linkCommit(wrongShape, {
        ownerKey: JSON.stringify(["command", wrongShape.domainId, wrongShape.commandId, "extra"]),
      });
      yield* linkCommit(mismatch, {
        ownerKey: JSON.stringify(["command", malformed.domainId, malformed.commandId]),
      });

      yield* persist(erase(4));

      for (const [write, original] of saved) {
        expect(yield* receipt(write), write.commandId).toEqual(original);
      }
    }).pipe(Effect.provide(storageLayer)),
  );

  it.effect("matches the original legacy identity after removing its plaintext fingerprint", () =>
    Effect.gen(function* () {
      const { linkCommit, makeLegacy, persist, receipt, store } = yield* setup;
      const write = command("legacy");
      const saved = yield* persist(write);
      yield* makeLegacy(write);
      yield* linkCommit(write);
      expect(yield* store.replayReceipt(write)).toEqual({
        ...saved,
        fingerprint: write.fingerprint,
      });

      yield* persist(erase(1));

      expect(yield* receipt(write)).toEqual({ ...saved, value: null, erased: true });
      expect(yield* store.replayReceipt(write).pipe(Effect.flip)).toMatchObject({
        reason: "erased",
      });
      expect(
        yield* store.replayReceipt({ ...write, fingerprint: "different input" }).pipe(Effect.flip),
      ).toMatchObject({ reason: "command-conflict" });
    }).pipe(Effect.provide(storageLayer)),
  );

  it.effect("refuses to acknowledge an erasure when the original commit is missing", () =>
    Effect.gen(function* () {
      const { linkCommit, makeLegacy, persist, receipt } = yield* setup;
      const write = command("missing-commit");
      const saved = yield* persist(write);
      yield* makeLegacy(write);
      yield* linkCommit(write, { collection: "other" });
      expect(yield* persist(erase(1)).pipe(Effect.flip)).toMatchObject({
        reason: "incompatible",
      });
      expect(yield* receipt(erase(1))).toBeNull();
      expect(yield* receipt(write)).toEqual({ ...saved, fingerprint: write.fingerprint });
      yield* linkCommit(write);
      yield* persist(erase(1));
      expect(yield* receipt(write)).toEqual({ ...saved, value: null, erased: true });
    }).pipe(Effect.provide(storageLayer)),
  );

  it.effect("requires a unique project commit owner to replay a sessionless legacy receipt", () =>
    Effect.gen(function* () {
      const { linkCommit, makeLegacy, persist, store } = yield* setup;
      const write = command("legacy-session");
      const caller = { ...write, sessionId: "original" };
      const saved = yield* persist(write);
      yield* makeLegacy(write);
      const denied = (sessionId: string) =>
        store.replayReceipt({ ...write, sessionId }).pipe(Effect.flip);
      expect(yield* denied("original")).toMatchObject({ reason: "command-conflict" });
      yield* linkCommit(caller);
      expect((yield* store.replayReceipt(caller))?.value).toEqual(saved.value);
      expect(yield* denied("different")).toMatchObject({ reason: "command-conflict" });
      yield* persist(erase(1));
      expect(yield* denied("original")).toMatchObject({ reason: "erased" });
      expect(yield* denied("different")).toMatchObject({ reason: "command-conflict" });
      yield* linkCommit({ ...write, sessionId: "different" }, { collection: "other" });
      expect(yield* denied("original")).toMatchObject({ reason: "command-conflict" });
    }).pipe(Effect.provide(storageLayer)),
  );

  it.effect("rolls back the receipt rewrite if the erasing write hits an event constraint", () =>
    Effect.gen(function* () {
      const { check, linkCommit, makeLegacy, persist, receipt } = yield* setup;
      const write = command("rollback");
      const saved = yield* persist(write);
      yield* makeLegacy(write);
      yield* linkCommit(write);
      const erasing = erase(1);
      const duplicateEvent = { ...erasing, eventIds: write.eventIds };

      expect(yield* persist(duplicateEvent).pipe(Effect.flip)).toMatchObject({
        _tag: "DomainError",
        operation: "persist",
        reason: "storage",
        cause: { _tag: "SqlError", reason: { _tag: "UniqueViolation" } },
      });
      const original = { ...saved, fingerprint: write.fingerprint };
      expect(yield* receipt(write)).toEqual(original);
      expect(yield* check(write)).toEqual(original);
      expect(yield* receipt(erasing)).toBeNull();
      expect(yield* check(erasing)).toBeNull();

      yield* persist(erasing);
      expect(yield* receipt(write)).toEqual({ ...saved, value: null, erased: true });
    }).pipe(Effect.provide(storageLayer)),
  );
});
