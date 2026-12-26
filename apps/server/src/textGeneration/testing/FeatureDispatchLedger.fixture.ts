import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import migrateDispatchLedger from "../../persistence/FederationMigrations/153_FeatureProviderDispatches.ts";

export interface ScratchLedgerDatabase {
  readonly open: Effect.Effect<SqlClient.SqlClient, SqlError.SqlError, Scope.Scope>;
}

export const makeScratchLedgerDatabase: Effect.Effect<
  ScratchLedgerDatabase,
  SqlError.SqlError | PlatformError.PlatformError,
  Scope.Scope
> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-dispatch-ledger-" });
  const filename = path.join(directory, "ledger.sqlite");
  const open = Effect.suspend(() => Layer.build(NodeSqliteClient.layer({ filename }))).pipe(
    Effect.map((context) => Context.get(context, SqlClient.SqlClient)),
  );
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
    yield* migrateDispatchLedger;
  }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, open), Effect.scoped);
  return { open };
}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)));

export interface FakeProvider {
  readonly calls: Effect.Effect<number>;
  readonly returns: <A>(value: A) => Effect.Effect<A>;
  readonly hangs: Effect.Effect<never>;
  readonly entered: Effect.Effect<void>;
}

export const makeFakeProvider: Effect.Effect<FakeProvider> = Effect.gen(function* () {
  const calls = yield* Ref.make(0);
  const entered = yield* Deferred.make<void>();
  const countCall = Ref.update(calls, (count) => count + 1);
  return {
    calls: Ref.get(calls),
    returns: (value) => Effect.andThen(countCall, Effect.succeed(value)),
    hangs: countCall.pipe(
      Effect.andThen(Deferred.succeed(entered, undefined)),
      Effect.andThen(Effect.never),
    ),
    entered: Deferred.await(entered),
  };
});
