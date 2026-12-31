// tla/task-cancel.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";

import { queuedMessageOwner } from "./queuedMessageAuthor.ts";

/**
 * What cancelling a delegated task does with the child's queued runs: `removed` leave the queue and
 * `kept` are a person's, which stay queued outside the task. Both go in the cancel's own commit,
 * because a person can edit a queued message as soon as the thread lock is released.
 */
export function planCancelledFollowUps<
  Run extends {
    readonly id: string;
    readonly userMessageId: string;
    readonly delegatedTaskId?: string | undefined;
    readonly policyWork?: unknown;
  },
  Message extends Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "authorBeforeAgentEdit" | "delegatedCompletion" | "senderThreadId"
  > & { readonly id: string },
>(input: {
  readonly pending: ReadonlyArray<Run>;
  readonly messages: ReadonlyArray<Message>;
  readonly taskId: string;
  readonly childRunId: string | null | undefined;
  readonly parentThreadId: string;
  /** The task is still open and the child was forked for it. */
  readonly answersOpenTask: boolean;
  readonly isProviderNotification: (message: Message) => boolean;
}) {
  const queued = input.pending.flatMap((run) => {
    const message = input.messages.find(({ id }) => id === run.userMessageId);
    // An answer to the open original task's question starts a run without a task id.
    const answersTask =
      input.answersOpenTask &&
      run.delegatedTaskId === undefined &&
      run.userMessageId.startsWith("async-answer:");
    const ofTask =
      answersTask || run.delegatedTaskId === input.taskId || run.id === input.childRunId;
    // Stop itself cancels a queued wake.
    return message !== undefined &&
      message.delegatedCompletion === undefined &&
      !input.isProviderNotification(message) &&
      (ofTask || message.senderThreadId === input.parentThreadId)
      ? [{ run, ofTask, persons: !answersTask && queuedMessageOwner(message) === "user" }]
      : [];
  });
  return {
    removed: queued.flatMap(({ run, persons }) => (persons ? [] : [run])),
    // A person's message stays queued, but no longer as part of this task. One that belongs to
    // another task, or to none, is left alone. Stop holds the queue in this commit.
    kept: queued.flatMap(({ run, ofTask, persons }) => {
      if (!persons || !ofTask || run.policyWork !== undefined) return [];
      const { delegatedTaskId: _, ...detached } = run;
      return [{ ...detached, queueHeld: true }];
    }),
  };
}
