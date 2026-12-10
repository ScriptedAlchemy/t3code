import { PluginOperationJson, PluginOperationScope, ThreadId } from "@t3tools/contracts";
import {
  FeatureDomainDeclaration,
  FeatureDomainEvent,
  FeatureDomainIdentifier,
  FeatureDomainPlan,
  FeatureDomainSnapshot,
  FeatureTaskDeclaration,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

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
  commandId: Schema.String,
  commandName: Schema.String,
  commandVersion: Schema.String,
  fingerprint: Schema.String,
  value: PluginOperationJson,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  coreSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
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

export interface DomainWrite extends DomainIdentity {
  readonly commandId: string;
  readonly commandName: string;
  readonly commandVersion: string;
  readonly fingerprint: string;
  readonly stateVersion: number;
  readonly expectedRevision: number;
  readonly coreRevisions: ReadonlyArray<CoreRevision>;
  readonly logicalTime: string;
  readonly eventIds: ReadonlyArray<string>;
  readonly plan: FeatureDomainPlan;
}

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
    readonly snapshot: (
      identity: DomainIdentity,
      domain: FeatureDomainImplementation,
    ) => Effect.Effect<FeatureDomainSnapshot, DomainError>;
    readonly receipt: (
      pluginId: string,
      domainId: string,
      commandId: string,
    ) => Effect.Effect<DomainReceipt | null, DomainError>;
    readonly readCommitted: (
      input: DomainIdentity & { readonly afterCursor?: number; readonly limit?: number },
    ) => Effect.Effect<ReadonlyArray<DomainObservation>, DomainError>;
    readonly coreRevisions: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<CoreRevision>, DomainError>;
    readonly bumpCoreRevisions: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<void, DomainError>;
    readonly check: (write: DomainWrite) => Effect.Effect<DomainReceipt | null, DomainError>;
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
const sameScope = (left: DomainIdentity["scope"], right: DomainIdentity["scope"]) =>
  left.environmentId === right.environmentId &&
  left.projectId === right.projectId &&
  left.threadId === right.threadId;

export const layer: Layer.Layer<DomainStore, never, SqlClient.SqlClient> = Layer.effect(
  DomainStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const receipt: DomainStore["Service"]["receipt"] = Effect.fn("DomainStore.receipt")(
      function* (pluginId, domainId, commandId) {
        const rows = yield* sql<{ receipt_json: string }>`
          SELECT receipt_json FROM plugin_domain_commands
          WHERE plugin_id = ${pluginId} AND domain_id = ${domainId} AND command_id = ${commandId}
        `;
        return rows[0] === undefined ? null : yield* decodeReceipt(rows[0].receipt_json);
      },
      Effect.mapError(storageError("receipt")),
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
    const service: DomainStore["Service"] = {
      receipt,
      inspect,
      coreRevisions,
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
      bumpCoreRevisions: Effect.fn("DomainStore.bumpCoreRevisions")(
        function* (threadIds) {
          for (const threadId of new Set(threadIds)) {
            yield* sql`
              INSERT INTO plugin_domain_core_revisions (thread_id, revision) VALUES (${threadId}, 1)
              ON CONFLICT (thread_id) DO UPDATE SET revision = revision + 1
            `;
          }
        },
        Effect.mapError(storageError("bump-core-revisions")),
      ),
      check: Effect.fn("DomainStore.check")(
        function* (write) {
          const previous = yield* receipt(write.pluginId, write.domainId, write.commandId);
          if (previous !== null) {
            if (previous.fingerprint !== write.fingerprint) {
              return yield* new DomainError({ operation: "commit", reason: "command-conflict" });
            }
            return previous;
          }
          const current = yield* inspect(write);
          if (current !== null && current.stateVersion !== write.stateVersion) {
            return yield* new DomainError({ operation: "commit", reason: "incompatible" });
          }
          if ((current?.revision ?? 0) !== write.expectedRevision) {
            return yield* new DomainError({ operation: "commit", reason: "conflict" });
          }
          const revisions = yield* coreRevisions(
            write.coreRevisions.map((entry) => entry.threadId),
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
          const revision = write.expectedRevision + 1;
          for (const intent of write.plan.intents) {
            if (intent.type === "relation.put") {
              yield* sql`
                INSERT INTO plugin_domain_relations
                  (plugin_id, domain_id, thread_id, local_id, target_thread_id, status)
                VALUES (${write.pluginId}, ${write.domainId}, ${write.scope.threadId},
                  ${intent.localId}, ${intent.targetThreadId}, 'active')
                ON CONFLICT (plugin_id, domain_id, thread_id, local_id) DO UPDATE SET
                  target_thread_id = excluded.target_thread_id, status = 'active'
              `;
            } else if (intent.type === "relation.remove") {
              yield* sql`
                DELETE FROM plugin_domain_relations WHERE plugin_id = ${write.pluginId}
                  AND domain_id = ${write.domainId} AND thread_id = ${write.scope.threadId}
                  AND local_id = ${intent.localId}
              `;
            }
          }
          const snapshot: FeatureDomainSnapshot = {
            pluginId: write.pluginId,
            domainId: write.domainId,
            scope: write.scope,
            stateVersion: write.stateVersion,
            revision,
            state: write.plan.state,
            relations: [],
          };
          yield* sql`
            INSERT INTO plugin_domain_aggregates
              (plugin_id, domain_id, thread_id, state_version, revision, snapshot_json)
            VALUES (${write.pluginId}, ${write.domainId}, ${write.scope.threadId},
              ${write.stateVersion}, ${revision}, ${encodeSnapshot(snapshot)})
            ON CONFLICT (plugin_id, domain_id, thread_id) DO UPDATE SET
              revision = excluded.revision, snapshot_json = excluded.snapshot_json
          `;
          for (const [index, event] of write.plan.events.entries()) {
            const eventId = write.eventIds[index]!;
            const observation: DomainObservation = {
              pluginId: write.pluginId,
              domainId: write.domainId,
              scope: write.scope,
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
              VALUES (${write.pluginId}, ${write.domainId}, ${write.scope.threadId},
                ${eventId}, ${encodeObservation(observation)})
            `;
          }
          const committed: DomainReceipt = {
            pluginId: write.pluginId,
            domainId: write.domainId,
            scope: write.scope,
            commandId: write.commandId,
            commandName: write.commandName,
            commandVersion: write.commandVersion,
            fingerprint: write.fingerprint,
            value: write.plan.result,
            revision,
            coreSequence,
          };
          yield* sql`
            INSERT INTO plugin_domain_commands (plugin_id, domain_id, command_id, receipt_json)
            VALUES (${write.pluginId}, ${write.domainId}, ${write.commandId}, ${encodeReceipt(committed)})
          `;
          return committed;
        },
        Effect.mapError(storageError("persist")),
      ),
      cancelOwnedWork: Effect.fn("DomainStore.cancelOwnedWork")(
        function* (write, completingTaskId) {
          const ids: string[] = [];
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
          yield* service.bumpCoreRevisions([threadId]);
          yield* sql`
            UPDATE plugin_domain_relations SET status = 'cancelled' WHERE thread_id = ${threadId}
          `;
          if (options?.deleted === true) {
            // A deleted target would otherwise fail every later command on the thread that points at it.
            const dangling = yield* sql<{ thread_id: string }>`
              UPDATE plugin_domain_relations SET status = 'cancelled'
              WHERE target_thread_id = ${threadId} AND status = 'active'
              RETURNING thread_id
            `;
            yield* service.bumpCoreRevisions(dangling.map((row) => ThreadId.make(row.thread_id)));
          }
          const rows = yield* sql<{ effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox SET status = 'cancelled', lease_owner = NULL,
              completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
              last_error = 'Cancelled by the host thread lifecycle.'
            WHERE thread_id = ${threadId} AND effect_type = 'plugin.task'
              AND status IN ('pending', 'running') RETURNING effect_id
          `;
          return rows.map((row) => row.effect_id);
        },
        Effect.mapError(storageError("cancel-thread-work")),
      ),
    };
    return DomainStore.of(service);
  }),
);
