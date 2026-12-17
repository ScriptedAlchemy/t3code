import { TextGenerationError, TurnTokenUsage } from "@t3tools/contracts";
import type { FeatureTaskClaim } from "@t3tools/plugin-api/feature-domain";
import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

/** Drivers report terminal usage before decoding the feature's output. */
export const ReportUsage = Context.Reference<
  (usage: TurnTokenUsage) => Effect.Effect<void, TextGenerationError>
>("t3/textGeneration/FeatureProviderDispatches/ReportUsage", {
  defaultValue: () => () => Effect.void,
});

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

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const internal = () => new FeatureGenerationError({ code: "internal", retryable: false });

  const listForTask = Effect.fn("FeatureProviderDispatches.listForTask")(function* (
    taskId: string,
    commandId: string,
  ) {
    const rows = yield* sql`SELECT * FROM t3_feature_provider_dispatches
       WHERE task_id = ${taskId} AND command_id = ${commandId}
       ORDER BY started_at, dispatch_id`.pipe(readOnly);
    return yield* decodeDispatches(rows);
  }, Effect.mapError(internal));

  const run = Effect.fn("FeatureProviderDispatches.run")(function* <A>(
    claim: FeatureTaskClaim,
    route: { readonly instanceId: string; readonly model: string; readonly revision: string },
    preflight: Effect.Effect<void, FeatureGenerationError>,
    generate: Effect.Effect<A, TextGenerationError>,
  ) {
    const id = yield* random.uuidV4().pipe(Effect.mapError(internal));
    const started = DateTime.formatIso(yield* DateTime.now);
    const { taskId, commandId, attempt, pluginId, domainId, scope } = claim;
    let entered = false;
    const report = (usage: TurnTokenUsage) =>
      encodeUsage(usage).pipe(
        Effect.flatMap(
          (json) => sql`UPDATE t3_feature_provider_dispatches SET usage_json = ${json}
          WHERE dispatch_id = ${id}`,
        ),
        Effect.asVoid,
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateFeature",
              detail: "Could not record feature provider usage.",
              cause,
            }),
        ),
        Effect.uninterruptible,
      );
    const reserve = sql`INSERT INTO t3_feature_provider_dispatches (
        dispatch_id, task_id, command_id, attempt_count, plugin_id, domain_id,
        environment_id, project_id, thread_id, instance_id, model, route_revision, started_at, outcome
      ) VALUES (${id}, ${taskId}, ${commandId}, ${attempt}, ${pluginId}, ${domainId},
        ${scope.environmentId}, ${scope.projectId}, ${scope.threadId}, ${route.instanceId},
        ${route.model}, ${route.revision}, ${started}, 'unknown')`.pipe(Effect.mapError(internal));
    return yield* Effect.acquireUseRelease(
      reserve,
      () =>
        preflight.pipe(
          Effect.andThen(
            Effect.suspend(() => {
              entered = true;
              return generate;
            }),
          ),
          Effect.provideService(ReportUsage, report),
        ),
      (_, exit) =>
        Effect.gen(function* () {
          if (!entered) {
            yield* sql`DELETE FROM t3_feature_provider_dispatches WHERE dispatch_id = ${id}`;
            return;
          }
          const outcome = Exit.isSuccess(exit)
            ? "returned"
            : Cause.hasInterrupts(exit.cause)
              ? "interrupted"
              : "failed";
          const finished = DateTime.formatIso(yield* DateTime.now);
          yield* sql`UPDATE t3_feature_provider_dispatches SET outcome = ${outcome}, finished_at = ${finished}
          WHERE dispatch_id = ${id}`;
        }).pipe(Effect.catch(() => Effect.logError("Could not settle feature provider dispatch."))),
    );
  });

  return { listForTask, run };
});
