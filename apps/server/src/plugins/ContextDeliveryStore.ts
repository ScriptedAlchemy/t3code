import type { PluginOperationScope } from "@t3tools/contracts";
import { FeatureContextItem, FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { canonicalJson, stableId } from "./DomainPlanner.ts";

export const ContextPlanEntry = Schema.Struct({
  pluginId: Schema.String,
  releaseId: Schema.String,
  generation: Schema.String,
  contributorId: Schema.String,
  contributorVersion: Schema.Int,
  items: Schema.Array(FeatureContextItem),
});
export type ContextPlanEntry = typeof ContextPlanEntry.Type;
export const DeliveryStatus = Schema.Literals([
  "pending",
  "accepted",
  "unsent",
  "uncertain",
  "dropped",
]);
export type DeliveryStatus = typeof DeliveryStatus.Type;
export interface ContextDelivery {
  readonly deliveryId: string;
  readonly request: FeatureContextRequest;
  readonly plan: ReadonlyArray<ContextPlanEntry>;
  readonly planDigest: string;
  readonly status: DeliveryStatus;
}
export interface ContextSourceRevision {
  readonly pluginId: string;
  readonly domainId: string;
  readonly threadId: string;
  readonly stateVersion: number;
  readonly revision: number;
  readonly relations: ReadonlyArray<{ readonly localId: string; readonly targetThreadId: string }>;
}
export class ContextDeliveryError extends Schema.TaggedError<
  ContextDeliveryError,
  { readonly brand: unique symbol }
>()("ContextDeliveryError", {
  reason: Schema.Literals(["already-delivered", "uncertain", "stale", "storage"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
export class ContextDeliveryStore extends Context.Service<
  ContextDeliveryStore,
  {
    readonly assertReplayable: (
      request: FeatureContextRequest,
    ) => Effect.Effect<void, ContextDeliveryError>;
    readonly hasPrior: (
      request: FeatureContextRequest,
    ) => Effect.Effect<boolean, ContextDeliveryError>;
    readonly checkSources: (
      sources: ReadonlyArray<ContextSourceRevision>,
      isCurrent?: Effect.Effect<boolean>,
    ) => Effect.Effect<ReadonlyArray<ContextSourceRevision>, ContextDeliveryError>;
    readonly begin: (
      request: FeatureContextRequest,
      plan: ReadonlyArray<ContextPlanEntry>,
    ) => Effect.Effect<string, ContextDeliveryError>;
    readonly settle: (
      deliveryId: string,
      status: Exclude<DeliveryStatus, "pending">,
    ) => Effect.Effect<void, ContextDeliveryError>;
    readonly read: (
      scope: PluginOperationScope,
    ) => Effect.Effect<ReadonlyArray<ContextDelivery>, ContextDeliveryError>;
  }
>()("t3/plugins/ContextDeliveryStore") {}

// The journal is host storage: it must read back any prompt the host admitted, so the
// plugin-facing length cap on `text` does not apply here. Nothing reads the text back but tests.
const JournalRequest = Schema.Struct({
  ...FeatureContextRequest.fields,
  text: Schema.String,
});
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(JournalRequest));
const decodePlan = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(ContextPlanEntry)));
const isDeliveryError = Schema.is(ContextDeliveryError);
const storageError = (cause: unknown) =>
  isDeliveryError(cause) ? cause : new ContextDeliveryError({ reason: "storage", cause });
const keyOfRequest = (request: FeatureContextRequest) =>
  stableId(
    request.scope.environmentId,
    request.scope.projectId,
    request.scope.threadId,
    request.runId,
    request.attemptId,
    request.messageId,
    request.phase,
  );

export const layer = Layer.effect(
  ContextDeliveryStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const assertReplayable = Effect.fn("ContextDeliveryStore.assertReplayable")(function* (
      request: FeatureContextRequest,
    ) {
      const existing = yield* sql<{
        status: DeliveryStatus;
      }>`SELECT status FROM plugin_context_deliveries
        WHERE request_key = ${keyOfRequest(request)} AND status NOT IN ('unsent', 'dropped') LIMIT 1`;
      if (existing[0] !== undefined)
        return yield* new ContextDeliveryError({
          reason: existing[0].status === "accepted" ? "already-delivered" : "uncertain",
        });
    }, Effect.mapError(storageError));
    return ContextDeliveryStore.of({
      assertReplayable,
      hasPrior: Effect.fn("ContextDeliveryStore.hasPrior")(function* (request) {
        const rows =
          yield* sql`SELECT 1 FROM plugin_context_deliveries WHERE request_key = ${keyOfRequest(request)} LIMIT 1`;
        return rows.length > 0;
      }, Effect.mapError(storageError)),
      checkSources: Effect.fn("ContextDeliveryStore.checkSources")(
        function* (sources, isCurrent = Effect.succeed(true)) {
          // Only host-owned database reads enter this transaction; never plugin code or provider I/O.
          if (!(yield* isCurrent)) return yield* new ContextDeliveryError({ reason: "stale" });
          const changed: ContextSourceRevision[] = [];
          for (const source of sources) {
            const rows = yield* sql<{ revision: number; state_version: number }>`
            SELECT revision, state_version FROM plugin_domain_aggregates
            WHERE plugin_id = ${source.pluginId} AND domain_id = ${source.domainId} AND thread_id = ${source.threadId}`;
            const row = rows[0];
            const relations = yield* sql<{ local_id: string; target_thread_id: string }>`
            SELECT local_id, target_thread_id FROM plugin_domain_relations
            WHERE plugin_id = ${source.pluginId} AND domain_id = ${source.domainId} AND thread_id = ${source.threadId}
              AND status = 'active' ORDER BY local_id`;
            if (
              (row?.revision ?? 0) !== source.revision ||
              (row !== undefined && row.state_version !== source.stateVersion) ||
              canonicalJson(
                relations.map((relation) => ({
                  localId: relation.local_id,
                  targetThreadId: relation.target_thread_id,
                })),
              ) !==
                canonicalJson(
                  [...source.relations].sort((a, b) =>
                    a.localId < b.localId ? -1 : a.localId > b.localId ? 1 : 0,
                  ),
                )
            )
              changed.push(source);
          }
          return changed;
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError),
      ),
      begin: Effect.fn("ContextDeliveryStore.begin")(
        function* (request, plan) {
          const requestKey = keyOfRequest(request);
          yield* assertReplayable(request);
          const deliveryId = yield* random.uuidV4();
          const now = DateTime.formatIso(yield* DateTime.now);
          const planJson = canonicalJson(plan);
          // Retain the selected immutable source revisions, not a second mutable plugin state store.
          yield* sql`INSERT INTO plugin_context_deliveries
          (delivery_id, request_key, environment_id, project_id, thread_id, request_json, plan_json, plan_digest, status, created_at, updated_at)
          VALUES (${deliveryId}, ${requestKey}, ${request.scope.environmentId}, ${request.scope.projectId},
            ${request.scope.threadId}, ${canonicalJson(request)}, ${planJson}, ${stableId(planJson)}, 'pending', ${now}, ${now})`;
          return deliveryId;
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError),
      ),
      settle: Effect.fn("ContextDeliveryStore.settle")(function* (deliveryId, status) {
        const now = DateTime.formatIso(yield* DateTime.now);
        // A dropped terminal may race the start call returning. Acceptance never overwrites it.
        yield* sql`UPDATE plugin_context_deliveries SET status = ${status}, updated_at = ${now}
          WHERE delivery_id = ${deliveryId}
            AND (status = 'pending' OR (${status} = 'dropped' AND status IN ('accepted', 'uncertain')))`;
      }, Effect.mapError(storageError)),
      read: Effect.fn("ContextDeliveryStore.read")(function* (scope) {
        const rows = yield* sql<{
          delivery_id: string;
          request_json: string;
          plan_json: string;
          plan_digest: string;
          status: DeliveryStatus;
        }>`
          SELECT delivery_id, request_json, plan_json, plan_digest, status FROM plugin_context_deliveries
          WHERE environment_id = ${scope.environmentId} AND project_id = ${scope.projectId} AND thread_id = ${scope.threadId}
          ORDER BY created_at DESC, delivery_id DESC LIMIT 100`;
        return yield* Effect.try({
          try: () =>
            rows.map((row) => ({
              deliveryId: row.delivery_id,
              request: decodeRequest(row.request_json),
              plan: decodePlan(row.plan_json),
              planDigest: row.plan_digest,
              // Pending after a process loss is uncertainty, never evidence of provider acceptance.
              status: row.status === "pending" ? ("uncertain" as const) : row.status,
            })),
          catch: storageError,
        });
      }, Effect.mapError(storageError)),
    });
  }),
);
