import type {
  NodeId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { delegatedTaskRuns } from "./RestartBackgroundNote.ts";

/**
 * A person wrote in this run, so a parent's Stop leaves it. The plugin's own prompt carries its
 * parent's author, so it counts only once a person has edited it.
 */
const personWroteIn = (
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): boolean =>
  messages.some(
    (message) =>
      message.runId === run.id &&
      message.role === "user" &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined &&
      message.notification === undefined &&
      message.delegatedCompletion === undefined &&
      (message.id !== run.userMessageId ||
        (run.policyWork === undefined &&
          !DateTime.Equivalence(message.createdAt, message.updatedAt))),
  );

/** Every run a plugin's task has in its child: its own, its follow-ups and their wakes. */
export function policyChildRuns(
  child: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  },
  taskId: NodeId,
): ReadonlyArray<{ readonly run: OrchestrationV2Run; readonly personal: boolean }> {
  return delegatedTaskRuns(child, taskId).map((run) => ({
    run,
    personal: personWroteIn(run, child.messages),
  }));
}
