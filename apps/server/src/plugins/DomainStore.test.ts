import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import migrateDomain from "../persistence/FederationMigrations/135_FeatureDomainTransactions.ts";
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
