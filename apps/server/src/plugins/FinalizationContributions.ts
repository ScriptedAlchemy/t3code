import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import type {
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { PLUGIN_OPERATION_MAX_BYTES } from "@t3tools/contracts/plugins";
import {
  FEATURE_FINALIZATION_RESULT_MAX_LENGTH,
  FeatureFinalizationDeclaration,
  FeatureFinalizationInput,
  type FeatureFinalizationPhase,
  FeatureFinalizationStatus,
  FeatureFinalizationTaskPolicy,
} from "@t3tools/plugin-api/feature-finalization";
import type {
  FeaturePluginRelease,
  FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { stableId } from "./DomainPlanner.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const Binding = Schema.Struct({
  pluginId: FeatureFinalizationDeclaration.fields.domainId,
  declaration: FeatureFinalizationDeclaration,
  stateVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  policy: FeatureFinalizationTaskPolicy,
});
type Binding = typeof Binding.Type;

export interface InstalledBinding extends Binding {
  readonly releaseId: string;
}

export interface FinalizationTrigger {
  readonly phase: FeatureFinalizationPhase;
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run;
  readonly occurredAt: DateTime.Utc;
  readonly bindings: ReadonlyArray<InstalledBinding>;
}

/** Identifies a queued `plugin.task` so its executor can ask whether it still belongs to the active binding. */
export interface FinalizationTaskIdentity {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly taskKey: string;
}

/**
 * `not-finalization`: no finalization receipt owns this task key.
 * `current`: the receipt's binding is still enabled under the same release.
 * `stale`: the binding was disabled, replaced, or moved to another release; do not run it.
 */
export type FinalizationAdmission = "not-finalization" | "current" | "stale";

export class FinalizationError extends Schema.TaggedError<
  FinalizationError,
  { readonly brand: unique symbol }
>()("FinalizationError", {
  operation: Schema.String,
  reason: Schema.Literals(["unavailable", "invalid-input", "incompatible", "storage"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class FinalizationContributions extends Context.Service<
  FinalizationContributions,
  {
    readonly reconcile: (
      selection: FeaturePluginSelection,
    ) => Effect.Effect<void, FinalizationError>;
    readonly install: (
      release: FeaturePluginRelease,
      isCurrent: () => boolean,
    ) => Effect.Effect<void, FinalizationError>;
    /** Call before the events are projected: it compares each run with its projected predecessor. */
    readonly prepare: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) => Effect.Effect<ReadonlyArray<FinalizationTrigger>, FinalizationError>;
    /** Call after the events are projected, inside the same commit transaction. */
    readonly enqueue: (
      triggers: ReadonlyArray<FinalizationTrigger>,
    ) => Effect.Effect<void, FinalizationError>;
    readonly admit: (
      task: FinalizationTaskIdentity,
    ) => Effect.Effect<FinalizationAdmission, FinalizationError>;
  }
>()("t3/plugins/FinalizationContributions") {}

const decodeBinding = Schema.decodeUnknownEffect(Schema.fromJsonString(Binding));
const validateBinding = Schema.decodeUnknownSync(Binding);
const decodePayload = Schema.decodeUnknownSync(FeatureFinalizationInput);
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(FeatureFinalizationInput));
const utf8 = new TextEncoder();

function truncateResult(text: string, limit: number): string {
  let end = Math.min(text.length, limit);
  if (end > 0 && end < text.length) {
    const previous = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  }
  return text.slice(0, end);
}

const payloadBytes = (payload: FeatureFinalizationInput) =>
  utf8.encode(JSON.stringify(payload)).byteLength;

/** The character cap alone does not bound bytes: multi-byte text can still exceed the operation limit. */
function boundPayload(payload: FeatureFinalizationInput): FeatureFinalizationInput {
  if (payloadBytes(payload) <= PLUGIN_OPERATION_MAX_BYTES) return payload;
  let low = 0;
  let high = Math.max(0, payload.resultText.length - 1);
  while (low < high) {
    const limit = Math.ceil((low + high) / 2);
    const candidate = {
      ...payload,
      resultText: truncateResult(payload.resultText, limit),
      resultTruncated: true,
    };
    if (payloadBytes(candidate) <= PLUGIN_OPERATION_MAX_BYTES) low = limit;
    else high = limit - 1;
  }
  return { ...payload, resultText: truncateResult(payload.resultText, low), resultTruncated: true };
}

const isTerminal = Schema.is(FeatureFinalizationStatus);
const isFinalizationError = Schema.is(FinalizationError);
const storageError = (operation: string) => (cause: unknown) =>
  isFinalizationError(cause)
    ? cause
    : new FinalizationError({ operation, reason: "storage", cause });

function bindingsFor(release: FeaturePluginRelease): ReadonlyArray<Binding> {
  return (release.finalizations ?? []).map((declaration) => {
    const domain = release.domains?.find((item) => item.localId === declaration.domainId);
    const policy = domain?.tasks.find(
      (item) => item.localId === declaration.taskId && item.version === declaration.taskVersion,
    );
    if (domain === undefined || policy === undefined) {
      throw new FinalizationError({ operation: "install", reason: "invalid-input" });
    }
    return validateBinding({
      pluginId: release.pluginId,
      declaration: { ...declaration, statuses: [...declaration.statuses].sort() },
      stateVersion: domain.stateVersion,
      policy,
    });
  });
}

const mayFinalize = (events: ReadonlyArray<OrchestrationV2StoredEvent>): boolean =>
  events.some(
    ({ event }) =>
      (event.type === "run.updated" || event.type === "run.created") &&
      isTerminal(event.payload.status),
  );

export const layer = Layer.effect(
  FinalizationContributions,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const environmentId = yield* environment.getEnvironmentId;

    // An enabled row from a previous process cannot grant access to new answers.
    // Until selection reconciliation commits, trust only releases installed in this scope.
    let beforeReconcile: Set<string> | undefined = new Set();
    const admitted = (pluginId: string) =>
      beforeReconcile === undefined || beforeReconcile.has(pluginId);

    const getBindings = (release: FeaturePluginRelease) =>
      Effect.try({ try: () => bindingsFor(release), catch: storageError("declaration") });

    const isActive = ({ releaseId, ...binding }: InstalledBinding) =>
      sql<{ active: number }>`
        SELECT 1 AS active FROM plugin_finalization_definitions
        WHERE plugin_id = ${binding.pluginId} AND local_id = ${binding.declaration.localId}
          AND version = ${binding.declaration.version} AND enabled = 1
          AND release_id = ${releaseId} AND definition_json = ${canonicalizeJson(binding)}
      `.pipe(Effect.map((rows) => rows.length > 0));

    return FinalizationContributions.of({
      reconcile: Effect.fn("FinalizationContributions.reconcile")(
        function* (selection) {
          yield* sql`UPDATE plugin_finalization_definitions SET enabled = 0 WHERE enabled = 1`;
          for (const { enabled, release } of selection.plugins) {
            if (!enabled) continue;
            for (const binding of yield* getBindings(release)) {
              // Only previously validated, unchanged declarations can schedule while code is absent.
              yield* sql`
                UPDATE plugin_finalization_definitions SET enabled = 1, release_id = ${release.releaseId}
                WHERE plugin_id = ${binding.pluginId} AND local_id = ${binding.declaration.localId}
                  AND version = ${binding.declaration.version}
                  AND definition_json = ${canonicalizeJson(binding)}
              `;
            }
          }
          yield* sql.afterCommit(
            Effect.sync(() => {
              beforeReconcile = undefined;
            }),
          );
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError("reconcile")),
      ),
      install: Effect.fn("FinalizationContributions.install")(
        function* (release, isCurrent) {
          if (!isCurrent())
            return yield* new FinalizationError({ operation: "install", reason: "unavailable" });
          const bindings = yield* getBindings(release);
          yield* sql`
            UPDATE plugin_finalization_definitions SET enabled = 0 WHERE plugin_id = ${release.pluginId}
          `;
          for (const binding of bindings) {
            const json = canonicalizeJson(binding);
            const existing = yield* sql<{ definition_json: string }>`
              SELECT definition_json FROM plugin_finalization_definitions
              WHERE plugin_id = ${binding.pluginId} AND local_id = ${binding.declaration.localId}
                AND version = ${binding.declaration.version}
            `;
            if (existing[0] !== undefined && existing[0].definition_json !== json)
              return yield* new FinalizationError({ operation: "install", reason: "incompatible" });
            yield* sql`
              INSERT INTO plugin_finalization_definitions
                (plugin_id, local_id, version, release_id, definition_json, enabled)
              VALUES (${binding.pluginId}, ${binding.declaration.localId}, ${binding.declaration.version},
                ${release.releaseId}, ${json}, 1)
              ON CONFLICT (plugin_id, local_id, version)
              DO UPDATE SET release_id = excluded.release_id, enabled = 1
            `;
          }
          if (!isCurrent())
            return yield* new FinalizationError({ operation: "install", reason: "unavailable" });
          yield* sql.afterCommit(
            Effect.sync(() => {
              beforeReconcile?.add(release.pluginId);
            }),
          );
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError("install")),
      ),
      prepare: Effect.fn("FinalizationContributions.prepare")(
        function* (events) {
          if (beforeReconcile?.size === 0 || !mayFinalize(events)) return [];
          const rows = yield* sql<{ release_id: string; definition_json: string }>`
            SELECT release_id, definition_json FROM plugin_finalization_definitions WHERE enabled = 1
            ORDER BY plugin_id, local_id, version
          `;
          if (rows.length === 0) return [];
          const bindings = yield* Effect.forEach(rows, (row) =>
            decodeBinding(row.definition_json).pipe(
              Effect.map((binding): InstalledBinding => ({
                ...binding,
                releaseId: row.release_id,
              })),
            ),
          );
          const runs = new Map<
            string,
            { run: OrchestrationV2Run; threadId: ThreadId; occurredAt: DateTime.Utc }
          >();
          for (const { event } of events) {
            if (event.type === "run.updated" || event.type === "run.created")
              runs.set(event.payload.id, {
                run: event.payload,
                threadId: event.threadId,
                occurredAt: event.occurredAt,
              });
          }
          const triggers: FinalizationTrigger[] = [];
          for (const { run, threadId, occurredAt } of runs.values()) {
            const status = run.status;
            if (!isTerminal(status)) continue;
            const previous = yield* sql<{ status: string; checkpoint_id: string | null }>`
              SELECT status, json_extract(payload_json, '$.checkpointId') AS checkpoint_id
              FROM orchestration_v2_projection_runs WHERE run_id = ${run.id} AND thread_id = ${threadId}
            `;
            const prior = previous[0];
            const wasTerminal = prior !== undefined && isTerminal(prior.status);
            const phases: Array<FeatureFinalizationPhase> = [];
            if (!wasTerminal) phases.push("terminal");
            if (run.checkpointId !== null && (!wasTerminal || prior.checkpoint_id === null))
              phases.push("checkpoint-ready");
            for (const phase of phases) {
              const matching = bindings.filter(
                ({ declaration, pluginId }) =>
                  admitted(pluginId) &&
                  declaration.phase === phase &&
                  declaration.statuses.includes(status),
              );
              if (matching.length > 0)
                triggers.push({ phase, run, threadId, occurredAt, bindings: matching });
            }
          }
          return triggers;
        },
        Effect.mapError(storageError("prepare")),
      ),
      enqueue: Effect.fn("FinalizationContributions.enqueue")(
        function* (triggers) {
          for (const trigger of triggers) {
            const thread = yield* projections.getThreadShell(trigger.threadId);
            if (thread === null || thread.deletedAt !== null) continue;
            if (Option.isNone(yield* projects.get(thread.projectId))) continue;
            const scope = { environmentId, projectId: thread.projectId, threadId: thread.id };
            // Only the last committed answer is evidence. Seeking the run's tail on the
            // (run_id, ordinal) index keeps a long run's transcript out of the write lock.
            const readAnswer = sql<{ text: string }>`
              SELECT json_extract(payload_json, '$.text') AS text FROM orchestration_v2_projection_turn_items
              WHERE run_id = ${trigger.run.id} AND thread_id = ${thread.id} AND type = 'assistant_message'
                AND json_extract(payload_json, '$.streaming') = 0
                AND json_extract(payload_json, '$.delivery') IS NOT 'async'
              ORDER BY
                json_extract(payload_json, '$.phase') = 'final_answer' DESC,
                ordinal DESC
              LIMIT 1
            `;
            const metadata = {
              phase: trigger.phase,
              runId: trigger.run.id,
              checkpointId: trigger.phase === "checkpoint-ready" ? trigger.run.checkpointId : null,
              status: trigger.run.status,
              completedAt: DateTime.formatIso(trigger.run.completedAt ?? trigger.occurredAt),
            };
            const payloads = new Map<
              boolean,
              { payload: FeatureFinalizationInput; payloadJson: string }
            >();
            for (const binding of trigger.bindings) {
              // A binding disabled or replaced since prepare must not schedule.
              if (!admitted(binding.pluginId) || !(yield* isActive(binding))) continue;
              const { declaration } = binding;
              const includeResultText = declaration.includeResultText !== false;
              let delivery = payloads.get(includeResultText);
              if (delivery === undefined) {
                const answers = includeResultText ? yield* readAnswer : [];
                const text = answers[0]?.text ?? "";
                const resultText = truncateResult(text, FEATURE_FINALIZATION_RESULT_MAX_LENGTH);
                const payload = boundPayload(
                  decodePayload({
                    ...metadata,
                    resultText,
                    resultTruncated: resultText.length < text.length,
                    ...(includeResultText ? {} : { resultOmitted: true }),
                  }),
                );
                delivery = { payload, payloadJson: yield* encodePayload(payload) };
                payloads.set(includeResultText, delivery);
              }
              const { payload, payloadJson } = delivery;
              const taskId = stableId(
                binding.pluginId,
                declaration.domainId,
                thread.id,
                "finalization",
                declaration.localId,
                String(declaration.version),
                trigger.run.id,
                trigger.phase,
              );
              const inserted = yield* sql<{ task_id: string }>`
                INSERT INTO plugin_finalization_receipts
                  (plugin_id, local_id, version, thread_id, run_id, phase, task_id, payload_json)
                VALUES (${binding.pluginId}, ${declaration.localId}, ${declaration.version}, ${thread.id},
                  ${trigger.run.id}, ${trigger.phase}, ${taskId}, ${payloadJson})
                ON CONFLICT DO NOTHING RETURNING task_id
              `;
              if (inserted.length === 0) continue;
              yield* outbox.enqueue([
                {
                  id: taskId,
                  commandId: CommandId.make(taskId),
                  threadId: thread.id,
                  request: {
                    type: "plugin.task",
                    pluginId: binding.pluginId,
                    releaseId: binding.releaseId,
                    domainId: declaration.domainId,
                    stateVersion: binding.stateVersion,
                    scope,
                    task: {
                      localId: declaration.taskId,
                      version: declaration.taskVersion,
                      key: taskId,
                      serializationKey: stableId(
                        binding.pluginId,
                        declaration.domainId,
                        "finalization",
                      ),
                      payload,
                    },
                    policy: binding.policy,
                  },
                },
              ]);
            }
          }
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError("enqueue")),
      ),
      admit: Effect.fn("FinalizationContributions.admit")(
        function* ({ pluginId, releaseId, taskKey }) {
          const rows = yield* sql<{ enabled: number; release_id: string }>`
            SELECT definition.enabled, definition.release_id
            FROM plugin_finalization_receipts receipt
            JOIN plugin_finalization_definitions definition
              ON definition.plugin_id = receipt.plugin_id
              AND definition.local_id = receipt.local_id
              AND definition.version = receipt.version
            WHERE receipt.task_id = ${taskKey} AND receipt.plugin_id = ${pluginId}
          `;
          const row = rows[0];
          if (row === undefined) return "not-finalization";
          return admitted(pluginId) && row.enabled === 1 && row.release_id === releaseId
            ? "current"
            : "stale";
        },
        Effect.mapError(storageError("admit")),
      ),
    });
  }),
);
