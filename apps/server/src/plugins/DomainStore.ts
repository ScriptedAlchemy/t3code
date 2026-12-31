// oxlint-disable-next-line effecttsgo/node-builtin-import -- Receipt fingerprints use a synchronous digest of canonical command identity.
import * as NodeCrypto from "node:crypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_SUBSCRIPTION_MAX_BYTES,
  PLUGIN_SUBSCRIPTION_MAX_EVENTS,
  PluginOperationJson,
  PluginOperationScope,
  PluginInvocationScope,
  type PluginReadScope,
} from "@t3tools/contracts/plugins";
import {
  FeatureDomainDeclaration,
  FeatureDomainEvent,
  FeatureDomainIdentifier,
  FeatureDomainPlan,
  FeatureDomainSnapshot,
  FeatureTaskDeclaration,
  validateFeatureDomainImplementation,
  type FeatureTaskSourceReference,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import { FeatureStateJson } from "@t3tools/plugin-api/feature-state";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { answersFromReceipt } from "./commandRules.ts";
import { bumpDomainCoreRevision } from "../persistence/DomainCoreRevision.ts";
import { collectionOwner } from "./FeatureProjectStorageStore.ts";

export class DomainError extends Schema.TaggedError<
  DomainError,
  { readonly brand: unique symbol }
>()("DomainError", {
  operation: Schema.String,
  reason: Schema.Literals([
    "unavailable",
    "invalid-input",
    "invalid-scope",
    "conflict",
    "command-conflict",
    "incompatible",
    "refused",
    "erased",
    "storage",
    "stale",
    "internal",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export const DomainIdentity = Schema.Struct({
  pluginId: FeatureDomainIdentifier,
  domainId: FeatureDomainIdentifier,
  scope: PluginOperationScope,
});
export type DomainIdentity = typeof DomainIdentity.Type;

export const DomainReceipt = Schema.Struct({
  ...DomainIdentity.fields,
  /** Names no thread for a project command, and no project either for an environment one. */
  scope: PluginInvocationScope,
  commandId: Schema.String,
  sessionId: Schema.optionalKey(Schema.String),
  callerVersion: Schema.optionalKey(Schema.Literal(2)),
  commandName: Schema.String,
  commandVersion: Schema.String,
  fingerprint: Schema.String,
  value: PluginOperationJson,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  coreSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  erased: Schema.optionalKey(Schema.Literal(true)),
});
export type DomainReceipt = typeof DomainReceipt.Type;

export const DomainObservation = Schema.Struct({
  ...DomainIdentity.fields,
  cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  eventId: Schema.String,
  commandId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  coreSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  occurredAt: Schema.String,
  event: FeatureDomainEvent,
});
export type DomainObservation = typeof DomainObservation.Type;

export interface CoreRevision {
  readonly threadId: ThreadId;
  readonly revision: number;
}

export interface ProjectStorageRevision {
  readonly collectionId: string;
  readonly revision: number;
}

export interface CommandScopeFence {
  readonly projectRoot: string;
  readonly projectCreatedAt: string;
  readonly projectUpdatedAt: string;
  readonly projectArchivedAt: string | null;
  readonly projectSequence: number;
  /** The thread fields are null, or 0, for a project command. */
  readonly threadCreatedAt: string | null;
  readonly threadArchivedAt: string | null;
  readonly threadRevision: number;
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

export interface DomainFeedPosition {
  readonly position: number;
  readonly revision: number;
  readonly coreRevision: number;
}

export interface DomainFeedRead {
  readonly snapshot: FeatureDomainSnapshot;
  readonly position: number;
  readonly coreRevision: number;
  readonly events: ReadonlyArray<DomainObservation>;
  readonly resync?: "expired" | "overflow" | "invalid-cursor";
}

export interface DerivedStateReset {
  readonly domainId: string;
  readonly revisionPath: ReadonlyArray<string>;
  readonly revision: number;
  readonly stateVersion: number;
  readonly initialState: FeatureStateJson;
}

export interface DomainWrite extends Omit<DomainIdentity, "scope"> {
  readonly scope: PluginInvocationScope;
  readonly resets?: ReadonlyArray<DerivedStateReset>;
  readonly commandId: string;
  readonly sessionId?: string;
  readonly commandName: string;
  readonly commandVersion: string;
  /** Canonical identity in the legacy format, used transiently to match older receipts. */
  readonly fingerprint: string;
  readonly stateVersion: number;
  readonly expectedRevision: number;
  readonly coreRevisions: ReadonlyArray<CoreRevision>;
  readonly projectStorageRevisions?: ReadonlyArray<ProjectStorageRevision>;
  readonly commandScopeFence?: CommandScopeFence;
  readonly allowThreadAdvance?: boolean;
  readonly sources?: ReadonlyArray<FeatureTaskSourceReference>;
  readonly logicalTime: string;
  readonly eventIds: ReadonlyArray<string>;
  readonly plan: FeatureDomainPlan;
}

type CommandReceiptIdentity = Pick<
  DomainWrite,
  | "pluginId"
  | "domainId"
  | "scope"
  | "commandId"
  | "commandName"
  | "commandVersion"
  | "fingerprint"
  | "sessionId"
> & { readonly legacyCommandId?: (sessionId: string) => string };

export class DomainStore extends Context.Service<
  DomainStore,
  {
    readonly install: (
      pluginId: string,
      declaration: FeatureDomainDeclaration,
    ) => Effect.Effect<void, DomainError>;
    readonly inspect: (
      identity: DomainIdentity,
    ) => Effect.Effect<FeatureDomainSnapshot | null, DomainError>;
    /** Pure migrations run before the caller enters its read or command transaction. */
    readonly prepare: (
      identity: DomainIdentity,
      domain: FeatureDomainImplementation,
      isCurrent?: () => boolean,
    ) => Effect.Effect<void, DomainError>;
    readonly snapshot: (
      identity: DomainIdentity,
      domain: FeatureDomainImplementation,
    ) => Effect.Effect<FeatureDomainSnapshot, DomainError>;
    readonly receipt: (
      pluginId: string,
      domainId: string,
      commandId: string,
    ) => Effect.Effect<DomainReceipt | null, DomainError>;
    readonly replayReceipt: (
      identity: CommandReceiptIdentity,
    ) => Effect.Effect<DomainReceipt | null, DomainError>;
    readonly readCommitted: (
      input: DomainIdentity & { readonly afterCursor?: number; readonly limit?: number },
    ) => Effect.Effect<ReadonlyArray<DomainObservation>, DomainError>;
    readonly readFeed: (
      identity: DomainIdentity,
      domain: FeatureDomainImplementation,
      after?: DomainFeedPosition,
    ) => Effect.Effect<DomainFeedRead, DomainError>;
    readonly watchTaskSources: (
      claim: DomainIdentity & { readonly sources?: ReadonlyArray<FeatureTaskSourceReference> },
    ) => Effect.Effect<Deferred.Deferred<void>, never, Scope.Scope>;
    readonly watchChanges: (
      identity: DomainIdentity,
    ) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
    readonly coreRevisions: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<CoreRevision>, DomainError>;
    readonly readCommandScopeFence: (
      scope: PluginReadScope,
      mode?: "active" | "include-archived",
    ) => Effect.Effect<CommandScopeFence, DomainError>;
    readonly bumpCoreRevisions: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<void, DomainError>;
    readonly check: (write: DomainWrite) => Effect.Effect<DomainReceipt | null, DomainError>;
    readonly assertTaskSources: (
      identity: DomainIdentity,
      sources: ReadonlyArray<FeatureTaskSourceReference>,
    ) => Effect.Effect<void, DomainError>;
    readonly persist: (
      write: DomainWrite,
      coreSequence: number,
    ) => Effect.Effect<DomainReceipt, DomainError>;
    readonly cancelOwnedWork: (
      write: DomainWrite,
      completingTaskId?: string,
    ) => Effect.Effect<ReadonlyArray<string>, DomainError>;
    readonly cancelThreadWork: (
      threadId: ThreadId,
      options?: { readonly deleted?: boolean },
    ) => Effect.Effect<ReadonlyArray<string>, DomainError>;
  }
>()("t3/plugins/DomainStore") {}

const isDomainError = Schema.is(DomainError);
const storageError = (operation: string) => (cause: unknown) =>
  isDomainError(cause) ? cause : new DomainError({ operation, reason: "storage", cause });
const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(FeatureDomainSnapshot));
const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(FeatureDomainSnapshot));
const encodeReceipt = Schema.encodeSync(Schema.fromJsonString(DomainReceipt));
const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(DomainReceipt));
const encodeObservation = Schema.encodeSync(Schema.fromJsonString(DomainObservation));
const decodeObservation = Schema.decodeUnknownEffect(Schema.fromJsonString(DomainObservation));
const encodeTask = Schema.encodeSync(Schema.fromJsonString(FeatureTaskDeclaration));
const decodeMigrationJson = Schema.decodeUnknownSync(FeatureStateJson);
const encodeStateJson = Schema.encodeSync(Schema.fromJsonString(FeatureStateJson));
const copyMigrationJson = Schema.decodeSync(Schema.fromJsonString(FeatureStateJson));
const compileMigrationState = (domain: FeatureDomainImplementation) => {
  validateFeatureDomainImplementation(domain, domain.declaration);
  return Schema.decodeUnknownSync(domain.state);
};
const migrationStateCodecs = new WeakMap<
  FeatureDomainImplementation,
  ReturnType<typeof compileMigrationState>
>();
function freezeMigrationJson(value: FeatureStateJson): FeatureStateJson {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeMigrationJson(child);
    Object.freeze(value);
  }
  return value;
}
const sameScope = (left: PluginInvocationScope, right: PluginInvocationScope) =>
  left.environmentId === right.environmentId &&
  left.projectId === right.projectId &&
  left.threadId === right.threadId;

const commandOwner = Schema.fromJsonString(
  Schema.Tuple([Schema.Literal("command"), Schema.String, Schema.String]),
);
const decodeCommandOwner = Schema.decodeUnknownOption(commandOwner);
const encodeCommandOwner = Schema.encodeEffect(commandOwner);

const fingerprintPrefix = "sha256:";
const receiptDigest = (receipt: DomainReceipt) =>
  receipt.fingerprint.startsWith(fingerprintPrefix)
    ? receipt.fingerprint
    : digestCommandIdentity(receipt);
/** The aggregate a write changes. Only a thread command has one. */
const aggregateOf = (write: DomainWrite): DomainIdentity | undefined =>
  write.scope.type === "project" || write.scope.type === "environment"
    ? undefined
    : { ...write, scope: write.scope };
function digestCommandIdentity(identity: CommandReceiptIdentity): string {
  const { pluginId, domainId, scope, commandId, commandName, commandVersion, fingerprint } =
    identity;
  const canonical = JSON.stringify([
    pluginId,
    domainId,
    scope.environmentId,
    scope.projectId,
    scope.threadId,
    commandId,
    commandName,
    commandVersion,
    fingerprint,
  ]);
  return `${fingerprintPrefix}v1:${NodeCrypto.createHash("sha256").update(canonical).digest("hex")}`;
}

export const layer: Layer.Layer<DomainStore, never, SqlClient.SqlClient> = Layer.effect(
  DomainStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const watches = new Map<
      string,
      { readonly threadId: ThreadId; readonly queues: Set<Queue.Queue<void>> }
    >();
    const taskWatches = new Map<string, Set<Deferred.Deferred<void>>>();
    const watchKey = ({ pluginId, domainId, scope }: DomainIdentity) =>
      JSON.stringify([pluginId, domainId, scope.environmentId, scope.projectId, scope.threadId]);
    // Wakeups coalesce; consumers recover every durable observation from the journal.
    const notify = Effect.fnUntraced(function* (identity: DomainIdentity) {
      yield* Effect.sync(() => {
        const key = watchKey(identity);
        for (const changed of taskWatches.get(key) ?? []) Deferred.doneUnsafe(changed, Effect.void);
        for (const queue of watches.get(key)?.queues ?? []) Queue.offerUnsafe(queue, undefined);
      });
    });
    const notifyThreads = Effect.fnUntraced(function* (threadIds: ReadonlySet<ThreadId>) {
      yield* Effect.sync(() => {
        for (const watch of watches.values()) {
          if (!threadIds.has(watch.threadId)) continue;
          for (const queue of watch.queues) Queue.offerUnsafe(queue, undefined);
        }
      });
    });
    const receipt: DomainStore["Service"]["receipt"] = Effect.fn("DomainStore.receipt")(
      function* (pluginId, domainId, commandId) {
        const rows = yield* sql<{ receipt_json: string }>`
          SELECT receipt_json FROM plugin_domain_commands
          WHERE plugin_id = ${pluginId} AND domain_id = ${domainId} AND command_id = ${commandId}
        `;
        if (rows[0] === undefined) return null;
        const saved = yield* decodeReceipt(rows[0].receipt_json);
        if (
          saved.pluginId !== pluginId ||
          saved.domainId !== domainId ||
          saved.commandId !== commandId
        )
          return yield* new DomainError({ operation: "receipt", reason: "incompatible" });
        return saved;
      },
      Effect.mapError(storageError("receipt")),
    );
    const domainKey = (plugin: string, domain: string) => JSON.stringify([plugin, domain]);
    // Only older hosts issued these receipts. Bound the compatibility lookup to that fixed
    // history so a busy plugin does not rescan every new command on each retry miss.
    const legacyCommands = yield* Effect.cached(
      sql<{ plugin_id: string; domain_id: string; command_id: string; session: string }>`
        SELECT plugin_id, domain_id, command_id, json_extract(receipt_json, '$.sessionId') AS session
        FROM plugin_domain_commands
        WHERE command_id GLOB 'feature-*' AND json_valid(receipt_json)
          AND json_extract(receipt_json, '$.callerVersion') IS NULL
          AND json_type(receipt_json, '$.sessionId') = 'text'
      `.pipe(
        Effect.map((rows) => {
          const byDomain = new Map<string, Map<string, Set<string>>>();
          for (const row of rows) {
            const key = domainKey(row.plugin_id, row.domain_id);
            const sessions = byDomain.get(key) ?? new Map<string, Set<string>>();
            const commands = sessions.get(row.session) ?? new Set<string>();
            commands.add(row.command_id);
            sessions.set(row.session, commands);
            byDomain.set(key, sessions);
          }
          return byDomain;
        }),
      ),
    );
    const replayReceipt: DomainStore["Service"]["replayReceipt"] = Effect.fn(
      "DomainStore.replayReceipt",
    )(
      function* (identity) {
        const previous = yield* receipt(identity.pluginId, identity.domainId, identity.commandId);
        if (previous === null) {
          if (identity.legacyCommandId !== undefined) {
            const key = domainKey(identity.pluginId, identity.domainId);
            const sessions = (yield* legacyCommands).get(key);
            for (const [session, commands] of sessions ?? []) {
              const id = identity.legacyCommandId(session);
              if (!commands.has(id)) continue;
              const old = yield* receipt(identity.pluginId, identity.domainId, id);
              // The old session does not prove which thread called the tool. Neither disclose
              // its result nor repeat its effects, even if the retry changed the input.
              if (
                old &&
                old.callerVersion === undefined &&
                old.sessionId === session &&
                sameScope(old.scope, identity.scope)
              )
                return yield* new DomainError({
                  operation: "replay-receipt",
                  reason: "command-conflict",
                });
            }
          }
          return null;
        }
        const expected = previous.fingerprint.startsWith(fingerprintPrefix)
          ? digestCommandIdentity(identity)
          : identity.fingerprint;
        if (
          !sameScope(previous.scope, identity.scope) ||
          previous.commandName !== identity.commandName ||
          previous.commandVersion !== identity.commandVersion ||
          previous.fingerprint !== expected ||
          (previous.sessionId !== undefined && previous.sessionId !== identity.sessionId)
        ) {
          return yield* new DomainError({
            operation: "replay-receipt",
            reason: "command-conflict",
          });
        }
        if (previous.sessionId === undefined && identity.sessionId !== undefined) {
          // Older command receipts omitted the session. Only their atomic collection commits can prove it.
          const owners = yield* sql<{ actor_session_id: string | null }>`
            SELECT DISTINCT actor_session_id FROM plugin_project_commits
            WHERE plugin_id = ${identity.pluginId} AND project_id = ${collectionOwner(identity.scope)}
              AND owner_key = ${yield* encodeCommandOwner(["command", identity.domainId, identity.commandId])}
              AND command_id = ${identity.commandId} LIMIT 2
          `;
          if (owners.length !== 1 || owners[0]?.actor_session_id !== identity.sessionId)
            return yield* new DomainError({
              operation: "replay-receipt",
              reason: "command-conflict",
            });
        }
        if (previous.erased === true)
          return yield* new DomainError({ operation: "replay-receipt", reason: "erased" });
        return previous;
      },
      (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
      Effect.mapError(storageError("replay-receipt")),
    );
    const inspect: DomainStore["Service"]["inspect"] = Effect.fn("DomainStore.inspect")(
      function* (identity) {
        const rows = yield* sql<{ snapshot_json: string }>`
          SELECT snapshot_json FROM plugin_domain_aggregates
          WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId}
            AND thread_id = ${identity.scope.threadId}
        `;
        if (rows[0] === undefined) return null;
        const snapshot = yield* decodeSnapshot(rows[0].snapshot_json);
        if (!sameScope(snapshot.scope, identity.scope)) {
          return yield* new DomainError({ operation: "inspect", reason: "invalid-scope" });
        }
        const relations = yield* sql<{ local_id: string; target_thread_id: string }>`
          SELECT local_id, target_thread_id FROM plugin_domain_relations
          WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId}
            AND thread_id = ${identity.scope.threadId} AND status = 'active'
          ORDER BY local_id
        `;
        return {
          ...snapshot,
          relations: relations.map((row) => ({
            localId: row.local_id,
            targetThreadId: ThreadId.make(row.target_thread_id),
          })),
        };
      },
      (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
      Effect.mapError(storageError("inspect")),
    );
    const coreRevisions: DomainStore["Service"]["coreRevisions"] = Effect.fn(
      "DomainStore.coreRevisions",
    )(
      function* (threadIds) {
        const ids = [...new Set(threadIds)].sort();
        if (ids.length === 0) return [];
        const rows = yield* sql<{ thread_id: string; revision: number }>`
          SELECT thread_id, revision FROM plugin_domain_core_revisions WHERE thread_id IN ${sql.in(ids)}
        `;
        const found = new Map(rows.map((row) => [row.thread_id, row.revision]));
        return ids.map((threadId) => ({ threadId, revision: found.get(threadId) ?? 0 }));
      },
      Effect.mapError(storageError("core-revisions")),
    );
    const readCommandScopeFence: DomainStore["Service"]["readCommandScopeFence"] = Effect.fn(
      "DomainStore.readCommandScopeFence",
    )(
      function* (scope, mode = "active") {
        const project = scope.type === "project";
        // Project events are independent of the thread revision and can share a timestamp.
        const [fence] = yield* sql<CommandScopeFence>`
        SELECT project.workspace_root AS "projectRoot", project.created_at AS "projectCreatedAt",
          project.updated_at AS "projectUpdatedAt", project.archived_at AS "projectArchivedAt",
          ${project ? sql`NULL` : sql`thread.archived_at`} AS "threadArchivedAt",
          COALESCE((SELECT MAX(sequence) FROM orchestration_events
            WHERE aggregate_kind = 'project' AND stream_id = project.project_id), 0) AS "projectSequence",
          ${
            project
              ? sql`NULL AS "threadCreatedAt", 0 AS "threadRevision", NULL AS branch,
          NULL AS "worktreePath"
        FROM projection_projects AS project
        WHERE project.project_id = ${scope.projectId}`
              : sql`thread.created_at AS "threadCreatedAt", COALESCE(core.revision, 0) AS "threadRevision",
          json_extract(thread.payload_json, '$.branch') AS branch,
          json_extract(thread.payload_json, '$.worktreePath') AS "worktreePath"
        FROM projection_projects AS project
        JOIN orchestration_v2_projection_threads AS thread ON thread.project_id = project.project_id
        LEFT JOIN plugin_domain_core_revisions AS core ON core.thread_id = thread.thread_id
        WHERE project.project_id = ${scope.projectId} AND thread.thread_id = ${scope.threadId}
          AND thread.deleted_at IS NULL`
          } AND project.deleted_at IS NULL
      `;
        // Maintenance tasks can run on archived scopes. An archive transition during
        // execution must still invalidate their read set.
        if (
          fence === undefined ||
          (mode === "active" &&
            (fence.projectArchivedAt !== null || fence.threadArchivedAt !== null))
        )
          return yield* new DomainError({ operation: "command-scope", reason: "unavailable" });
        return fence;
      },
      NodeSqliteClient.readOnly,
      Effect.mapError(storageError("command-scope")),
    );
    const resetDerivedState = Effect.fn("DomainStore.resetDerivedState")(function* (
      write: DomainWrite,
      reset: DerivedStateReset,
    ) {
      // Only a project's records are cited by a thread's derived state.
      const { projectId } = write.scope;
      if (projectId === undefined) return;
      const scope = sql`plugin_id = ${write.pluginId} AND domain_id = ${reset.domainId}
        AND json_extract(snapshot_json, '$.scope.environmentId') = ${write.scope.environmentId}
        AND json_extract(snapshot_json, '$.scope.projectId') = ${projectId}`;
      const incompatible = yield* sql`
        SELECT 1 FROM plugin_domain_aggregates WHERE ${scope}
          AND (state_version != ${reset.stateVersion}
            OR json_extract(snapshot_json, '$.stateVersion') IS NOT state_version
            OR json_extract(snapshot_json, '$.revision') IS NOT revision
            OR json_extract(snapshot_json, '$.scope.threadId') IS NOT thread_id
            OR json_extract(snapshot_json, '$.pluginId') IS NOT plugin_id
            OR json_extract(snapshot_json, '$.domainId') IS NOT domain_id)
        LIMIT 1`;
      if (incompatible.length > 0)
        return yield* new DomainError({ operation: "reset-derived-state", reason: "incompatible" });
      const path = ["$", "state", ...reset.revisionPath].join(".");
      const changed = yield* sql<{ thread_id: string }>`
        UPDATE plugin_domain_aggregates
        SET snapshot_json = json_set(snapshot_json, '$.state', json(${encodeStateJson(reset.initialState)}),
                                     '$.revision', revision + 1),
            revision = revision + 1
        WHERE ${scope} AND json_type(snapshot_json, ${path}) = 'integer'
          AND json_extract(snapshot_json, ${path}) = ${reset.revision}
        RETURNING thread_id`;
      for (const row of changed) {
        yield* sql.afterCommit(
          notify({
            pluginId: write.pluginId,
            domainId: reset.domainId,
            scope: {
              environmentId: write.scope.environmentId,
              projectId,
              threadId: ThreadId.make(row.thread_id),
            },
          }),
        );
      }
    });
    const service: DomainStore["Service"] = {
      receipt,
      replayReceipt,
      inspect,
      coreRevisions,
      readCommandScopeFence,
      prepare: Effect.fn("DomainStore.prepare")(
        function* (identity, domain, isCurrent = () => true) {
          if (domain.declaration.migrations === undefined) return;
          if (identity.domainId !== domain.declaration.localId)
            return yield* new DomainError({ operation: "migrate", reason: "invalid-scope" });
          const decodeState = yield* Effect.try({
            try: () => {
              const existing = migrationStateCodecs.get(domain);
              if (existing !== undefined) return existing;
              const compiled = compileMigrationState(domain);
              migrationStateCodecs.set(domain, compiled);
              return compiled;
            },
            catch: (cause) =>
              new DomainError({ operation: "migrate", reason: "incompatible", cause }),
          });
          yield* service.install(identity.pluginId, domain.declaration);
          const history = sql.withTransaction(
            Effect.gen(function* () {
              const anchors = yield* sql<{
                state_version: number;
                migration_base_version: number | null;
              }>`
              SELECT state_version, migration_base_version FROM plugin_domain_aggregates
              WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId} AND thread_id = ${identity.scope.threadId}`;
              const rows = yield* sql<{
                migration_id: string;
                checksum: string;
                from_version: number;
                to_version: number;
              }>`
              SELECT migration_id, checksum, from_version, to_version FROM plugin_domain_migrations
              WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId}
                AND thread_id = ${identity.scope.threadId} ORDER BY to_version`;
              const anchor = anchors[0];
              if (
                anchor?.migration_base_version == null
                  ? rows.length !== 0
                  : rows.length !== anchor.state_version - anchor.migration_base_version
              )
                return yield* new DomainError({
                  operation: "migrate-history",
                  reason: "incompatible",
                });
              for (const [index, row] of rows.entries()) {
                const expected = domain.declaration.migrations?.find(
                  (step) => step.toVersion === row.to_version,
                );
                if (
                  expected === undefined ||
                  expected.id !== row.migration_id ||
                  expected.checksum !== row.checksum ||
                  expected.fromVersion !== row.from_version ||
                  row.from_version !== anchor!.migration_base_version! + index ||
                  row.to_version !== row.from_version + 1
                )
                  return yield* new DomainError({
                    operation: "migrate-history",
                    reason: "incompatible",
                  });
              }
              return rows;
            }),
          );
          for (let attempt = 0; attempt < 3; attempt++) {
            if (!isCurrent())
              return yield* new DomainError({ operation: "migrate", reason: "stale" });
            const receipts = yield* history;
            const original = yield* inspect(identity);
            if (original === null) {
              if (receipts.length !== 0)
                return yield* new DomainError({
                  operation: "migrate-history",
                  reason: "incompatible",
                });
              return;
            }
            if (
              original.stateVersion > domain.declaration.stateVersion ||
              receipts.some((receipt) => receipt.to_version > original.stateVersion)
            )
              return yield* new DomainError({ operation: "migrate", reason: "incompatible" });
            if (original.stateVersion === domain.declaration.stateVersion) return;
            const steps = (domain.migrations ?? []).filter(
              (step) => step.fromVersion >= original.stateVersion,
            );
            // Remote callbacks are synchronous, receive frozen copies, and run before the write transaction.
            const state = yield* Effect.try({
              try: () => {
                let value = copyMigrationJson(encodeStateJson(original.state));
                let version = original.stateVersion;
                for (const step of steps) {
                  if (step.fromVersion !== version)
                    throw new Error("Missing mutable domain migration.");
                  const converted = step.migrate(freezeMigrationJson(value));
                  if (!Result.isResult(converted) || Result.isFailure(converted))
                    throw new Error("Mutable domain migration refused.");
                  value = decodeMigrationJson(converted.success);
                  version = step.toVersion;
                }
                if (version !== domain.declaration.stateVersion)
                  throw new Error("Incomplete mutable domain migration.");
                decodeState(value);
                return freezeMigrationJson(copyMigrationJson(encodeStateJson(value)));
              },
              catch: (cause) =>
                new DomainError({ operation: "migrate", reason: "incompatible", cause }),
            });
            const committed = yield* sql.withTransaction(
              Effect.gen(function* () {
                if (!isCurrent())
                  return yield* new DomainError({ operation: "migrate", reason: "stale" });
                yield* history;
                const current = yield* inspect(identity);
                if (
                  current === null ||
                  current.stateVersion !== original.stateVersion ||
                  current.revision !== original.revision
                )
                  return false;
                const owner = yield* sql`SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${identity.scope.threadId} AND project_id = ${identity.scope.projectId} AND deleted_at IS NULL`;
                if (owner.length === 0)
                  return yield* new DomainError({ operation: "migrate", reason: "invalid-scope" });
                if (!isCurrent())
                  return yield* new DomainError({ operation: "migrate", reason: "stale" });
                const next = {
                  ...original,
                  state,
                  stateVersion: domain.declaration.stateVersion,
                  revision: original.revision + 1,
                  relations: [],
                };
                yield* sql`UPDATE plugin_domain_aggregates SET state_version = ${next.stateVersion},
                migration_base_version = COALESCE(migration_base_version, ${original.stateVersion}),
                revision = ${next.revision}, snapshot_json = ${encodeSnapshot(next)}
                WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId} AND thread_id = ${identity.scope.threadId}`;
                for (const step of steps)
                  yield* sql`INSERT INTO plugin_domain_migrations
                (plugin_id, domain_id, thread_id, migration_id, checksum, from_version, to_version, source_revision, target_revision)
                VALUES (${identity.pluginId}, ${identity.domainId}, ${identity.scope.threadId}, ${step.id}, ${step.checksum},
                  ${step.fromVersion}, ${step.toVersion}, ${original.revision}, ${next.revision})`;
                if (!isCurrent())
                  return yield* new DomainError({ operation: "migrate", reason: "stale" });
                yield* sql.afterCommit(notify(identity));
                return true;
              }),
            );
            if (committed) return;
          }
          return yield* new DomainError({ operation: "migrate", reason: "conflict" });
        },
        Effect.mapError(storageError("migrate")),
      ),
      assertTaskSources: Effect.fn("DomainStore.assertTaskSources")(
        function* (identity, sources) {
          for (const source of sources) {
            const current = yield* inspect({ ...identity, domainId: source.domainId });
            if (
              current === null ||
              current.stateVersion !== source.stateVersion ||
              current.revision !== source.revision
            )
              return yield* new DomainError({ operation: "task-sources", reason: "stale" });
          }
        },
        Effect.mapError(storageError("task-sources")),
      ),
      watchTaskSources: Effect.fn("DomainStore.watchTaskSources")(function* (claim) {
        const keys = new Set([watchKey(claim)]);
        for (const { domainId } of claim.sources ?? []) keys.add(watchKey({ ...claim, domainId }));
        return yield* Effect.acquireRelease(
          Effect.sync(() => {
            const changed = Deferred.makeUnsafe<void>();
            for (const key of keys) {
              const listeners = taskWatches.get(key) ?? new Set<Deferred.Deferred<void>>();
              listeners.add(changed);
              taskWatches.set(key, listeners);
            }
            return changed;
          }),
          (changed) =>
            Effect.sync(() => {
              for (const key of keys) {
                const listeners = taskWatches.get(key);
                listeners?.delete(changed);
                if (listeners?.size === 0) taskWatches.delete(key);
              }
            }),
        );
      }),
      watchChanges: Effect.fn("DomainStore.watchChanges")(function* (identity) {
        const key = watchKey(identity);
        const queue = yield* Queue.sliding<void>(1);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const watch = watches.get(key) ?? {
              threadId: identity.scope.threadId,
              queues: new Set(),
            };
            watch.queues.add(queue);
            watches.set(key, watch);
            return watch;
          }),
          (watch) =>
            Effect.sync(() => {
              watch.queues.delete(queue);
              if (watch.queues.size === 0 && watches.get(key) === watch) watches.delete(key);
            }).pipe(Effect.andThen(Queue.shutdown(queue))),
        );
        return Queue.take(queue);
      }),
      install: Effect.fn("DomainStore.install")(
        function* (pluginId, declaration) {
          yield* sql`
            INSERT INTO plugin_domain_namespaces (plugin_id, domain_id)
            VALUES (${pluginId}, ${declaration.localId}) ON CONFLICT DO NOTHING
          `;
          for (const task of declaration.tasks) {
            const encoded = encodeTask(task);
            const current = yield* sql<{ definition_json: string }>`
              SELECT definition_json FROM plugin_domain_task_definitions
              WHERE plugin_id = ${pluginId} AND domain_id = ${declaration.localId}
                AND task_kind = ${task.localId} AND task_version = ${task.version}
            `;
            if (current[0] !== undefined && current[0].definition_json !== encoded) {
              return yield* new DomainError({ operation: "install", reason: "incompatible" });
            }
            yield* sql`
              INSERT INTO plugin_domain_task_definitions
                (plugin_id, domain_id, task_kind, task_version, definition_json)
              VALUES (${pluginId}, ${declaration.localId}, ${task.localId}, ${task.version}, ${encoded})
              ON CONFLICT DO NOTHING
            `;
          }
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError("install")),
      ),
      snapshot: Effect.fn("DomainStore.snapshot")(
        function* (identity, domain) {
          const existing = yield* inspect(identity);
          if (existing !== null) {
            if (existing.stateVersion !== domain.declaration.stateVersion) {
              return yield* new DomainError({ operation: "snapshot", reason: "incompatible" });
            }
            return existing;
          }
          return {
            ...identity,
            stateVersion: domain.declaration.stateVersion,
            revision: 0,
            state: domain.initialState,
            relations: [],
          };
        },
        Effect.mapError(storageError("snapshot")),
      ),
      readCommitted: Effect.fn("DomainStore.readCommitted")(
        function* (input) {
          const rows = yield* sql<{ cursor: number; observation_json: string }>`
            SELECT cursor, observation_json FROM plugin_domain_events
            WHERE plugin_id = ${input.pluginId} AND domain_id = ${input.domainId}
              AND thread_id = ${input.scope.threadId} AND cursor > ${input.afterCursor ?? 0}
            ORDER BY cursor LIMIT ${Math.min(100, Math.max(1, input.limit ?? 50))}
          `;
          return yield* Effect.forEach(rows, (row) =>
            decodeObservation(row.observation_json).pipe(
              Effect.flatMap((event) =>
                sameScope(event.scope, input.scope)
                  ? Effect.succeed({ ...event, cursor: row.cursor })
                  : Effect.fail(
                      new DomainError({ operation: "read-committed", reason: "invalid-scope" }),
                    ),
              ),
            ),
          );
        },
        Effect.mapError(storageError("read-committed")),
      ),
      readFeed: Effect.fn("DomainStore.readFeed")(
        function* (identity, domain, after) {
          const snapshot = yield* service.snapshot(identity, domain);
          const bounds = yield* sql<{ position: number }>`
            SELECT COALESCE(MAX(cursor), 0) AS position FROM plugin_domain_events
            WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId}
              AND thread_id = ${identity.scope.threadId}
          `;
          const position = bounds[0]?.position ?? 0;
          const coreRevision = (yield* coreRevisions([identity.scope.threadId]))[0]?.revision ?? 0;
          const base = { snapshot, position, coreRevision, events: [] };
          if (after === undefined) return base;
          if (
            after.position > position ||
            after.revision > snapshot.revision ||
            after.coreRevision > coreRevision
          )
            return { ...base, resync: "invalid-cursor" as const };
          if (after.position !== 0) {
            const anchors = yield* sql<{ cursor: number }>`
              SELECT cursor FROM plugin_domain_events
              WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId}
                AND thread_id = ${identity.scope.threadId} AND cursor = ${after.position}
            `;
            if (anchors.length === 0) return { ...base, resync: "expired" as const };
          }
          // Bound the replay by bytes inside SQLite so an oversized catch-up never leaves the
          // database only to be refused; one row past either bound marks the overflow.
          const rows = yield* sql<{
            cursor: number;
            observation_json: string | null;
            overflow: number;
          }>`
            WITH replay AS (
              SELECT cursor, observation_json,
                SUM(length(CAST(observation_json AS BLOB))) OVER (ORDER BY cursor) AS bytes
              FROM plugin_domain_events
              WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId}
                AND thread_id = ${identity.scope.threadId} AND cursor > ${after.position}
              ORDER BY cursor LIMIT ${PLUGIN_SUBSCRIPTION_MAX_EVENTS + 1}
            )
            SELECT cursor,
              CASE WHEN bytes <= ${PLUGIN_SUBSCRIPTION_MAX_BYTES} THEN observation_json END AS observation_json,
              bytes > ${PLUGIN_SUBSCRIPTION_MAX_BYTES} AS overflow
            FROM replay WHERE bytes <= ${PLUGIN_SUBSCRIPTION_MAX_BYTES} OR cursor = (
              SELECT MIN(cursor) FROM replay WHERE bytes > ${PLUGIN_SUBSCRIPTION_MAX_BYTES}
            )
          `;
          if (
            rows.some((row) => row.overflow === 1) ||
            rows.length > PLUGIN_SUBSCRIPTION_MAX_EVENTS
          )
            return { ...base, resync: "overflow" as const };
          const events = yield* Effect.forEach(
            rows.flatMap((row) =>
              row.observation_json === null
                ? []
                : [{ cursor: row.cursor, observation_json: row.observation_json }],
            ),
            (row) =>
              decodeObservation(row.observation_json).pipe(
                Effect.flatMap((event) =>
                  sameScope(event.scope, identity.scope)
                    ? Effect.succeed({ ...event, cursor: row.cursor })
                    : Effect.fail(
                        new DomainError({ operation: "read-feed", reason: "invalid-scope" }),
                      ),
                ),
              ),
          );
          return { ...base, events };
        },
        (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
        Effect.mapError(storageError("read-feed")),
      ),
      bumpCoreRevisions: Effect.fn("DomainStore.bumpCoreRevisions")(
        function* (threadIds) {
          for (const threadId of new Set(threadIds)) {
            yield* bumpDomainCoreRevision(sql, threadId);
          }
        },
        Effect.mapError(storageError("bump-core-revisions")),
      ),
      check: Effect.fn("DomainStore.check")(
        function* (write) {
          const previous = yield* replayReceipt(write);
          if (answersFromReceipt(previous)) return previous;
          // Source invalidation cancels a job. Check it before a coincident
          // scope change can send the same obsolete job back for retry.
          const aggregate = aggregateOf(write);
          if (aggregate !== undefined)
            yield* service.assertTaskSources(aggregate, write.sources ?? []);
          // Compare under the commit lock. An unrelated reply can advance the task's own
          // revision again between model delivery and settlement.
          if (write.commandScopeFence !== undefined && write.scope.type !== "environment") {
            const scope = yield* readCommandScopeFence(write.scope, "include-archived");
            const expected = write.allowThreadAdvance
              ? { ...write.commandScopeFence, threadRevision: scope.threadRevision }
              : write.commandScopeFence;
            if (!Equal.equals(expected, scope)) {
              return yield* new DomainError({ operation: "command-scope", reason: "unavailable" });
            }
          }
          const current = aggregate === undefined ? null : yield* inspect(aggregate);
          if (current !== null && current.stateVersion !== write.stateVersion) {
            return yield* new DomainError({ operation: "commit", reason: "incompatible" });
          }
          if ((current?.revision ?? 0) !== write.expectedRevision) {
            return yield* new DomainError({ operation: "commit", reason: "conflict" });
          }
          for (const { collectionId, revision } of write.projectStorageRevisions ?? []) {
            const [collection] = yield* sql<{ readonly revision: number }>`
              SELECT revision FROM plugin_project_collections
              WHERE plugin_id = ${write.pluginId} AND project_id = ${collectionOwner(write.scope)}
                AND collection_id = ${collectionId}
            `;
            if ((collection?.revision ?? 0) !== revision) {
              return yield* new DomainError({ operation: "commit", reason: "conflict" });
            }
          }
          const revisions = yield* coreRevisions(
            write.coreRevisions
              .filter(
                (entry) => !write.allowThreadAdvance || entry.threadId !== write.scope.threadId,
              )
              .map((entry) => entry.threadId),
          );
          if (
            revisions.some(
              (entry) =>
                !write.coreRevisions.some(
                  (expected) =>
                    expected.threadId === entry.threadId && expected.revision === entry.revision,
                ),
            )
          ) {
            return yield* new DomainError({ operation: "commit", reason: "conflict" });
          }
          return null;
        },
        Effect.mapError(storageError("check")),
      ),
      persist: Effect.fn("DomainStore.persist")(
        function* (write, coreSequence) {
          // A queue-only command still passed the snapshot and scope checks. Save its receipt
          // without invalidating a task already running against that same snapshot.
          const aggregate = write.plan.enqueueOnly ? undefined : aggregateOf(write);
          const revision =
            aggregate === undefined ? write.expectedRevision : write.expectedRevision + 1;
          for (const reset of write.resets ?? []) yield* resetDerivedState(write, reset);
          for (const intent of write.plan.intents) {
            if (intent.type === "relation.put" && aggregate !== undefined) {
              yield* sql`
                INSERT INTO plugin_domain_relations
                  (plugin_id, domain_id, thread_id, local_id, target_thread_id, status)
                VALUES (${write.pluginId}, ${write.domainId}, ${aggregate.scope.threadId},
                  ${intent.localId}, ${intent.targetThreadId}, 'active')
                ON CONFLICT (plugin_id, domain_id, thread_id, local_id) DO UPDATE SET
                  target_thread_id = excluded.target_thread_id, status = 'active'
              `;
            } else if (intent.type === "relation.remove" && aggregate !== undefined) {
              yield* sql`
                DELETE FROM plugin_domain_relations WHERE plugin_id = ${write.pluginId}
                  AND domain_id = ${write.domainId} AND thread_id = ${aggregate.scope.threadId}
                  AND local_id = ${intent.localId}
              `;
            } else if (intent.type === "receipt.erase") {
              const commits = yield* sql<{ owner_key: string; command_id: string }>`
                SELECT owner_key, command_id FROM plugin_project_commits WHERE plugin_id = ${write.pluginId}
                  AND collection_id = ${intent.collectionId}
                  AND project_id = ${collectionOwner(write.scope)}
                  AND revision = ${intent.revision}
              `;
              // Every committed collection revision has a receipt, even after its records are deleted.
              if (commits.length === 0)
                return yield* new DomainError({ operation: "persist", reason: "incompatible" });
              for (const commit of commits) {
                const owner = Option.getOrUndefined(decodeCommandOwner(commit.owner_key));
                if (owner === undefined) continue;
                const [, domainId, commandId] = owner;
                if (commandId !== commit.command_id) continue;
                const previous = yield* receipt(write.pluginId, domainId, commandId);
                if (
                  previous === null ||
                  previous.scope.environmentId !== write.scope.environmentId ||
                  previous.scope.projectId !== write.scope.projectId
                )
                  continue;
                const retained = intent.retainResultFor.some(
                  (command) =>
                    command.localId === previous.commandName &&
                    command.version === previous.commandVersion,
                );
                const erased: DomainReceipt = {
                  ...previous,
                  fingerprint: receiptDigest(previous),
                  ...(retained ? {} : { value: null, erased: true }),
                };
                yield* sql`
                  UPDATE plugin_domain_commands SET receipt_json = ${encodeReceipt(erased)}
                  WHERE plugin_id = ${write.pluginId} AND domain_id = ${previous.domainId}
                    AND command_id = ${previous.commandId}
                `;
              }
            }
          }
          if (aggregate !== undefined) {
            const snapshot: FeatureDomainSnapshot = {
              pluginId: write.pluginId,
              domainId: write.domainId,
              scope: aggregate.scope,
              stateVersion: write.stateVersion,
              revision,
              state: write.plan.state,
              relations: [],
            };
            yield* sql`
              INSERT INTO plugin_domain_aggregates
                (plugin_id, domain_id, thread_id, state_version, revision, snapshot_json)
              VALUES (${write.pluginId}, ${write.domainId}, ${aggregate.scope.threadId},
                ${write.stateVersion}, ${revision}, ${encodeSnapshot(snapshot)})
              ON CONFLICT (plugin_id, domain_id, thread_id) DO UPDATE SET
                revision = excluded.revision, snapshot_json = excluded.snapshot_json
            `;
            for (const [index, event] of write.plan.events.entries()) {
              const eventId = write.eventIds[index]!;
              const observation: DomainObservation = {
                pluginId: write.pluginId,
                domainId: write.domainId,
                scope: aggregate.scope,
                cursor: 0,
                eventId,
                commandId: write.commandId,
                revision,
                coreSequence,
                occurredAt: write.logicalTime,
                event,
              };
              yield* sql`
                INSERT INTO plugin_domain_events
                  (plugin_id, domain_id, thread_id, event_id, observation_json)
                VALUES (${write.pluginId}, ${write.domainId}, ${aggregate.scope.threadId},
                  ${eventId}, ${encodeObservation(observation)})
              `;
            }
          }
          const committed: DomainReceipt = {
            pluginId: write.pluginId,
            domainId: write.domainId,
            scope: write.scope,
            commandId: write.commandId,
            callerVersion: 2,
            ...(write.sessionId === undefined ? {} : { sessionId: write.sessionId }),
            commandName: write.commandName,
            commandVersion: write.commandVersion,
            fingerprint: digestCommandIdentity(write),
            value: write.plan.result,
            revision,
            coreSequence,
          };
          yield* sql`
            INSERT INTO plugin_domain_commands (plugin_id, domain_id, command_id, receipt_json)
            VALUES (${write.pluginId}, ${write.domainId}, ${write.commandId}, ${encodeReceipt(committed)})
          `;
          if (aggregate !== undefined) yield* sql.afterCommit(notify(aggregate));
          return committed;
        },
        Effect.mapError(storageError("persist")),
      ),
      cancelOwnedWork: Effect.fn("DomainStore.cancelOwnedWork")(
        function* (write, completingTaskId) {
          const ids: string[] = [];
          if (aggregateOf(write) === undefined) return ids;
          for (const intent of write.plan.intents) {
            if (intent.type !== "work.cancel") continue;
            const rows = yield* sql<{ effect_id: string }>`
              UPDATE orchestration_v2_effect_outbox SET status = 'cancelled', lease_owner = NULL,
                completed_at = ${write.logicalTime}, updated_at = ${write.logicalTime},
                last_error = 'Cancelled by an owned feature command.'
              WHERE effect_type = 'plugin.task' AND status IN ('pending', 'running')
                AND thread_id = ${write.scope.threadId}
                AND json_extract(payload_json, '$.pluginId') = ${write.pluginId}
                AND json_extract(payload_json, '$.domainId') = ${write.domainId}
                AND ${completingTaskId === undefined ? sql`1 = 1` : sql`effect_id != ${completingTaskId}`}
                AND ${intent.key === undefined ? sql`1 = 1` : sql`json_extract(payload_json, '$.task.key') = ${intent.key}`}
                AND ${intent.root === undefined ? sql`1 = 1` : sql`json_extract(payload_json, '$.task.cancellationRoot') = ${intent.root}`}
              RETURNING effect_id
            `;
            ids.push(...rows.map((row) => row.effect_id));
          }
          return ids;
        },
        Effect.mapError(storageError("cancel-owned-work")),
      ),
      cancelThreadWork: Effect.fn("DomainStore.cancelThreadWork")(
        function* (threadId, options) {
          const changed = yield* sql<{ thread_id: string }>`
            UPDATE plugin_domain_relations SET status = 'cancelled'
            WHERE status = 'active' AND (
              thread_id = ${threadId}
              ${options?.deleted === true ? sql`OR target_thread_id = ${threadId}` : sql``}
            ) RETURNING thread_id
          `;
          const affectedThreads = new Set([
            threadId,
            ...changed.map((row) => ThreadId.make(row.thread_id)),
          ]);
          yield* service.bumpCoreRevisions([...affectedThreads]);
          const rows = yield* sql<{ effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox SET status = 'cancelled', lease_owner = NULL,
              completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
              last_error = 'Cancelled by the host thread lifecycle.'
            WHERE thread_id = ${threadId} AND effect_type = 'plugin.task'
              AND status IN ('pending', 'running') RETURNING effect_id
          `;
          yield* sql.afterCommit(notifyThreads(affectedThreads));
          return rows.map((row) => row.effect_id);
        },
        Effect.mapError(storageError("cancel-thread-work")),
      ),
    };
    return DomainStore.of(service);
  }),
);
