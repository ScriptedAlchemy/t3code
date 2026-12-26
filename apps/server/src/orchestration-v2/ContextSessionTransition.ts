import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ContextTurn } from "../plugins/ContextCoordinator.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";

type StartContext = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "turnItems"
  | "attempts"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "contextHandoffs"
  | "contextTransfers"
>;

/** Only a direct, persisted user turn can authorize replacing a native conversation. */
export function transitionCoverage(current: StartContext, turn: ContextTurn) {
  const { thread } = current;
  const run = current.runs.find((candidate) => candidate.id === turn.runId);
  const attempt = current.attempts.find((candidate) => candidate.id === turn.attemptId);
  const provider = current.providerThreads.find(
    (candidate) => candidate.id === turn.providerThreadId,
  );
  const message = current.messages.find((candidate) => candidate.id === turn.messageId);
  if (
    thread.id !== turn.threadId ||
    thread.projectId !== turn.projectId ||
    thread.deletedAt !== null ||
    thread.archivedAt != null ||
    thread.historyOrigin === "v1_import" ||
    thread.lineage.parentThreadId !== null ||
    thread.forkedFrom != null ||
    thread.handoff !== undefined ||
    thread.delegatedFrom != null ||
    thread.activeProviderThreadId !== turn.providerThreadId ||
    provider?.appThreadId !== thread.id ||
    provider.forkedFrom != null ||
    provider.nativeThreadRef?.nativeId !== turn.nativeThreadId ||
    provider.status === "error" ||
    provider.status === "closed" ||
    provider.status === "archived" ||
    (provider.pendingBackgroundTasks?.length ?? 0) > 0 ||
    run?.threadId !== thread.id ||
    run.status !== "starting" ||
    run.activeAttemptId !== turn.attemptId ||
    run.userMessageId !== turn.messageId ||
    run.providerThreadId !== provider.id ||
    run.providerInstanceId !== provider.providerInstanceId ||
    run.freshContext === true ||
    run.restartContinuationOfRunId !== undefined ||
    run.manualContinuationOfRunId !== undefined ||
    run.usageLimitContinuationOfRunId !== undefined ||
    attempt?.runId !== run.id ||
    attempt.providerThreadId !== provider.id ||
    attempt.providerInstanceId !== provider.providerInstanceId ||
    attempt.reason !== "initial" ||
    attempt.status !== "pending" ||
    attempt.providerTurnId !== null ||
    message?.threadId !== thread.id ||
    message.runId !== run.id ||
    message.text !== turn.text ||
    message.role !== "user" ||
    message.createdBy !== "user" ||
    message.streaming ||
    (message.creationSource !== "web" && message.creationSource !== "mobile") ||
    message.scheduledTaskId ||
    message.senderThreadId ||
    message.linkedSender ||
    message.notification ||
    message.workflowScript ||
    message.delegatedCompletion ||
    message.context?.records.some((record) => record.kind === "response") ||
    current.providerTurns.some((item) => item.status === "running" || item.status === "pending") ||
    current.attempts.some(
      (item) => item.id !== attempt.id && (item.status === "running" || item.status === "pending"),
    ) ||
    current.contextTransfers.some((item) => item.type === "fork" || item.status === "pending") ||
    current.contextHandoffs.some(
      (item) =>
        item.status === "pending" ||
        (item.status === "ready" &&
          (item.delivery === undefined || item.delivery.status === "pending")),
    )
  )
    return undefined;

  const fromRunOrdinal = Math.max(1, contextBoundaryOrdinal(current));
  const throughRunOrdinal = run.ordinal - 1;
  if (throughRunOrdinal < fromRunOrdinal) return undefined;
  // The projection is ordered by ordinal. Counting rows alone could hide a gap or rollback.
  let next = fromRunOrdinal;
  for (const source of current.runs) {
    if (source.ordinal < fromRunOrdinal || source.id === run.id) continue;
    if (source.threadId !== thread.id || source.ordinal !== next || source.status !== "completed")
      return undefined;
    next++;
  }
  return next === run.ordinal ? { fromRunOrdinal, throughRunOrdinal } : undefined;
}
