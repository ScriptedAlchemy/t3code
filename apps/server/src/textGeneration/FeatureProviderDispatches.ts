import { PluginGenerationUsageError, type PluginGenerationUsage } from "@t3tools/contracts/plugins";
import { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  resolvePluginGeneration,
  type ServerSettings as Settings,
} from "@t3tools/contracts/settings";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import * as ServerSettings from "../serverSettings.ts";
import { localDayStart, mayHaveBeenSent, startOfToday } from "./dailyCallCount.ts";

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
const encodeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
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

/**
 * Wraps every check made before sending. `recheck` runs after the ledger confirms the call, because
 * the task, consent, sources or account can change during that write. It must only read.
 */
export type DispatchGate = <E>(
  checks: Effect.Effect<void, E>,
  recheck: Effect.Effect<void, E>,
  verifyRoute?: (settings: Settings) => Effect.Effect<void, E>,
  isCurrent?: (settings: Settings) => boolean,
) => Effect.Effect<void, E | FeatureGenerationError>;

export const usageToday = Effect.fn("FeatureProviderDispatches.usageToday")(
  function* (sql: SqlClient.SqlClient) {
    const plugins = yield* sql<PluginGenerationUsage["plugins"][number]>`
      SELECT plugin_id AS "pluginId", COUNT(*) AS calls,
        SUM(COALESCE(json_extract(usage_json, '$.inputTokens') + json_extract(usage_json, '$.outputTokens'),
          json_extract(usage_json, '$.inputTokens'), json_extract(usage_json, '$.outputTokens'))) AS tokens
      FROM t3_feature_provider_dispatches
      WHERE started_at >= ${yield* startOfToday} AND ${mayHaveBeenSent(sql)}
      GROUP BY plugin_id`.pipe(readOnly);
    return { plugins };
  },
  Effect.mapError((cause) => new PluginGenerationUsageError({ cause })),
);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;

  /** Gates every call: the host cannot tell a click from a plugin page sending the same command. */
  const admission = Effect.fn("FeatureProviderDispatches.admit")(function* (pluginId: string) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(internal));
    const policy = resolvePluginGeneration(current, pluginId);
    if (current.pausePluginGeneration || !policy.enabled) return yield* refused("background-off");
    return { policy, current };
  });

  const admit = (pluginId: string) => admission(pluginId).pipe(Effect.map(({ policy }) => policy));

  const listForTask = Effect.fn("FeatureProviderDispatches.listForTask")(function* (
    taskId: string,
    commandId: string,
  ) {
    const rows = yield* sql`SELECT * FROM t3_feature_provider_dispatches
       WHERE task_id = ${taskId} AND command_id = ${commandId}
       ORDER BY started_at, dispatch_id`.pipe(readOnly);
    return yield* decodeDispatches(rows);
  }, Effect.mapError(internal));

  /** False when unsure: after a crash, or when the ledger cannot be read. */
  const nothingSent = Effect.fn("FeatureProviderDispatches.nothingSent")(
    function* (claim: Pick<DispatchClaim, "taskId" | "commandId">) {
      const rows = yield* sql`SELECT 1 FROM t3_feature_provider_dispatches
      WHERE task_id = ${claim.taskId} AND command_id = ${claim.commandId}
        AND ${mayHaveBeenSent(sql)} LIMIT 1`.pipe(readOnly);
      return rows.length === 0;
    },
    Effect.orElseSucceed(() => false),
  );

  // Commits the reservation on its own; an enclosing transaction could roll it back after the
  // provider ran, so it is refused.
  const reserve = Effect.fn("FeatureProviderDispatches.reserve")(function* (
    ids: ReadonlyArray<string>,
    claim: DispatchClaim,
    route: DispatchRoute,
  ) {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* internal();
    }
    const { taskId, commandId, attempt, pluginId, domainId, scope } = claim;
    const { dailyCallLimit } = yield* admit(pluginId);
    const today = yield* startOfToday;
    const started = DateTime.formatIso(yield* DateTime.now);
    const idList = yield* encodeIds(ids).pipe(Effect.mapError(internal));
    // Checked with the insert: the project's data may be purged right after the preflight.
    const deletedProject = sql`SELECT 1 FROM projection_projects
      WHERE project_id = ${scope.projectId} AND deleted_at IS NOT NULL`;
    // Counting inside the insert keeps concurrent calls from sharing the last one allowed.
    const inserted = yield* sql`INSERT INTO t3_feature_provider_dispatches (
        dispatch_id, task_id, command_id, attempt_count, plugin_id, domain_id,
        environment_id, project_id, thread_id, instance_id, model, route_revision, started_at, outcome
      ) SELECT ids.value, ${taskId}, ${commandId}, ${attempt}, ${pluginId}, ${domainId},
        ${scope.environmentId}, ${scope.projectId}, ${scope.threadId}, ${route.instanceId},
        ${route.model}, ${route.revision}, ${started}, 'unknown'
      FROM json_each(${idList}) AS ids
      WHERE NOT EXISTS (${deletedProject})
        AND NOT EXISTS (SELECT 1 FROM t3_feature_provider_dispatches
          WHERE dispatch_id IN ${sql.in(ids)})
        AND (SELECT COUNT(*) FROM t3_feature_provider_dispatches
          WHERE plugin_id = ${pluginId} AND started_at >= ${today}
            AND ${mayHaveBeenSent(sql)}) + ${ids.length} <= ${dailyCallLimit}
      RETURNING dispatch_id`.pipe(Effect.mapError(internal));
    if (inserted.length > 0) return;
    const deleted = yield* deletedProject.pipe(Effect.mapError(internal));
    if (deleted.length > 0) return yield* stale();
    const claimed = yield* sql`SELECT 1 FROM t3_feature_provider_dispatches
      WHERE dispatch_id IN ${sql.in(ids)}`.pipe(Effect.mapError(internal));
    return yield* claimed.length > 0 ? alreadyClaimed() : refused("daily-limit");
  });

  /** Counts the call on the day it is sent, which may be after the day it was reserved. */
  const confirm = Effect.fn("FeatureProviderDispatches.confirm")(function* (
    ids: ReadonlyArray<string>,
    pluginId: string,
  ) {
    const { dailyCallLimit } = yield* admit(pluginId);
    const today = yield* startOfToday;
    const now = DateTime.formatIso(yield* DateTime.now);
    // The date never moves back, so a clock change cannot free a call already counted.
    const counted = yield* sql`UPDATE t3_feature_provider_dispatches
      SET started_at = MAX(started_at, ${now})
      WHERE dispatch_id IN ${sql.in(ids)}
        AND (SELECT COUNT(*) FROM t3_feature_provider_dispatches
          WHERE plugin_id = ${pluginId} AND started_at >= ${today}
            AND ${mayHaveBeenSent(sql)}
            AND dispatch_id NOT IN ${sql.in(ids)}) + ${ids.length} <= ${dailyCallLimit}
      RETURNING dispatch_id`.pipe(Effect.mapError(internal));
    if (counted.length === ids.length) return { today, dailyCallLimit };
    const reserved = yield* sql`SELECT 1 FROM t3_feature_provider_dispatches
      WHERE dispatch_id IN ${sql.in(ids)}`.pipe(Effect.mapError(internal));
    // Its reservation went with its project.
    return yield* reserved.length !== ids.length ? stale() : refused("daily-limit");
  });

  const settle = Effect.fn("FeatureProviderDispatches.settle")(
    function* (id: string, exit: Exit.Exit<unknown, unknown>, notSent: boolean) {
      const outcome = Exit.isSuccess(exit)
        ? "returned"
        : notSent
          ? "unknown"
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

  /** Opens a task command's calls. A step also reserves the call for the answer it precedes, or it
   * could be paid for nothing; closing the scope frees that call if the answer never started.
   * No other reservation is deleted or reclaimed: every row refuses a second invocation. */
  const open = Effect.fn("FeatureProviderDispatches.open")(function* (
    claim: DispatchClaim,
    route: DispatchRoute,
    preflight: Effect.Effect<void, FeatureGenerationError>,
  ) {
    const answerId = dispatchKey(claim.taskId, claim.commandId, undefined);
    let answerHeld = false;
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() =>
        answerHeld
          ? sql`DELETE FROM t3_feature_provider_dispatches WHERE dispatch_id = ${answerId}`
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Could not free a held feature provider dispatch.", cause),
        ),
      ),
    );
    return <A, E, R>(
      generate: (gate: DispatchGate, isDispatchCurrent: () => boolean) => Effect.Effect<A, E, R>,
      step?: DispatchStep,
    ): Effect.Effect<A, E | FeatureGenerationError, R> => {
      const id = dispatchKey(claim.taskId, claim.commandId, step);
      const ids = step === undefined ? [id] : [id, answerId];
      let started = false;
      let active = true;
      let approved: (() => boolean) | undefined;
      let notSent = true;
      const gate: DispatchGate = (checks, recheck, verifyRoute, isCurrent) =>
        Effect.suspend(() => {
          // A driver can retry the same Effect. Never repeat the plugin admission or undo a charge.
          if (started || !active) return Effect.fail(alreadyClaimed());
          started = true;
          return Effect.gen(function* () {
            yield* checks;
            while (true) {
              const { today, dailyCallLimit } = yield* confirm(ids, claim.pluginId);
              yield* recheck;
              const { current } = yield* admission(claim.pluginId);
              if (verifyRoute) yield* verifyRoute(current);
              // Route verification can suspend while the claim is withdrawn.
              yield* preflight;
              const clock = yield* Clock.Clock;
              const day = () => localDayStart(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()));
              if (day() !== today) continue;

              // Reuse the same live checks at the transport, even when setup yielded after admission.
              const refusal = () => {
                const live =
                  Object.hasOwn(settings, "currentSettings") && settings.currentSettings
                    ? settings.currentSettings()
                    : current;
                if (!active || !live) return stale();
                const policy = resolvePluginGeneration(live, claim.pluginId);
                if (live.pausePluginGeneration || !policy.enabled) return refused("background-off");
                if (policy.dailyCallLimit < dailyCallLimit) return refused("daily-limit");
                return isCurrent?.(live) === false ? stale() : undefined;
              };
              const error = refusal();
              if (error) return yield* error;
              approved = () => day() === today && refusal() === undefined;
              return;
            }
          }).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                notSent = Exit.isFailure(exit);
              }),
            ),
          );
        });
      return preflight.pipe(
        Effect.andThen(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (!(step === undefined && answerHeld)) yield* reserve(ids, claim, route);
              answerHeld = step !== undefined;
              const exit = yield* Effect.exit(
                restore(
                  preflight.pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        // A provider that never asks the gate may have sent the call.
                        notSent = false;
                        return generate(gate, () => active && approved?.() === true);
                      }),
                    ),
                  ),
                ).pipe(Effect.provideService(ReportUsage, report(id))),
              );
              active = false;
              yield* settle(id, exit, notSent);
              return yield* exit;
            }),
          ),
        ),
        Effect.withSpan("FeatureProviderDispatches.run"),
      );
    };
  });

  const run = <A, E, R>(
    claim: DispatchClaim,
    route: DispatchRoute,
    preflight: Effect.Effect<void, FeatureGenerationError>,
    generate: (gate: DispatchGate, isDispatchCurrent: () => boolean) => Effect.Effect<A, E, R>,
  ) => Effect.scoped(Effect.flatMap(open(claim, route, preflight), (send) => send(generate)));

  return { admit, listForTask, nothingSent, open, run };
});
