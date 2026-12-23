import {
  PluginGenerationUsageError,
  resolvePluginGeneration,
  TurnTokenUsage,
  type PluginGenerationUsage,
} from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import * as ServerSettings from "../serverSettings.ts";

export interface DispatchClaim {
  readonly taskId: string;
  readonly commandId: string;
  readonly attempt: number;
  readonly pluginId: string;
  readonly domainId: string;
  readonly scope: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly threadId: string;
  };
}

export interface DispatchRoute {
  readonly instanceId: string;
  readonly model: string;
  readonly revision: string;
}

const UsageJson = Schema.fromJsonString(TurnTokenUsage);
const encodeUsage = Schema.encodeEffect(UsageJson);
const DispatchRow = Schema.Struct({
  dispatch_id: Schema.String,
  task_id: Schema.String,
  command_id: Schema.String,
  attempt_count: Schema.Int,
  plugin_id: Schema.String,
  domain_id: Schema.String,
  environment_id: Schema.String,
  project_id: Schema.String,
  thread_id: Schema.String,
  instance_id: Schema.String,
  model: Schema.String,
  route_revision: Schema.String,
  started_at: Schema.String,
  finished_at: Schema.NullOr(Schema.String),
  outcome: Schema.Literals(["unknown", "returned", "failed", "interrupted"]),
  usage_json: Schema.NullOr(UsageJson),
});
const decodeDispatches = Schema.decodeUnknownEffect(Schema.Array(DispatchRow));

/** One provider invocation per task command and step, whatever the attempt, worker, route or
 * restart. A step precedes the answer, such as choosing workspace files. JSON string encoding
 * keeps the key unambiguous. */
export type DispatchStep = "workspace-file-selection";
const dispatchKey = (taskId: string, commandId: string, step: DispatchStep | undefined) =>
  JSON.stringify(
    step === undefined
      ? ["feature-provider-dispatch/v1", taskId, commandId]
      : ["feature-provider-dispatch/v1", taskId, commandId, step],
  );

const internal = () => new FeatureGenerationError({ code: "internal", retryable: false });
const stale = () => new FeatureGenerationError({ code: "stale", retryable: false });
const alreadyClaimed = () =>
  new FeatureGenerationError({ code: "dispatch-already-claimed", retryable: false });

const refused = (code: "background-off" | "daily-limit") =>
  new FeatureGenerationError({ code, retryable: false });

const startOfToday = DateTime.now.pipe(
  Effect.map((now) =>
    DateTime.formatIso(DateTime.startOf(DateTime.setZone(now, DateTime.zoneMakeLocal()), "day")),
  ),
);

export const usageToday = Effect.fn("FeatureProviderDispatches.usageToday")(
  function* (sql: SqlClient.SqlClient) {
    const plugins = yield* sql<PluginGenerationUsage["plugins"][number]>`
      SELECT plugin_id AS "pluginId", COUNT(*) AS calls,
        SUM(COALESCE(json_extract(usage_json, '$.inputTokens') + json_extract(usage_json, '$.outputTokens'),
          json_extract(usage_json, '$.inputTokens'), json_extract(usage_json, '$.outputTokens'))) AS tokens
      FROM t3_feature_provider_dispatches
      WHERE started_at >= ${yield* startOfToday}
      GROUP BY plugin_id`.pipe(readOnly);
    return { plugins };
  },
  Effect.mapError((cause) => new PluginGenerationUsageError({ cause })),
);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;

  /** Gates every call: the host cannot tell a click from a plugin page sending the same command. */
  const admit = Effect.fn("FeatureProviderDispatches.admit")(function* (pluginId: string) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(internal));
    const policy = resolvePluginGeneration(current, pluginId);
    if (current.pausePluginGeneration || !policy.enabled) return yield* refused("background-off");
    return policy;
  });

  const listForTask = Effect.fn("FeatureProviderDispatches.listForTask")(function* (
    taskId: string,
    commandId: string,
  ) {
    const rows = yield* sql`SELECT * FROM t3_feature_provider_dispatches
       WHERE task_id = ${taskId} AND command_id = ${commandId}
       ORDER BY started_at, dispatch_id`.pipe(readOnly);
    return yield* decodeDispatches(rows);
  }, Effect.mapError(internal));

  // Commits the reservation on its own; an enclosing transaction could roll it back after the
  // provider ran, so it is refused.
  const reserve = Effect.fn("FeatureProviderDispatches.reserve")(function* (
    id: string,
    claim: DispatchClaim,
    route: DispatchRoute,
    step: DispatchStep | undefined,
  ) {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* internal();
    }
    const { taskId, commandId, attempt, pluginId, domainId, scope } = claim;
    const { dailyCallLimit } = yield* admit(pluginId);
    const today = yield* startOfToday;
    const started = DateTime.formatIso(yield* DateTime.now);
    // A step also needs a call left for the answer it precedes, or it is paid for nothing.
    const needed = step === undefined ? 1 : 2;
    // Checked with the insert: the project's data may be purged right after the preflight.
    const deletedProject = sql`SELECT 1 FROM projection_projects
      WHERE project_id = ${scope.projectId} AND deleted_at IS NOT NULL`;
    // Counting inside the insert keeps concurrent calls from sharing the last one allowed.
    const inserted = yield* sql`INSERT INTO t3_feature_provider_dispatches (
        dispatch_id, task_id, command_id, attempt_count, plugin_id, domain_id,
        environment_id, project_id, thread_id, instance_id, model, route_revision, started_at, outcome
      ) SELECT ${id}, ${taskId}, ${commandId}, ${attempt}, ${pluginId}, ${domainId},
        ${scope.environmentId}, ${scope.projectId}, ${scope.threadId}, ${route.instanceId},
        ${route.model}, ${route.revision}, ${started}, 'unknown'
      WHERE NOT EXISTS (${deletedProject})
        AND (SELECT COUNT(*) FROM t3_feature_provider_dispatches
          WHERE plugin_id = ${pluginId} AND started_at >= ${today}) + ${needed} <= ${dailyCallLimit}
      ON CONFLICT (dispatch_id) DO NOTHING
      RETURNING dispatch_id`.pipe(Effect.mapError(internal));
    if (inserted.length > 0) return;
    const deleted = yield* deletedProject.pipe(Effect.mapError(internal));
    if (deleted.length > 0) return yield* stale();
    const claimed = yield* sql`SELECT 1 FROM t3_feature_provider_dispatches
      WHERE dispatch_id = ${id}`.pipe(Effect.mapError(internal));
    return yield* claimed.length > 0 ? alreadyClaimed() : refused("daily-limit");
  });

  const settle = Effect.fn("FeatureProviderDispatches.settle")(
    function* (id: string, exit: Exit.Exit<unknown, unknown>) {
      const outcome = Exit.isSuccess(exit)
        ? "returned"
        : Cause.hasInterruptsOnly(exit.cause)
          ? "interrupted"
          : "failed";
      const finished = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE t3_feature_provider_dispatches
        SET outcome = ${outcome}, finished_at = ${finished}
        WHERE dispatch_id = ${id} AND outcome = 'unknown'`;
    },
    // The row stays unknown and keeps blocking another invocation.
    Effect.catchCause((cause) =>
      Effect.logError("Could not settle feature provider dispatch.", cause),
    ),
  );

  // Usage is a record of what the provider reported; failing to store it must not turn a
  // returned invocation into a failure.
  const report = (id: string) => (usage: TurnTokenUsage) =>
    encodeUsage(usage).pipe(
      Effect.flatMap(
        (json) => sql`UPDATE t3_feature_provider_dispatches SET usage_json = ${json}
          WHERE dispatch_id = ${id}`,
      ),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logError("Could not record feature provider usage.", cause),
      ),
      Effect.uninterruptible,
    );

  /** Never deletes or reclaims a reservation: a preflight failure after reserving leaves it
   * unknown, and every existing row refuses a second invocation. */
  const run = <A, E, R>(
    claim: DispatchClaim,
    route: DispatchRoute,
    preflight: Effect.Effect<void, FeatureGenerationError>,
    generate: Effect.Effect<A, E, R>,
    step?: DispatchStep,
  ): Effect.Effect<A, E | FeatureGenerationError, R> => {
    const id = dispatchKey(claim.taskId, claim.commandId, step);
    return preflight.pipe(
      Effect.andThen(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* reserve(id, claim, route, step);
            yield* restore(preflight);
            const exit = yield* Effect.exit(
              restore(generate).pipe(Effect.provideService(ReportUsage, report(id))),
            );
            yield* settle(id, exit);
            return yield* exit;
          }),
        ),
      ),
      Effect.withSpan("FeatureProviderDispatches.run"),
    );
  };

  return { admit, listForTask, run };
});
