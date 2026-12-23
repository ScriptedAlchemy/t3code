import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";

import type * as EffectOutbox from "./EffectOutbox.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { UNATTENDED_PROMPT_WAKE_PREFIX } from "./UnattendedPrompt.ts";

/**
 * Tells the agent that sent a prompt that a restart cut it. A parent hears through its delegated
 * task instead. The command id makes a repeat after another restart do nothing, and the
 * orchestrator drops the wake if the sender was closed or stopped by the time it arrives.
 */
export const reportUnattendedPrompt = Effect.fn("UnattendedPromptReport.reportUnattendedPrompt")(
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
    const label = reportLabel(message.text);
    const named = label === undefined ? "A prompt you sent" : `The prompt you sent ("${label}")`;
    const text = `${named} to thread ${input.threadId} was cut when T3 Code restarted. The agent there may already have it, so it was not sent again. Read that thread with t3_thread_read and check what was done before you decide whether to send it again.`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:unattended-prompt:${run.id}`),
      threadId: senderThreadId,
      messageId: MessageId.make(`${UNATTENDED_PROMPT_WAKE_PREFIX}${run.id}`),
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
