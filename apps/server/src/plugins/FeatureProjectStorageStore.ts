// oxlint-disable effecttsgo/node-builtin-import -- Replay receipts fingerprint bounded JSON without exposing host database handles.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginInvocationScope } from "@t3tools/contracts/plugins";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
  FeatureProjectStorageError,
  FeatureProjectStorageJson,
  FeatureProjectStorageQuery,
  FeatureProjectStorageCommit,
  FeatureProjectStorageRecord,
  FeatureProjectStorageScanEntry,
  type FeatureProjectCollectionImplementation,
  type FeatureProjectStoragePage,
  type FeatureProjectStorageScanPage,
  type FeatureProjectStorageWrite,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureServiceInvocation,
  type FeatureServiceScope,
} from "@t3tools/plugin-api/feature-services";
import { FeatureStateMigrationDeclaration } from "@t3tools/plugin-api/feature-state";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { canonicalJson } from "./DomainPlanner.ts";

/** The worker supplies this fence; a plugin cannot turn a read invocation into a durable task. */
export class ProjectStorageTask extends Context.Service<
  ProjectStorageTask,
  {
    readonly taskId: string;
    readonly commandId: string;
    readonly projectId: ProjectId;
    readonly isCurrent: Effect.Effect<boolean, FeatureProjectStorageError>;
    /**
     * Claims COMMIT for a live attempt, or returns undefined once it has ended. An ending attempt
     * waits for a claimed commit, so call the result as soon as the transaction is over.
     */
    readonly claimCommit: () => (() => void) | undefined;
  }
>()("t3/plugins/FeatureProjectStorageStore/ProjectStorageTask") {}

export class ProjectStorageWorker extends Context.Service<
  ProjectStorageWorker,
  {
    readonly workerId: string;
    readonly generation: string;
    readonly projectId: ProjectId;
    readonly scope: Scope.Scope;
    readonly isCurrent: Effect.Effect<boolean, FeatureProjectStorageError>;
    /** As for a task. */
    readonly claimCommit: () => (() => void) | undefined;
  }
>()("t3/plugins/FeatureProjectStorageStore/ProjectStorageWorker") {}

const COMMIT_WAIT_NANOS = 5_000_000_000n;
const commitWaits = new WeakMap<Scope.Scope, { readonly since: bigint; waiting: number }>();

/**
 * Lets ending work wait for its COMMIT, but not on a stuck database. A plugin's scope ends its work
 * one after another, so overlapping waits and all waits of a closed scope share one deadline.
 */
export const waitForCommit = (
  plugin: Scope.Scope,
  settled: Effect.Effect<void>,
  onStuck: Effect.Effect<void>,
) =>
  Effect.acquireUseRelease(
    // Monotonic, so changing the computer's clock neither restarts nor cuts short the wait.
    Effect.map(Clock.monotonicTimeNanos, (now) => {
      const wait = commitWaits.get(plugin) ?? { since: now, waiting: 0 };
      wait.waiting += 1;
      commitWaits.set(plugin, wait);
      const left = wait.since + COMMIT_WAIT_NANOS - now;
      return { wait, left: Duration.nanos(left > 0n ? left : 0n) };
    }),
    ({ left }) => Effect.timeoutOrElse(settled, { duration: left, orElse: () => onStuck }),
    ({ wait }) =>
      Effect.sync(() => {
        wait.waiting -= 1;
        if (wait.waiting === 0 && plugin.state._tag !== "Closed") commitWaits.delete(plugin);
      }),
  );

/** The latest claimed COMMIT of one owner. Only one transaction can reach COMMIT at a time. */
export const trackCommits = () => {
  let latest: Deferred.Deferred<void> | undefined;
  const settled = Effect.suspend(() =>
    latest === undefined ? Effect.void : Deferred.await(latest),
  );
  return {
    claim: () => {
      const settled = Deferred.makeUnsafe<void>();
      latest = settled;
      return () => {
        if (latest === settled) latest = undefined;
        Deferred.doneUnsafe(settled, Exit.void);
      };
    },
    pending: () => latest !== undefined,
    settled,
    /** For an ending attempt, once it can claim nothing new. */
    settledOrStuck: (plugin: Scope.Scope, onStuck: Effect.Effect<void>) =>
      waitForCommit(plugin, settled, onStuck),
  };
};

/**
 * Hands each new attempt its predecessor's tracker while that COMMIT is pending. An ended attempt
 * cannot claim again, so a settled tracker is dropped and the next attempt gets a new one.
 */
export const trackCommitsByOwner = () => {
  const pending = new Map<string, ReturnType<typeof trackCommits>>();
  return {
    pendingOwners: () => [...pending.keys()],
    forOwner: (owner: string): ReturnType<typeof trackCommits> => {
      const existing = pending.get(owner);
      if (existing !== undefined) return existing;
      const commits = trackCommits();
      const tracked = {
        ...commits,
        claim: () => {
          const settle = commits.claim();
          pending.set(owner, tracked);
          return () => {
            settle();
            if (!commits.pending() && pending.get(owner) === tracked) pending.delete(owner);
          };
        },
      };
      return tracked;
    },
  };
};

export interface ProjectStorageSource {
  readonly pluginId: string;
  readonly collectionId: string;
  readonly projectId: ProjectId;
  readonly revision: number;
}

/** Context delivery tracks reads across nested declared service calls. */
export class ProjectStorageObservation extends Context.Service<
  ProjectStorageObservation,
  {
    readonly record: (source: ProjectStorageSource) => void;
  }
>()("t3/plugins/FeatureProjectStorageStore/ProjectStorageObservation") {}

export interface ProjectStorageBinding {
  readonly reader: FeatureProjectStorage["Service"];
  readonly writer: FeatureProjectStorageWriter["Service"];
  readonly watchRevision: (
    projectId: ProjectId,
    collectionId: string,
  ) => Effect.Effect<
    {
      readonly changed: Effect.Effect<void>;
      readonly read: Effect.Effect<number, FeatureProjectStorageError>;
    },
    FeatureProjectStorageError,
    Scope.Scope
  >;
  /** Validate before entering EventSink. The transaction returns an effect to run after COMMIT. */
  readonly compileWrites: (
    writes: ReadonlyArray<FeatureProjectStorageWrite>,
    owner: {
      readonly scope: PluginInvocationScope;
      readonly commandId: string;
      readonly source:
        | { readonly type: "command"; readonly sessionId: string; readonly domainId: string }
        | { readonly type: "task"; readonly taskId: string };
      readonly isCurrent: () => boolean;
    },
  ) => Effect.Effect<Effect.Effect<void>, FeatureProjectStorageError>;
}

export class FeatureProjectStorageStore extends Context.Service<
  FeatureProjectStorageStore,
  {
    readonly bind: (input: {
      readonly pluginId: string;
      readonly environmentId: EnvironmentId;
      readonly collections: ReadonlyArray<FeatureProjectCollectionImplementation>;
      readonly isCurrent: () => boolean;
    }) => ProjectStorageBinding;
  }
>()("t3/plugins/FeatureProjectStorageStore") {}

/**
 * Which part of a collection a scope uses. The environment's own is keyed by an empty ID, which no
 * project can have, so deleting a project never touches it.
 */
export const collectionOwner = (scope: PluginInvocationScope): CollectionOwner =>
  scope.type === "environment" ? "" : scope.projectId;
type CollectionOwner = ProjectId | "";

/** The scope a plugin's code sees while the host reads a collection for it. */
export const storageScope = (scope: PluginInvocationScope): FeatureServiceScope =>
  scope.type === "project" || scope.type === "environment" ? scope : { ...scope, type: "thread" };

const Metadata = Schema.Struct({
  revision: Schema.Int,
  schemaVersion: Schema.Int,
  minimumReaderVersion: Schema.Int,
  migrations: Schema.fromJsonString(Schema.Array(FeatureStateMigrationDeclaration)),
});
const StoredRecord = Schema.Struct({
  key: Schema.String,
  schemaVersion: Schema.Int,
  value: Schema.fromJsonString(FeatureProjectStorageJson),
});
const decodeMetadata = Schema.decodeUnknownEffect(Schema.Array(Metadata));
const decodeRecords = Schema.decodeUnknownEffect(Schema.Array(StoredRecord));
const decodeStoredRecord = Schema.decodeUnknownSync(StoredRecord);
const decodeScanRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      key: FeatureProjectStorageRecord.fields.key,
      schemaVersion: Schema.Unknown,
      value: Schema.Unknown,
    }),
  ),
);
const decodeQuery = Schema.decodeUnknownEffect(FeatureProjectStorageQuery);
const decodeCommit = Schema.decodeUnknownSync(FeatureProjectStorageCommit);
const decodeKey = Schema.decodeUnknownEffect(FeatureProjectStorageRecord.fields.key);
const validateStorageInput = <A>(decoded: Effect.Effect<A, Schema.SchemaError>) =>
  decoded.pipe(
    Effect.tapError((error) =>
      Effect.logDebug("Invalid project storage input", { issue: error.issue._tag }),
    ),
    Effect.mapError(() => new FeatureProjectStorageError({ reason: "invalid-input" })),
  );
const decodeJson = Schema.decodeUnknownSync(FeatureProjectStorageJson);
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(FeatureProjectStorageRecord));
const encodeScanEntry = Schema.encodeEffect(Schema.fromJsonString(FeatureProjectStorageScanEntry));
const encodeMigrations = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(FeatureStateMigrationDeclaration)),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(FeatureProjectStorageJson));
const isStorageError = Schema.is(FeatureProjectStorageError);
const equivalentMigration = Schema.toEquivalence(FeatureStateMigrationDeclaration);
const normalizeError = (cause: unknown) =>
  isStorageError(cause) ? cause : new FeatureProjectStorageError({ reason: "storage" });

function freezeJson(value: FeatureProjectStorageJson): FeatureProjectStorageJson {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) freezeJson(nested);
    Object.freeze(value);
  }
  return value;
}

export const unavailableProjectStorage: ProjectStorageBinding = {
  reader: {
    read: () => Effect.fail(new FeatureProjectStorageError({ reason: "undeclared" })),
    list: () => Effect.fail(new FeatureProjectStorageError({ reason: "undeclared" })),
    scan: () => Effect.fail(new FeatureProjectStorageError({ reason: "undeclared" })),
  },
  writer: { commit: () => Effect.fail(new FeatureProjectStorageError({ reason: "undeclared" })) },
  watchRevision: () => Effect.fail(new FeatureProjectStorageError({ reason: "undeclared" })),
  compileWrites: () => {
    throw new Error("Project collections are undeclared.");
  },
};

/**
 * COMMIT cannot be interrupted, so a stuck database would hold up whoever interrupts the caller.
 * The caller leaves after `farewell`; its transaction rolls back or lands on its own.
 */
export const leaveOnInterrupt = <A, E, R>(
  transaction: Effect.Effect<A, E, R>,
  farewell: (transaction: Fiber.Fiber<A, E>) => Effect.Effect<void> = () => Effect.void,
  shouldInterrupt: () => boolean = () => true,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(Effect.forkDetach(transaction), (fiber) =>
      restore(Fiber.join(fiber)).pipe(
        Effect.onInterrupt(() =>
          Effect.andThen(
            Effect.sync(() => {
              if (shouldInterrupt()) fiber.interruptUnsafe();
            }),
            Effect.suspend(() => farewell(fiber)),
          ),
        ),
      ),
    ),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;

  const watches = new Map<string, Set<Queue.Queue<void>>>();
  const watchKey = (
    environmentId: EnvironmentId,
    pluginId: string,
    projectId: ProjectId,
    collectionId: string,
  ) => canonicalJson([environmentId, pluginId, projectId, collectionId]);

  return FeatureProjectStorageStore.of({
    bind: ({ pluginId, environmentId, collections, isCurrent }) => {
      const declarations = new Map(
        collections.map((implementation) => [
          implementation.declaration.localId,
          { ...implementation, decode: Schema.decodeUnknownSync(implementation.schema) },
        ]),
      );
      type Collection = NonNullable<ReturnType<typeof declarations.get>>;
      const authorize = Effect.fn("FeatureProjectStorage.authorize")(function* (
        collectionId: string,
      ) {
        if (!isCurrent()) return yield* new FeatureProjectStorageError({ reason: "unavailable" });
        const collection = declarations.get(collectionId);
        if (collection === undefined)
          return yield* new FeatureProjectStorageError({ reason: "undeclared" });
        const invocation = yield* FeatureServiceInvocation;
        const scope = invocation.scope;
        if (invocation.pluginId !== pluginId || scope.environmentId !== environmentId)
          return yield* new FeatureProjectStorageError({ reason: "unavailable" });
        if (scope.type === "environment") {
          // Only a caller's own session. Workers, tasks and automatic context belong to a project.
          if (!("sessionId" in invocation.principal))
            return yield* new FeatureProjectStorageError({ reason: "unavailable" });
          return { owner: collectionOwner(scope), collection, workerCurrent: Effect.succeed(true) };
        }
        let workerCurrent: Effect.Effect<boolean, FeatureProjectStorageError> =
          Effect.succeed(true);
        if ("workerId" in invocation.principal) {
          const access = yield* Effect.serviceOption(ProjectStorageWorker);
          if (
            Option.isNone(access) ||
            access.value.workerId !== invocation.principal.workerId ||
            access.value.generation !== invocation.principal.generation ||
            access.value.projectId !== scope.projectId ||
            !(yield* access.value.isCurrent)
          )
            return yield* new FeatureProjectStorageError({ reason: "unavailable" });
          workerCurrent = access.value.isCurrent;
        }
        const project = yield* projects.get(scope.projectId);
        if (Option.isNone(project))
          return yield* new FeatureProjectStorageError({ reason: "unavailable" });
        if (scope.type === "thread") {
          const thread = yield* threads.findThread(scope.threadId);
          if (thread === null || thread.deletedAt !== null || thread.projectId !== scope.projectId)
            return yield* new FeatureProjectStorageError({ reason: "unavailable" });
        }
        return { owner: collectionOwner(scope), collection, workerCurrent };
      });
      const readMetadata = Effect.fn("FeatureProjectStorage.readMetadata")(function* (
        projectId: CollectionOwner,
        collectionId: string,
        implementation: FeatureProjectCollectionImplementation,
      ) {
        const [stored] = yield* sql`
          SELECT revision, schema_version AS "schemaVersion", minimum_reader_version AS "minimumReaderVersion",
            migrations_json AS migrations FROM plugin_project_collections
          WHERE plugin_id = ${pluginId} AND collection_id = ${collectionId} AND project_id = ${projectId}
        `.pipe(Effect.flatMap(decodeMetadata));
        if (stored === undefined) {
          // A cleared collection still has receipts. Never treat a partial restore as revision zero.
          const scope = sql`plugin_id = ${pluginId} AND collection_id = ${collectionId} AND project_id = ${projectId}`;
          const [orphan] = yield* sql`
            SELECT 1 WHERE EXISTS (SELECT 1 FROM plugin_project_records WHERE ${scope})
              OR EXISTS (SELECT 1 FROM plugin_project_commits WHERE ${scope})
          `;
          if (orphan) return yield* new FeatureProjectStorageError({ reason: "migration-history" });
          return null;
        }
        const declaration = implementation.declaration;
        if (
          stored.revision < 1 ||
          stored.minimumReaderVersion > stored.schemaVersion ||
          (stored.schemaVersion === declaration.schemaVersion &&
            stored.minimumReaderVersion !== declaration.minimumReaderVersion)
        )
          return yield* new FeatureProjectStorageError({ reason: "migration-history" });
        if (stored.minimumReaderVersion > declaration.schemaVersion)
          return yield* new FeatureProjectStorageError({ reason: "incompatible" });
        if (
          stored.migrations.length !== stored.schemaVersion - 1 ||
          new Set(stored.migrations.map((entry) => entry.id)).size !== stored.migrations.length ||
          stored.migrations.some(
            (migration, index) =>
              migration.fromVersion !== index + 1 ||
              migration.toVersion !== index + 2 ||
              (index < declaration.migrations.length &&
                !equivalentMigration(migration, declaration.migrations[index]!)),
          )
        )
          return yield* new FeatureProjectStorageError({ reason: "migration-history" });
        return stored;
      });
      const watchRevision = Effect.fn("FeatureProjectStorage.watchRevision")(function* (
        projectId: ProjectId,
        collectionId: string,
      ) {
        const collection = declarations.get(collectionId);
        if (!collection) return yield* new FeatureProjectStorageError({ reason: "undeclared" });
        const key = watchKey(environmentId, pluginId, projectId, collectionId);
        const queue = yield* Queue.sliding<void>(1);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const queues = watches.get(key) ?? new Set();
            queues.add(queue);
            watches.set(key, queues);
            return queues;
          }),
          (queues) =>
            Effect.sync(() => {
              queues.delete(queue);
              if (queues.size === 0) watches.delete(key);
            }).pipe(Effect.andThen(Queue.shutdown(queue))),
        );
        return {
          changed: Queue.take(queue),
          read: sql.withTransaction(readMetadata(projectId, collectionId, collection)).pipe(
            Effect.map((metadata) => metadata?.revision ?? 0),
            NodeSqliteClient.readOnly,
            Effect.mapError(normalizeError),
          ),
        };
      });
      const publish = (projectId: CollectionOwner, collectionId: string) =>
        Effect.suspend(() => {
          if (projectId === "") return Effect.void;
          const queues = watches.get(watchKey(environmentId, pluginId, projectId, collectionId));
          return queues === undefined
            ? Effect.void
            : Effect.forEach(queues, (queue) => Queue.offer(queue, undefined), { discard: true });
        });
      const materialize = (
        collection: Collection,
        row: typeof StoredRecord.Type,
      ): FeatureProjectStorageRecord => {
        let value = freezeJson(row.value);
        if (row.schemaVersion < 1) throw new Error("Invalid stored project record version.");
        for (const migration of collection.migrations) {
          if (migration.fromVersion < row.schemaVersion) continue;
          const outcome = migration.migrate(value);
          if (Result.isFailure(outcome)) throw new Error("Project record migration failed.");
          value = freezeJson(decodeJson(outcome.success));
        }
        collection.decode(value);
        return Object.freeze({
          key: row.key,
          schemaVersion: Math.max(row.schemaVersion, collection.declaration.schemaVersion),
          value,
        });
      };
      const observe = Effect.fn("FeatureProjectStorage.observe")(function* (
        collectionId: string,
        projectId: CollectionOwner,
        revision: number,
      ) {
        // Automatic context cites a project's records, and never reads the environment's.
        if (projectId === "") return;
        const observer = yield* Effect.serviceOption(ProjectStorageObservation);
        if (Option.isSome(observer))
          observer.value.record({ pluginId, collectionId, projectId, revision });
      });
      const readTransaction = Effect.fnUntraced(function* <A, E, R>(read: Effect.Effect<A, E, R>) {
        const { principal, scope } = yield* FeatureServiceInvocation;
        const transaction = sql
          .withTransaction(read)
          .pipe(NodeSqliteClient.readOnly, Effect.mapError(normalizeError));
        if (!("taskId" in principal)) return yield* transaction;
        const access = yield* Effect.serviceOption(ProjectStorageTask);
        if (
          Option.isNone(access) ||
          scope.type === "environment" ||
          access.value.projectId !== scope.projectId ||
          access.value.taskId !== principal.taskId ||
          access.value.commandId !== principal.commandId
        )
          return yield* new FeatureProjectStorageError({ reason: "unavailable" });
        const task = access.value;
        if (!(yield* task.isCurrent))
          return yield* new FeatureProjectStorageError({ reason: "stale" });
        const result = yield* transaction;
        // A claim lookup inside the read snapshot could still see the previous outbox owner.
        if (!(yield* task.isCurrent))
          return yield* new FeatureProjectStorageError({ reason: "stale" });
        return result;
      });
      const read = Effect.fn("FeatureProjectStorage.read")(
        function* (collectionId: string, inputKey: string) {
          const key = yield* decodeKey(inputKey).pipe(validateStorageInput);
          const { owner: projectId, collection, workerCurrent } = yield* authorize(collectionId);
          const metadata = yield* readMetadata(projectId, collectionId, collection);
          const [row] = yield* sql`
          SELECT record_key AS key, schema_version AS "schemaVersion", value_json AS value
          FROM plugin_project_records WHERE plugin_id = ${pluginId} AND collection_id = ${collectionId}
            AND project_id = ${projectId} AND record_key = ${key}
        `.pipe(Effect.flatMap(decodeRecords));
          const record =
            row === undefined
              ? null
              : yield* Effect.try({
                  try: () => materialize(collection, row),
                  catch: () => new FeatureProjectStorageError({ reason: "invalid-record" }),
                });
          if (!isCurrent() || !(yield* workerCurrent))
            return yield* new FeatureProjectStorageError({ reason: "unavailable" });
          yield* observe(collectionId, projectId, metadata?.revision ?? 0);
          return Object.freeze({ revision: metadata?.revision ?? 0, record });
        },
        (effect) => readTransaction(effect),
      );
      const readPage = Effect.fn("FeatureProjectStorage.readPage")(
        function* <Row, Entry extends { readonly key: string }>(
          collectionId: string,
          input: FeatureProjectStorageQuery,
          decodeRows: (rows: unknown) => Effect.Effect<ReadonlyArray<Row>, Schema.SchemaError>,
          readEntry: (
            collection: Collection,
            row: Row,
          ) => Effect.Effect<
            { readonly entry: Entry; readonly encoded: string },
            FeatureProjectStorageError | Schema.SchemaError
          >,
        ) {
          const query = yield* decodeQuery(input).pipe(validateStorageInput);
          const { owner: projectId, collection, workerCurrent } = yield* authorize(collectionId);
          const metadata = yield* readMetadata(projectId, collectionId, collection);
          const revision = metadata?.revision ?? 0;
          const prefix = query.prefix ?? "";
          if (
            query.cursor !== undefined &&
            (query.cursor.revision !== revision ||
              query.cursor.prefix !== prefix ||
              query.cursor.pluginId !== pluginId ||
              query.cursor.collectionId !== collectionId ||
              query.cursor.environmentId !== environmentId ||
              (query.cursor.projectId ?? "") !== projectId)
          )
            return yield* new FeatureProjectStorageError({ reason: "conflict" });
          const limit = query.limit ?? 32;
          const rows = yield* sql`
          SELECT record_key AS key, schema_version AS "schemaVersion", value_json AS value
          FROM plugin_project_records WHERE plugin_id = ${pluginId} AND collection_id = ${collectionId}
            AND project_id = ${projectId} AND record_key > ${query.cursor?.afterKey ?? ""}
            AND record_key >= ${prefix} AND substr(record_key, 1, length(${prefix})) = ${prefix}
          ORDER BY record_key LIMIT ${limit + 1}
        `.pipe(Effect.flatMap(decodeRows));
          const entries: Array<Entry> = [];
          const encoder = new TextEncoder();
          let bytes = 0;
          for (const row of rows) {
            if (entries.length === limit) break;
            const { entry, encoded } = yield* readEntry(collection, row);
            const size = encoder.encode(encoded).byteLength;
            if (bytes + size > 524_288) break;
            entries.push(entry);
            bytes += size;
          }
          if (!isCurrent() || !(yield* workerCurrent))
            return yield* new FeatureProjectStorageError({ reason: "unavailable" });
          yield* observe(collectionId, projectId, revision);
          const complete = entries.length === rows.length;
          return Object.freeze({
            revision,
            entries: Object.freeze(entries),
            complete,
            ...(complete
              ? {}
              : {
                  nextCursor: Object.freeze({
                    pluginId,
                    collectionId,
                    environmentId,
                    ...(projectId !== "" && { projectId }),
                    revision,
                    afterKey: entries.at(-1)!.key,
                    prefix,
                  }),
                }),
          });
        },
        (effect) => readTransaction(effect),
      );
      const list = Effect.fn("FeatureProjectStorage.list")(function* (
        collectionId: string,
        input: FeatureProjectStorageQuery,
      ) {
        const { entries, ...page } = yield* readPage(
          collectionId,
          input,
          decodeRecords,
          (collection, row) =>
            Effect.gen(function* () {
              const entry = yield* Effect.try({
                try: () => materialize(collection, row),
                catch: () => new FeatureProjectStorageError({ reason: "invalid-record" }),
              });
              return { entry, encoded: yield* encodeRecord(entry) };
            }),
        );
        return Object.freeze({ ...page, records: entries }) satisfies FeatureProjectStoragePage;
      });
      const scan = Effect.fn("FeatureProjectStorage.scan")(function* (
        collectionId: string,
        input: FeatureProjectStorageQuery,
      ) {
        return (yield* readPage(collectionId, input, decodeScanRows, (collection, row) =>
          Effect.gen(function* () {
            // Only decoding and materializing this row can produce an unreadable entry.
            const decoded = yield* Effect.try({
              try: () => materialize(collection, decodeStoredRecord(row)),
              catch: () => Object.freeze({ type: "unreadable" as const, key: row.key }),
            }).pipe(Effect.result);
            const entry = Result.isSuccess(decoded)
              ? Object.freeze({ type: "record" as const, ...decoded.success })
              : decoded.failure;
            return { entry, encoded: yield* encodeScanEntry(entry) };
          }),
        )) satisfies FeatureProjectStorageScanPage;
      });
      const prepareWrite = (collectionId: string, input: FeatureProjectStorageCommit) => {
        const collection = declarations.get(collectionId);
        if (collection === undefined)
          throw new FeatureProjectStorageError({ reason: "undeclared" });
        const request = structuredClone(decodeCommit(input));
        for (const change of request.changes) {
          if (change.type === "put") collection.decode(change.value);
        }
        freezeJson(request);
        return request;
      };
      const commitPrepared = Effect.fn("FeatureProjectStorage.commitPrepared")(function* (
        collectionId: string,
        request: FeatureProjectStorageCommit,
        owner: {
          readonly key: string;
          readonly commandId: string;
          readonly sessionId?: string;
          readonly isCurrent: Effect.Effect<boolean, FeatureProjectStorageError>;
          readonly claimCommit?: () => boolean;
        },
        expectedRecord?: FeatureProjectStorageRecord,
      ) {
        const { owner: projectId, collection } = yield* authorize(collectionId);
        if (!(yield* owner.isCurrent))
          return yield* new FeatureProjectStorageError({ reason: "stale" });
        const declaration = collection.declaration;
        const metadata = yield* readMetadata(projectId, collectionId, collection);
        const requestHash = NodeCrypto.createHash("sha256")
          .update(
            canonicalJson({
              schemaVersion: declaration.schemaVersion,
              changes: request.changes,
              ...(expectedRecord && { expectedRecord }),
            }),
          )
          .digest("hex");
        const [receipt] = yield* sql<{
          readonly requestHash: string;
          readonly commandId: string;
          readonly sessionId: string | null;
          readonly revision: number;
        }>`
          SELECT request_hash AS "requestHash", command_id AS "commandId", actor_session_id AS "sessionId", revision FROM plugin_project_commits
          WHERE plugin_id = ${pluginId} AND collection_id = ${collectionId} AND project_id = ${projectId}
            AND owner_key = ${owner.key} AND mutation_id = ${request.mutationId}
        `;
        if (receipt !== undefined) {
          if (
            receipt.requestHash !== requestHash ||
            receipt.commandId !== owner.commandId ||
            receipt.sessionId !== (owner.sessionId ?? null)
          )
            return yield* new FeatureProjectStorageError({ reason: "replay-conflict" });
          if (receipt.revision < 1 || receipt.revision > (metadata?.revision ?? 0))
            return yield* new FeatureProjectStorageError({ reason: "migration-history" });
          if (!isCurrent() || !(yield* owner.isCurrent))
            return yield* new FeatureProjectStorageError({ reason: "stale" });
          return {
            result: Object.freeze({ revision: receipt.revision, replayed: true }),
            publish: Effect.void,
          };
        }
        if (metadata !== null && metadata.schemaVersion > declaration.schemaVersion)
          return yield* new FeatureProjectStorageError({ reason: "incompatible" });
        const previousRevision = metadata?.revision ?? 0;
        if (
          request.expectedRevision > previousRevision ||
          (!expectedRecord && request.expectedRevision !== previousRevision) ||
          previousRevision === Number.MAX_SAFE_INTEGER
        )
          return yield* new FeatureProjectStorageError({ reason: "conflict" });
        if (expectedRecord) {
          // Compare inside EventSink's transaction, alongside the task and domain fences.
          // Never recreate a removed row or compare through a schema migration.
          const [stored] = yield* sql`
            SELECT record_key AS key, schema_version AS "schemaVersion", value_json AS value
            FROM plugin_project_records WHERE plugin_id = ${pluginId} AND collection_id = ${collectionId}
              AND project_id = ${projectId} AND record_key = ${expectedRecord.key}
          `.pipe(Effect.flatMap(decodeRecords));
          if (
            !stored ||
            stored.schemaVersion !== declaration.schemaVersion ||
            canonicalJson(stored) !== canonicalJson(expectedRecord)
          )
            return yield* new FeatureProjectStorageError({ reason: "conflict" });
        }
        const revision = previousRevision + 1;
        const migrationsJson = yield* encodeMigrations(declaration.migrations);
        yield* sql`INSERT INTO plugin_project_collections
          (plugin_id, collection_id, project_id, revision, schema_version, minimum_reader_version, migrations_json)
          VALUES (${pluginId}, ${collectionId}, ${projectId}, ${revision}, ${declaration.schemaVersion},
            ${declaration.minimumReaderVersion}, ${migrationsJson})
          ON CONFLICT (plugin_id, collection_id, project_id) DO UPDATE SET revision = excluded.revision,
            schema_version = excluded.schema_version, minimum_reader_version = excluded.minimum_reader_version,
            migrations_json = excluded.migrations_json`;
        for (const change of request.changes) {
          if (change.type === "put") {
            const valueJson = yield* encodeJson(change.value);
            yield* sql`INSERT INTO plugin_project_records
              (plugin_id, collection_id, project_id, record_key, schema_version, value_json)
              VALUES (${pluginId}, ${collectionId}, ${projectId}, ${change.key}, ${declaration.schemaVersion}, ${valueJson})
              ON CONFLICT (plugin_id, collection_id, project_id, record_key) DO UPDATE SET
                schema_version = excluded.schema_version, value_json = excluded.value_json`;
          } else if (change.type === "delete") {
            yield* sql`DELETE FROM plugin_project_records WHERE plugin_id = ${pluginId} AND collection_id = ${collectionId}
              AND project_id = ${projectId} AND record_key = ${change.key}`;
          } else {
            yield* sql`DELETE FROM plugin_project_records WHERE plugin_id = ${pluginId} AND collection_id = ${collectionId} AND project_id = ${projectId}`;
          }
        }
        if (!isCurrent() || !(yield* owner.isCurrent))
          return yield* new FeatureProjectStorageError({ reason: "stale" });
        yield* sql`INSERT INTO plugin_project_commits
          (plugin_id, collection_id, project_id, owner_key, actor_session_id, mutation_id, command_id, request_hash, revision)
          VALUES (${pluginId}, ${collectionId}, ${projectId}, ${owner.key}, ${owner.sessionId ?? null}, ${request.mutationId}, ${owner.commandId}, ${requestHash}, ${revision})`;
        // The owner may have ended during the INSERT. Once claimed, its end waits for COMMIT.
        if (owner.claimCommit?.() === false)
          return yield* new FeatureProjectStorageError({ reason: "stale" });
        return {
          result: Object.freeze({ revision, replayed: false }),
          publish: publish(projectId, collectionId),
        };
      });
      /** Commits for one attempt of a worker or task, which claims its COMMIT. */
      const commitOwned = (
        collectionId: string,
        request: FeatureProjectStorageCommit,
        attempt: Pick<ProjectStorageTask["Service"], "isCurrent" | "claimCommit">,
        receipt: { readonly key: string; readonly commandId: string },
      ) =>
        Effect.suspend(() => {
          let settle: (() => void) | undefined;
          return leaveOnInterrupt(
            sql
              .withTransaction(
                commitPrepared(collectionId, request, {
                  ...receipt,
                  isCurrent: attempt.isCurrent,
                  claimCommit: () => (settle = attempt.claimCommit()) !== undefined,
                }),
              )
              .pipe(
                Effect.tap((committed) => committed.publish),
                Effect.map((committed) => committed.result),
                Effect.ensuring(Effect.sync(() => settle?.())),
              ),
            undefined,
            // Once claimed, the detached attempt must publish if COMMIT lands.
            () => settle === undefined,
          ).pipe(Effect.mapError(normalizeError));
        });
      const commit = Effect.fn("FeatureProjectStorage.commit")(function* (
        collectionId: string,
        input: FeatureProjectStorageCommit,
      ) {
        const request = yield* Effect.try({
          try: () => prepareWrite(collectionId, input),
          catch: (cause) =>
            isStorageError(cause)
              ? cause
              : new FeatureProjectStorageError({ reason: "invalid-record" }),
        });
        const invocation = yield* FeatureServiceInvocation;
        if ("workerId" in invocation.principal) {
          const access = yield* Effect.serviceOption(ProjectStorageWorker);
          if (
            Option.isNone(access) ||
            invocation.scope.type === "environment" ||
            access.value.workerId !== invocation.principal.workerId ||
            access.value.generation !== invocation.principal.generation ||
            access.value.projectId !== invocation.scope.projectId
          )
            return yield* new FeatureProjectStorageError({ reason: "read-only" });
          const worker = access.value;
          return yield* commitOwned(collectionId, request, worker, {
            key: canonicalJson(["worker", worker.workerId]),
            commandId: canonicalJson(["worker", worker.workerId, request.mutationId]),
          });
        }
        const access = yield* Effect.serviceOption(ProjectStorageTask);
        if (
          Option.isNone(access) ||
          !("taskId" in invocation.principal) ||
          invocation.scope.type === "environment" ||
          invocation.principal.taskId !== access.value.taskId ||
          invocation.principal.commandId !== access.value.commandId ||
          invocation.scope.projectId !== access.value.projectId
        )
          return yield* new FeatureProjectStorageError({ reason: "read-only" });
        const task = access.value;
        return yield* commitOwned(collectionId, request, task, {
          key: `task:${task.taskId}`,
          commandId: task.commandId,
        });
      });
      const compileWrites: ProjectStorageBinding["compileWrites"] = (writes, owner) => {
        if (new Set(writes.map((write) => write.collectionId)).size !== writes.length)
          throw new Error("A plan may mutate each project collection once.");
        const prepared = writes.map(({ collectionId, expectedRecord, ...input }) => {
          const request = prepareWrite(collectionId, input);
          const [change] = request.changes;
          if (
            expectedRecord &&
            (owner.source.type !== "task" ||
              request.changes.length !== 1 ||
              change.type !== "put" ||
              change.key !== expectedRecord.key)
          )
            throw new FeatureProjectStorageError({ reason: "invalid-input" });
          return {
            collectionId,
            request,
            expectedRecord: structuredClone(expectedRecord),
          };
        });
        const source = owner.source;
        return Effect.forEach(prepared, ({ collectionId, request, expectedRecord }) =>
          commitPrepared(
            collectionId,
            request,
            {
              key:
                source.type === "command"
                  ? canonicalJson(["command", source.domainId, owner.commandId])
                  : `task:${source.taskId}`,
              commandId: owner.commandId,
              ...(source.type === "command" ? { sessionId: source.sessionId } : {}),
              isCurrent: Effect.sync(owner.isCurrent),
            },
            expectedRecord,
          ),
        ).pipe(
          Effect.map((writes) =>
            Effect.forEach(writes, (write) => write.publish, { discard: true }),
          ),
          Effect.provideService(FeatureServiceInvocation, {
            scope: storageScope(owner.scope),
            principal:
              source.type === "command"
                ? { sessionId: source.sessionId }
                : { taskId: source.taskId, commandId: owner.commandId },
            pluginId,
            consumerPluginId: pluginId,
          }),
          Effect.mapError(normalizeError),
        );
      };
      return Object.freeze({
        reader: FeatureProjectStorage.of({ read, list, scan }),
        writer: FeatureProjectStorageWriter.of({ commit }),
        compileWrites,
        watchRevision,
      });
    },
  });
});

export const layer = Layer.effect(FeatureProjectStorageStore, make);
