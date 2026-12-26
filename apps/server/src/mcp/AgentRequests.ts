import * as Digest from "effect/crypto/Digest";
import { NodeId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpThreadInterruptResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import * as Request from "../persistence/AgentRequest.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { requestIdentity } from "./requestIdentity.ts";

const replayFields = new Map<string, string[]>([
  ["t3_thread_send", ["threadId", "messageId", "runId", "delivery"]],
  ["t3_thread_send_attachments", ["threadId", "messageId", "runId"]],
  ["t3_thread_interrupt", ["threadId", "runId", "status"]],
  ["t3_thread_update", ["threadId", "commandId", "sequence"]],
  ["t3_thread_launch", ["threadId", "runId"]],
  ["delegate_task", ["taskId"]],
  ["create_threads", ["threads"]],
  ["task_cancel", ["taskId", "status"]],
  ["schedule_task", ["scheduledTaskId"]],
  ["run_scheduled_task_now", ["taskId", "threadId"]],
  ["t3_environment_link", ["turnItemId"]],
]);

// An unavailable resource has no current status. Keep the full result mandatory
// unless a replay explicitly identifies the original work.
export function advertisedOutput(
  name: string,
  schema: Readonly<Record<string, unknown>> | undefined,
) {
  const fields = replayFields.get(name);
  if (
    !fields ||
    !schema ||
    !Array.isArray(schema.required) ||
    !Predicate.isObject(schema.properties)
  )
    return schema;
  const { required, properties, ...base } = schema;
  const regular = { required };
  const replay = { required: ["replay", ...fields] };
  const notice = { type: "string" };
  if (name === "create_threads") {
    const threads = {
      type: "array",
      items: {
        type: "object",
        required: ["threadId", "runId"],
        properties: { threadId: { type: "string" }, runId: { type: ["string", "null"] } },
      },
    };
    return {
      ...base,
      properties: { replay: notice, threads: { type: "array" } },
      anyOf: [
        { ...regular, properties },
        { ...replay, properties: { threads } },
      ],
    };
  }
  return { ...base, properties: { ...properties, replay: notice }, anyOf: [regular, replay] };
}

export interface ReplayInfo {
  note?: string;
  ids?: Request.Outcome & { status?: string };
  onlyIds?: boolean;
}
export const Replay = Context.Reference<ReplayInfo | undefined>("t3/mcp/AgentRequests/Replay", {
  defaultValue: () => undefined,
});
const codec = Schema.fromJsonString(Request.Outcome);
const isFailure = Schema.is(OrchestratorMcpFailure);
const cancelResult = Schema.decodeUnknownEffect(OrchestratorMcpTaskCancelResult);
const interruptResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadInterruptResult);
const identifiers = Schema.decodeUnknownEffect(Request.Outcome);
const encode = Schema.encodeSync(codec);
const decode = Schema.decodeUnknownEffect(codec);

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not verify this clientRequestId. Check the earlier work and retry with the same key.",
  });

function canonical(tool: string, input: Record<string, unknown>, environment: string) {
  const params = { ...input };
  if (tool !== "t3_environment_link" && params.environmentId === environment)
    delete params.environmentId;
  if (tool === "t3_thread_send") {
    params.mode ??= "auto";
    params.freshContext ??= false;
  }
  if (tool === "delegate_task") {
    params.isolation ??= "shared";
    delete params.mode;
    delete params.timeoutMs;
    params.runtimeMode ??= "inherit";
    params.interactionMode ??= "inherit";
  }
  if (tool === "schedule_task" && params.scheduledTaskId === undefined) {
    params.enabled ??= true;
    params.freshSession ??= false;
    params.sendMode ??= "queue";
  }
  if (tool === "t3_thread_interrupt") {
    params.stop ??= false;
    delete params.reason;
  }
  if (tool === "task_cancel") delete params.reason;
  if (tool === "t3_thread_launch" && Predicate.isObject(params.delegatedFrom)) {
    const { title, ...delegatedFrom } = params.delegatedFrom;
    // A launch without a title of its own carries its parent's.
    if (params.title === title) delete params.title;
    params.delegatedFrom = delegatedFrom;
  }
  return stableStringify(params);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const signer = yield* PayloadSigner.make("agent-request-fingerprints");
  // Distinguish a replaced secret store from a changed request without retaining inputs.
  const keyTag = signer.sign("agent-request-key-version");
  const locks = yield* KeyedLock.make<string>();
  // An independent additive table keeps older servers able to open this DB. Their
  // preflight rejects any unknown version in either migration ledger.
  yield* sql`CREATE TABLE IF NOT EXISTS mcp_agent_requests (
    request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, accepted_at TEXT NOT NULL,
    outcome TEXT NOT NULL
  )`.pipe(Effect.orDie);
  const run = Effect.fn("AgentRequests.run")(function* <A, E, R>(
    tool: string,
    input: unknown,
    execute: Effect.Effect<A, E, R>,
  ) {
    if (
      !replayFields.has(tool) ||
      !Predicate.isObject(input) ||
      typeof input.clientRequestId !== "string"
    )
      return yield* execute;
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (!scope.thread && scope.client?.linked !== true) return yield* execute;
    const id = yield* requestIdentity(scope, tool, input.clientRequestId).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
    const taskId =
      tool === "task_cancel" && typeof input.taskId === "string"
        ? NodeId.make(input.taskId)
        : undefined;
    const version = yield* keyTag.pipe(Effect.mapError(unavailable));
    const signature = yield* signer
      .sign(id + canonical(tool, input, scope.environmentId))
      .pipe(Effect.mapError(unavailable));
    const fingerprint = version + "." + signature;
    const edit =
      tool === "schedule_task" ? " To edit an existing schedule, pass scheduledTaskId." : "";
    let nothingWritten: boolean | undefined;
    const result = locks.withLock(
      id,
      Effect.gen(function* () {
        const [row] = yield* sql<{
          fingerprint: string;
          accepted_at: string;
          outcome: string;
        }>`SELECT fingerprint,accepted_at,outcome FROM mcp_agent_requests WHERE request_id=${id}`.pipe(
          Effect.mapError(unavailable),
        );
        if (row && !row.fingerprint.startsWith(version + "."))
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message:
              "T3 can no longer compare this key with the earlier request. Check the server secret store and the original work before using a new key." +
              edit,
          });
        if (row && row.fingerprint !== fingerprint)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "This clientRequestId was already used for a different request. Nothing was changed. Use a new key for a new request." +
              edit,
          });
        const previous = row
          ? yield* decode(row.outcome).pipe(Effect.mapError(unavailable))
          : undefined;
        if (previous?.pending)
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message:
              "This request may already have reached the linked machine. T3 has no confirmed outcome and did not send it again. Check the machine before using a new key." +
              edit,
          });
        const replay = yield* Replay;
        if (row && previous && replay) {
          replay.note =
            "Earlier result for this clientRequestId from " +
            row.accepted_at +
            ". Nothing new was started or changed. For new work, use a new clientRequestId." +
            (tool === "run_scheduled_task_now"
              ? " The thread is the original destination. Run status and counts are current for the schedule."
              : tool === "task_cancel" || tool === "t3_thread_interrupt"
                ? " Status describes the earlier request."
                : " Any work status shown is current.") +
            edit;
          const {
            interruptStatus,
            cancelStatus,
            preparation: _preparation,
            pending: _pending,
            ...ids
          } = previous;
          const status = interruptStatus ?? cancelStatus;
          replay.ids = status ? { ...ids, status } : ids;
          if (
            previous.threads &&
            Array.isArray(input.threads) &&
            previous.threads.length < input.threads.length
          )
            replay.note += " Only the listed threads were created before the earlier call stopped.";
        }
        let committed = false;
        let forwarded = false;
        const wrote = { value: false };
        // A batch records each creation. A manual run first claims the schedule and
        // then records the destination in the command that starts the turn.
        const commit = (ids: Request.Outcome) => {
          wrote.value = true;
          return sql`
        INSERT INTO mcp_agent_requests (request_id, fingerprint, accepted_at, outcome)
        VALUES (${id},${fingerprint},strftime('%Y-%m-%dT%H:%M:%fZ','now'),${encode({ ...ids, ...(taskId ? { taskId } : {}) })})
        ON CONFLICT(request_id) DO UPDATE SET outcome =
          CASE WHEN mcp_agent_requests.fingerprint <> excluded.fingerprint OR json_extract(excluded.outcome,'$.pending')=1 THEN NULL
               WHEN json_extract(outcome,'$.pending')=1 THEN excluded.outcome
               WHEN ${tool}='run_scheduled_task_now' THEN json_patch(outcome,excluded.outcome)
               WHEN ${tool}='create_threads' THEN json_insert(outcome, '$.threads[#]',json_extract(excluded.outcome,'$.threads[0]'))
               ELSE outcome END
      `.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed = true;
                forwarded ||= ids.pending === true;
              }),
            ),
            Effect.asVoid,
          );
        };
        const result = yield* execute.pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (
                replay &&
                previous &&
                isFailure(error) &&
                (error.code === "task_not_found" ||
                  error.code === "thread_not_found" ||
                  (tool === "run_scheduled_task_now" && error.code === "invalid_request"))
              )
                replay.onlyIds = true;
              if (!row && scope.client?.linked === true && isFailure(error))
                nothingWritten = !wrote.value;
            }),
          ),
          Effect.provideService(Request.Current, {
            tool,
            restart: input.mode === "restart",
            wrote,
            commit,
            release:
              sql`DELETE FROM mcp_agent_requests WHERE request_id=${id} AND fingerprint=${fingerprint} AND json_extract(outcome,'$.pending')=1`.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    committed = false;
                    forwarded = false;
                  }),
                ),
                Effect.asVoid,
              ),
            ...(previous ? { previous } : {}),
          }),
        );
        if (!row && (!committed || tool === "task_cancel" || forwarded)) {
          // Commands recorded their IDs at commit. Also cover idle interrupts and
          // forwarded calls, which have no local orchestration command.
          const ids =
            tool === "task_cancel"
              ? yield* cancelResult(result).pipe(
                  Effect.map(({ taskId, status }) => ({ taskId, cancelStatus: status })),
                  Effect.mapError(unavailable),
                )
              : tool === "t3_thread_interrupt"
                ? yield* interruptResult(result).pipe(
                    Effect.map(({ threadId, runId, status }) => ({
                      threadId,
                      runId,
                      interruptStatus: status,
                    })),
                    Effect.mapError(unavailable),
                  )
                : yield* identifiers(result).pipe(Effect.mapError(unavailable));
          wrote.value = true;
          yield* sql`INSERT INTO mcp_agent_requests (request_id,fingerprint,accepted_at,outcome)
          VALUES (${id},${fingerprint},strftime('%Y-%m-%dT%H:%M:%fZ','now'),${encode(ids)})
          ON CONFLICT(request_id) DO UPDATE SET outcome=excluded.outcome
          WHERE fingerprint=excluded.fingerprint AND (${tool} = 'task_cancel' OR json_extract(outcome,'$.pending')=1)`.pipe(
            Effect.mapError(unavailable),
          );
        }
        return result;
      }),
    );
    return yield* result.pipe(
      Effect.mapError((error) =>
        nothingWritten !== undefined && isFailure(error)
          ? new OrchestratorMcpFailure({
              code: error.code,
              message: error.message,
              nothingWritten,
            })
          : error,
      ),
    );
  });
  return { run };
});
export class AgentRequests extends Context.Service<AgentRequests, Effect.Success<typeof make>>()(
  "t3/mcp/AgentRequests",
) {}
export const layer = Layer.effect(AgentRequests, make);
