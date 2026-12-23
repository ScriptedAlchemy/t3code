import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { delegatedTaskRuns } from "./RestartBackgroundNote.ts";

type Child = {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
};

/** A restart replaces a run, but the turn still belongs to whoever wrote in it. */
export function personalRunIds(child: Child): ReadonlySet<RunId> {
  const runs = new Map(child.runs.map((run) => [run.id, run]));
  const personal = new Set<RunId>();
  for (const message of child.messages) {
    if (
      message.runId === null ||
      message.role !== "user" ||
      message.createdBy !== "user" ||
      message.scheduledTaskId !== undefined ||
      message.linkedSender !== undefined ||
      message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.idleCompaction !== undefined
    )
      continue;
    const run = runs.get(message.runId);
    if (run === undefined) continue;
    // A delegated prompt can inherit the parent's user author. A saved edit releases policy
    // ownership, but older edits can retain the original sender.
    if (
      message.id === run.userMessageId &&
      (run.policyWork !== undefined ||
        (message.senderThreadId !== undefined &&
          DateTime.Equivalence(message.createdAt, message.updatedAt)))
    )
      continue;
    personal.add(run.id);
  }
  // A continuation always has a later ordinal. Follow only restart links, never a wake's parent.
  for (const run of child.runs) {
    if (
      run.restartContinuationOfRunId !== undefined &&
      personal.has(run.restartContinuationOfRunId)
    )
      personal.add(run.id);
  }
  return personal;
}

/** A delegated grandchild's initial run, unlike a plugin's, carries no task id. */
export function policyChildRuns(
  child: Child & { readonly thread: OrchestrationV2AppThread },
  task: OrchestrationV2Subagent,
): ReadonlyArray<OrchestrationV2Run> {
  if (
    task.policyOwnership === undefined &&
    child.thread.forkedFrom?.type === "node" &&
    child.thread.forkedFrom.nodeId === task.id
  )
    return child.runs.filter(
      (run) => run.delegatedTaskId === undefined || run.delegatedTaskId === task.id,
    );
  return delegatedTaskRuns(child, task.id);
}
