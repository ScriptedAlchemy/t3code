import { PluginOperationDeclaration, PluginOperationScope } from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { FeatureServiceInvocation } from "./featureServices.ts";
import { FeatureStateMigrationDeclaration } from "./featureState.ts";

const Identifier = PluginOperationDeclaration.fields.version;
const Revision = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const Key = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512));

export const FeatureProjectStorageJson = Schema.Json.check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 65_536,
    { message: "A project collection record exceeds the size limit." },
  ),
);
export type FeatureProjectStorageJson = typeof FeatureProjectStorageJson.Type;

export const FeatureProjectCollectionDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  minimumReaderVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  migrations: Schema.Array(FeatureStateMigrationDeclaration).check(Schema.isMaxLength(128)),
});
export type FeatureProjectCollectionDeclaration = typeof FeatureProjectCollectionDeclaration.Type;

export interface FeatureProjectCollectionImplementation {
  readonly declaration: FeatureProjectCollectionDeclaration;
  readonly schema: Schema.Codec<unknown, unknown>;
  readonly migrations: ReadonlyArray<
    FeatureStateMigrationDeclaration & {
      readonly migrate: (value: FeatureProjectStorageJson) => Result.Result<unknown, unknown>;
    }
  >;
}

export const FeatureProjectStorageCursor = Schema.Struct({
  pluginId: Identifier,
  collectionId: PluginOperationDeclaration.fields.localId,
  environmentId: PluginOperationScope.fields.environmentId,
  /** Absent in the environment's own part of a collection. */
  projectId: Schema.optionalKey(PluginOperationScope.fields.projectId),
  revision: Revision,
  afterKey: Key,
  prefix: Schema.String.check(Schema.isMaxLength(512)),
});
export const FeatureProjectStorageQuery = Schema.Struct({
  prefix: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  cursor: Schema.optionalKey(FeatureProjectStorageCursor),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }))),
});
export type FeatureProjectStorageQuery = typeof FeatureProjectStorageQuery.Type;

export const FeatureProjectStorageRecord = Schema.Struct({
  key: Key,
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  value: FeatureProjectStorageJson,
});
export type FeatureProjectStorageRecord = typeof FeatureProjectStorageRecord.Type;

export interface FeatureProjectStoragePage {
  readonly revision: number;
  readonly records: ReadonlyArray<FeatureProjectStorageRecord>;
  readonly complete: boolean;
  readonly nextCursor?: typeof FeatureProjectStorageCursor.Type;
}

export const FeatureProjectStorageScanEntry = Schema.Union([
  Schema.Struct({ type: Schema.Literal("record"), ...FeatureProjectStorageRecord.fields }),
  Schema.Struct({ type: Schema.Literal("unreadable"), key: Key }),
]);
export type FeatureProjectStorageScanEntry = typeof FeatureProjectStorageScanEntry.Type;

export interface FeatureProjectStorageScanPage {
  readonly revision: number;
  readonly entries: ReadonlyArray<FeatureProjectStorageScanEntry>;
  /** All matching keys have been visited when true, including any unreadable entries. */
  readonly complete: boolean;
  readonly nextCursor?: typeof FeatureProjectStorageCursor.Type;
}

export const FeatureProjectStorageCommit = Schema.Struct({
  mutationId: Identifier,
  expectedRevision: Revision,
  changes: Schema.NonEmptyArray(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("put"), key: Key, value: FeatureProjectStorageJson }),
      Schema.Struct({ type: Schema.Literal("delete"), key: Key }),
      Schema.Struct({ type: Schema.Literal("clear") }),
    ]),
  ).check(Schema.isMaxLength(64)),
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 262_144,
    { message: "A project collection commit exceeds the size limit." },
  ),
);
export type FeatureProjectStorageCommit = typeof FeatureProjectStorageCommit.Type;

export const FeatureProjectStorageWrite = Schema.Struct({
  collectionId: PluginOperationDeclaration.fields.localId,
  ...FeatureProjectStorageCommit.fields,
  /** A task replacing one existing record can tolerate a newer collection revision
   * only if the stored key, schema and value still match this snapshot at settlement. */
  expectedRecord: Schema.optionalKey(FeatureProjectStorageRecord),
});
export type FeatureProjectStorageWrite = typeof FeatureProjectStorageWrite.Type;

export class FeatureProjectStorageError extends Schema.TaggedError<
  FeatureProjectStorageError,
  { readonly brand: unique symbol }
>()("FeatureProjectStorageError", {
  reason: Schema.Literals([
    "undeclared",
    "unavailable",
    "read-only",
    "invalid-input",
    "invalid-record",
    "incompatible",
    "migration-history",
    "conflict",
    "replay-conflict",
    "stale",
    "storage",
  ]),
}) {}

/** @effect-expect-leaking FeatureServiceInvocation -- Project ownership is authenticated at each invocation, not at plugin activation. */
export class FeatureProjectStorage extends Context.Service<
  FeatureProjectStorage,
  {
    readonly read: (
      collectionId: string,
      key: string,
    ) => Effect.Effect<
      {
        readonly revision: number;
        readonly record: FeatureProjectStorageRecord | null;
      },
      FeatureProjectStorageError,
      FeatureServiceInvocation
    >;
    /** A cursor belongs to one collection revision. Restart after a conflict; pages never mix revisions. */
    readonly list: (
      collectionId: string,
      query: FeatureProjectStorageQuery,
    ) => Effect.Effect<
      FeatureProjectStoragePage,
      FeatureProjectStorageError,
      FeatureServiceInvocation
    >;
    /** Like list, but reports row decode failures as unreadable keys in page order. */
    readonly scan: (
      collectionId: string,
      query: FeatureProjectStorageQuery,
    ) => Effect.Effect<
      FeatureProjectStorageScanPage,
      FeatureProjectStorageError,
      FeatureServiceInvocation
    >;
  }
>()("@t3tools/plugin-api/featureProjectStorage") {}

/** @effect-expect-leaking FeatureServiceInvocation -- Writes retain the original task caller across declared service composition. */
export class FeatureProjectStorageWriter extends Context.Service<
  FeatureProjectStorageWriter,
  {
    /** Task-owned, independently committed side effect. Reuse mutationId and identical changes on retry; a prior receipt wins over expectedRevision. */
    readonly commit: (
      collectionId: string,
      input: FeatureProjectStorageCommit,
    ) => Effect.Effect<
      {
        readonly revision: number;
        readonly replayed: boolean;
      },
      FeatureProjectStorageError,
      FeatureServiceInvocation
    >;
  }
>()("@t3tools/plugin-api/featureProjectStorage/FeatureProjectStorageWriter") {}

export function validateFeatureProjectCollectionDeclaration(
  declaration: FeatureProjectCollectionDeclaration,
): void {
  if (
    declaration.minimumReaderVersion > declaration.schemaVersion ||
    declaration.migrations.length !== declaration.schemaVersion - 1
  )
    throw new Error("Project collection migrations must reach the declared schema version.");
  const ids = new Set<string>();
  for (const [index, migration] of declaration.migrations.entries()) {
    if (
      migration.fromVersion !== index + 1 ||
      migration.toVersion !== index + 2 ||
      ids.has(migration.id)
    )
      throw new Error(
        "Project collection migrations must be unique and contiguous from version one.",
      );
    ids.add(migration.id);
  }
}

const Implementation = Schema.Struct({
  declaration: FeatureProjectCollectionDeclaration,
  schema: Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
    Schema.isSchema(value),
  ),
  migrations: Schema.Array(
    Schema.Struct({
      ...FeatureStateMigrationDeclaration.fields,
      migrate: Schema.declare(
        (value): value is FeatureProjectCollectionImplementation["migrations"][number]["migrate"] =>
          Predicate.isFunction(value),
      ),
    }),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation);
const equivalentDeclaration = Schema.toEquivalence(FeatureProjectCollectionDeclaration);
const equivalentMigration = Schema.toEquivalence(FeatureStateMigrationDeclaration);

export function validateFeatureProjectCollections(
  values: ReadonlyArray<unknown> | undefined,
  declarations: ReadonlyArray<FeatureProjectCollectionDeclaration> | undefined,
): ReadonlyArray<FeatureProjectCollectionImplementation> {
  if ((values?.length ?? 0) !== (declarations?.length ?? 0))
    throw new Error("A feature exported a different project collection catalog.");
  return (declarations ?? []).map((declaration, index) => {
    validateFeatureProjectCollectionDeclaration(declaration);
    const implementation = decodeImplementation(values![index]);
    if (
      !equivalentDeclaration(declaration, implementation.declaration) ||
      implementation.migrations.length !== declaration.migrations.length ||
      implementation.migrations.some(
        (migration, position) => !equivalentMigration(migration, declaration.migrations[position]!),
      )
    )
      throw new Error("A project collection implementation differs from its release declaration.");
    return implementation;
  });
}
