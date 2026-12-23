import {
  CommandId,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpThreadInterruptResult,
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

const Target = Schema.Struct({
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  runId: Schema.optional(Schema.NullOr(RunId)),
  taskId: Schema.optional(Schema.Union([NodeId, ScheduledTaskId])),
  messageId: Schema.optional(MessageId),
  turnItemId: Schema.optional(TurnItemId),
  childThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  childRunId: Schema.optional(Schema.NullOr(RunId)),
  commandId: Schema.optional(CommandId),
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  delivery: Schema.optional(Schema.Literals(["started", "queued", "steered", "restarted"])),
});
export const Outcome = Schema.Struct({
  ...Target.fields,
  sequence: Schema.optional(Schema.Number),
  environmentId: Schema.optional(EnvironmentId),
  pending: Schema.optional(Schema.Boolean),
  interruptStatus: Schema.optional(OrchestratorMcpThreadInterruptResult.fields.status),
  cancelStatus: Schema.optional(OrchestratorMcpTaskCancelResult.fields.status),
  threads: Schema.optional(Schema.Array(Target)),
});
export type Outcome = typeof Outcome.Type;

export const Current = Context.Reference<
  | {
      readonly tool: string;
      readonly restart: boolean;
      readonly previous?: Outcome;
      readonly commit: (result: Outcome) => Effect.Effect<void, SqlError.SqlError>;
    }
  | undefined
>("t3/persistence/AgentRequest", { defaultValue: () => undefined });

export const previous = Effect.map(Current, (current) => current?.previous);

// This runs inside the command's write transaction. Keep only identifiers, never event
// payloads, prompts, webhook URLs or tool output.
export const recordCommand = Effect.fn("AgentRequest.recordCommand")(function* (
  command: {
    readonly resultSequence: number;
    readonly commandType: string;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
  },
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const request = yield* Current;
  if (!request || request.previous) return;
  const { threadId, commandId, commandType } = command;
  const own = events.map(({ event }) => event).filter((event) => event.threadId === threadId);
  const created = own.find((event) => event.type === "run.created");
  switch (request.tool) {
    case "t3_thread_launch":
    case "create_threads":
      if (commandType === "thread.create") {
        const target = { threadId, runId: created?.runId ?? null };
        yield* request.commit(request.tool === "create_threads" ? { threads: [target] } : target);
      }
      break;
    case "delegate_task": {
      const task = own.find(
        (event) => event.type === "subagent.updated" && event.payload.origin === "app_owned",
      );
      if (task?.type === "subagent.updated")
        yield* request.commit({
          taskId: task.payload.id,
          childThreadId: task.payload.childThreadId,
          childRunId:
            created?.runId ??
            events.find(
              ({ event }) =>
                event.type === "run.created" && event.threadId === task.payload.childThreadId,
            )?.event.runId ??
            null,
        });
      break;
    }
    case "t3_thread_send":
    case "t3_thread_send_attachments": {
      const message = own.find(
        (event) => event.type === "message.updated" && event.payload.role === "user",
      );
      if (commandType !== "message.dispatch" || message?.type !== "message.updated") return;
      const runId = message.payload.runId;
      const run = own.find(
        (event) =>
          (event.type === "run.created" || event.type === "run.updated") && event.runId === runId,
      );
      const item = own.find(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "user_message" &&
          event.payload.messageId === message.payload.id,
      );
      const intent =
        item?.type === "turn-item.updated" && item.payload.type === "user_message"
          ? item.payload.inputIntent
          : undefined;
      const delivery =
        request.restart &&
        own.some(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "run_interrupt_request" &&
            event.payload.runId !== runId,
        )
          ? "restarted"
          : !item || intent === "queued_turn"
            ? "queued"
            : intent === "turn_start"
              ? "started"
              : request.restart
                ? "restarted"
                : "steered";
      yield* request.commit({
        threadId,
        messageId: message.payload.id,
        runId,
        delivery,
        ...((run?.type === "run.created" || run?.type === "run.updated") &&
        run.payload.delegatedTaskId !== undefined
          ? { taskId: run.payload.delegatedTaskId }
          : {}),
      });
      break;
    }
    case "t3_thread_update":
      if (commandType === "thread.metadata.update")
        yield* request.commit({ threadId, commandId, sequence: command.resultSequence });
      break;
    case "t3_thread_interrupt":
      if (["thread.stop", "run.interrupt", "queued-run.cancel"].includes(commandType)) {
        const stopped = own.find(
          (event) =>
            (event.type === "run.updated" &&
              (event.payload.status === "interrupted" ||
                (commandType === "queued-run.cancel" && event.payload.status === "cancelled"))) ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              (commandType !== "thread.stop" || event.payload.providerTurnId !== null)),
        );
        yield* request.commit({ threadId, runId: stopped?.runId ?? null });
      }
      break;
    case "run_scheduled_task_now":
      if (commandType === "thread.create" || commandType === "message.dispatch")
        yield* request.commit({ threadId });
      break;
    case "task_cancel":
      if (commandType === "thread.stop" || commandType === "subagent.stop")
        yield* request.commit({ commandId });
      break;
    case "t3_environment_link": {
      const card = own.find(
        (event) => event.type === "turn-item.updated" && event.payload.type === "link_request",
      );
      if (card?.type === "turn-item.updated")
        yield* request.commit({ turnItemId: card.payload.id });
      break;
    }
  }
});
