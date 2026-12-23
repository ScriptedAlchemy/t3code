import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";

import type * as EffectOutbox from "./EffectOutbox.ts";
import { restartStopRequested } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/**
 * Whether a run's prompt certainly never left this host. A start stores its run as running before
 * it hands the prompt over, so any later state leaves that open.
 */
export const promptWasNeverSent = (run: Pick<OrchestrationV2Run, "status" | "startedAt">) =>
  run.status === "starting" && run.startedAt === null;

/** Shown in the thread whose prompt a restart cut. The prompt itself stays in that thread. */
export const unattendedPromptNotice = (prompt: string, trigger: "startup" | "shutdown") => {
  const label = reportLabel(prompt);
  return `T3 Code ${trigger === "startup" ? "restarted" : "shut down"} while sending this prompt, so the agent may already have it. It was not sent again. Check what was done first. To run it again, press Resume, or copy the prompt from this thread and send it.${label === undefined ? "" : ` Prompt: "${label}"`}`;
};

const WAKE_MESSAGE_PREFIX = "message:unattended-prompt:";

/** Recovery treats this wake as an unattended prompt too, unlike other notifications. */
export const isUnattendedPromptWake = (messageId: MessageId) =>
  messageId.startsWith(WAKE_MESSAGE_PREFIX);

/**
 * Tells the agent that sent a prompt that a restart cut it. A parent hears through its delegated
 * task instead. The command id makes a repeat after another restart do nothing.
 */
export const reportUnattendedPrompt = Effect.fn("UnattendedPrompt.reportUnattendedPrompt")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly awaitSettled: EffectOutbox.EffectOutboxV2["Service"]["awaitSettled"];
  }) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const ids = { threadId: input.threadId, runId: input.runId };
    const skip = (reason: string) =>
      Effect.logInfo("orchestration-v2.unattended-prompt.sender-not-woken", { ...ids, reason });
    const receiver = yield* threads.getThreadRecords(input.threadId, ["runs"], {
      runIds: [input.runId],
    });
    const run = receiver.runs.find((candidate) => candidate.id === input.runId);
    if (run === undefined) return yield* skip("run-not-found");
    const { messages } = yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    const senderThreadId = message?.senderThreadId;
    if (message === undefined || senderThreadId === undefined) return yield* skip("no-sender");
    if (senderThreadId === input.threadId) return yield* skip("same-thread");
    const shell = yield* threads.getThreadShell(senderThreadId);
    if (shell === null || shell.deletedAt !== null) return yield* skip("deleted");
    // A sender cut by the same restart resumes first; newer work would cancel that.
    const cut = latestExecutedRun((yield* threads.getThreadRecords(senderThreadId, ["runs"])).runs);
    if (cut !== null)
      yield* input
        .awaitSettled(`effect:restart-continuation:${cut.id}`)
        .pipe(Effect.timeout("30 seconds"));
    const sender = yield* threads.getThreadRecords(senderThreadId, ["runs"]);
    if (sender.thread.deletedAt !== null) return yield* skip("deleted");
    if (sender.thread.archivedAt !== null) return yield* skip("archived");
    if (sender.thread.settledOverride === "settled") return yield* skip("settled");
    const latest = latestExecutedRun(sender.runs);
    if (
      latest !== null &&
      (yield* restartStopRequested(threads.getThreadRecords, sender.thread, latest))
    )
      return yield* skip("stopped");
    const label = reportLabel(message.text);
    const named = label === undefined ? "A prompt you sent" : `The prompt you sent ("${label}")`;
    const text = `${named} to thread ${input.threadId} was cut when T3 Code restarted. The agent there may already have it, so it was not sent again. Read that thread with t3_thread_read and check what was done before you decide whether to send it again.`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:unattended-prompt:${run.id}`),
      threadId: senderThreadId,
      messageId: MessageId.make(`${WAKE_MESSAGE_PREFIX}${run.id}`),
      text,
      notification: {
        source: { kind: "system" },
        outcome: "failed",
        summary: "A restart cut a prompt this thread sent",
        detail: text,
      },
      attachments: [],
      // A busy sender reads this after its current turn.
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  },
);
