import {
  BUILTIN_CHAT_POLICY_BINDING,
  ThreadPolicyRefusal,
  threadPolicyBindingOf,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type RunId,
  type ThreadPolicyActiveExecution,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import {
  FEATURE_THREAD_RELATED_EXECUTION_LIMIT,
  FEATURE_THREAD_RELATED_WORK_LIMIT,
  type FeatureThreadRelatedWorkSnapshot,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DomainStore from "./DomainStore.ts";

const settledExecutionStatuses: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

export const captureRelatedWork = Effect.fn("ThreadPolicyRelatedWork.capture")(function* (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly binding: ThreadPolicyBinding;
  readonly domainId: string;
  readonly coreRevisions: ReadonlyArray<DomainStore.CoreRevision>;
  readonly supportsRelatedWorkInterrupts: boolean;
  readonly supportsInitialRelatedWork: boolean;
}) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const domains = yield* DomainStore.DomainStore;
  const { thread, binding } = input;
  const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
    new ThreadPolicyRefusal({ threadId: thread.id, reason });
  const unavailable = () => refusal("unavailable");
  const revisions = new Map(input.coreRevisions.map((entry) => [entry.threadId, entry]));
  const relatedWork: Array<FeatureThreadRelatedWorkSnapshot[number]> = [];
  if (!revisions.has(thread.id)) return yield* refusal("invalid-decision");
  const stored = yield* projections.findThread(thread.id).pipe(Effect.mapError(unavailable));
  if (stored === null || stored.settledOverride === "settled")
    return { relatedWork, coreRevisions: [...revisions.values()] };
  const owner = {
    pluginId: binding.kind.pluginId,
    domainId: input.domainId,
    kindLocalId: binding.kind.localId,
    kindContractVersion: binding.kind.contractVersion,
    bindingRevision: binding.revision,
  };
  const parent = yield* projections
    .getThreadRecords(thread.id, ["subagents"], {
      subagentPolicyOwner: owner,
      subagentLimit: FEATURE_THREAD_RELATED_WORK_LIMIT + 1,
    })
    .pipe(Effect.mapError(unavailable));
  if (parent.subagents.length > FEATURE_THREAD_RELATED_WORK_LIMIT)
    return yield* refusal("invalid-decision");
  const children = [
    ...new Set(
      parent.subagents.flatMap((task) => (task.childThreadId === null ? [] : [task.childThreadId])),
    ),
  ];
  if (new Set([...revisions.keys(), ...children]).size > 32)
    return yield* refusal("invalid-decision");
  // Read child revisions before their state; the final domain commit rejects any intervening write.
  const childRevisions = yield* domains
    .coreRevisions(children.filter((id) => !revisions.has(id)))
    .pipe(Effect.mapError(unavailable));
  for (const entry of childRevisions) revisions.set(entry.threadId, entry);
  let executionCount = 0;
  for (const task of parent.subagents) {
    if (task.runId === null || task.childThreadId === null || task.policyOwnership === undefined)
      return yield* refusal("invalid-decision");
    const run = yield* projections.getRun(thread.id, task.runId).pipe(Effect.mapError(unavailable));
    if (
      run === undefined ||
      run.status === "queued" ||
      run.status === "cancelled" ||
      run.status === "interrupted" ||
      run.status === "failed" ||
      run.status === "rolled_back" ||
      (run.delegatedCompletion !== undefined && run.delegatedCompletion.disposition !== "open") ||
      (yield* projections
        .hasRunInterruptRequest(thread.id, task.runId)
        .pipe(Effect.mapError(unavailable)))
    )
      continue;
    const childThread = yield* projections
      .getThread(task.childThreadId)
      .pipe(Effect.mapError(unavailable));
    if (childThread.forkedFrom?.type !== "node" || childThread.forkedFrom.nodeId !== task.id)
      continue;
    const kind = threadPolicyBindingOf(childThread).kind;
    const builtin = BUILTIN_CHAT_POLICY_BINDING.kind;
    if (
      childThread.id === thread.id ||
      childThread.projectId !== thread.projectId ||
      childThread.deletedAt !== null ||
      childThread.archivedAt !== null ||
      childThread.settledOverride === "settled" ||
      childThread.lineage.relationshipToParent !== "subagent" ||
      childThread.lineage.parentThreadId !== thread.id ||
      kind.pluginId !== builtin.pluginId ||
      kind.localId !== builtin.localId ||
      kind.contractVersion !== builtin.contractVersion
    )
      return yield* refusal("invalid-decision");
    const child = yield* projections
      .getThreadRecords(task.childThreadId, ["runs"], {
        runPolicyWork: {
          parentThreadId: thread.id,
          parentRunId: task.runId,
          taskId: task.id,
          owner: task.policyOwnership,
          includeInitial: input.supportsInitialRelatedWork,
        },
        runLimit: FEATURE_THREAD_RELATED_EXECUTION_LIMIT - executionCount + 1,
      })
      .pipe(Effect.mapError(unavailable));
    executionCount += child.runs.length;
    if (executionCount > FEATURE_THREAD_RELATED_EXECUTION_LIMIT)
      return yield* refusal("invalid-decision");
    const active = new Map<RunId, ThreadPolicyActiveExecution>();
    const candidates = input.supportsRelatedWorkInterrupts
      ? child.runs.filter(
          (execution) =>
            execution.status === "running" &&
            execution.activeAttemptId !== null &&
            execution.providerThreadId !== null,
        )
      : [];
    if (candidates.length > 0) {
      const { attempts } = yield* projections
        .getThreadRecords(task.childThreadId, ["attempts"], {
          attemptIds: candidates.flatMap((execution) =>
            execution.activeAttemptId === null ? [] : [execution.activeAttemptId],
          ),
        })
        .pipe(Effect.mapError(unavailable));
      const { providerThreads, providerTurns } = yield* projections
        .getThreadRecords(task.childThreadId, ["providerThreads", "providerTurns"], {
          providerThreadIds: candidates.flatMap((execution) =>
            execution.providerThreadId === null ? [] : [execution.providerThreadId],
          ),
          providerTurnAttemptIds: attempts.map((attempt) => attempt.id),
          providerTurnThreadIds: candidates.flatMap((execution) =>
            execution.providerThreadId === null ? [] : [execution.providerThreadId],
          ),
          providerTurnStatuses: ["running"],
          providerTurnLimit: FEATURE_THREAD_RELATED_EXECUTION_LIMIT + 1,
        })
        .pipe(Effect.mapError(unavailable));
      if (providerTurns.length > FEATURE_THREAD_RELATED_EXECUTION_LIMIT)
        return yield* refusal("invalid-decision");
      for (const execution of candidates) {
        const attempt = attempts.find((entry) => entry.id === execution.activeAttemptId);
        const providerThread = providerThreads.find(
          (entry) => entry.id === execution.providerThreadId,
        );
        const turns = providerTurns.filter(
          (entry) =>
            entry.runAttemptId === execution.activeAttemptId &&
            entry.providerThreadId === execution.providerThreadId &&
            entry.status === "running",
        );
        const turn = turns.length === 1 ? turns[0] : undefined;
        if (
          attempt === undefined ||
          attempt.runId !== execution.id ||
          attempt.status !== "running" ||
          attempt.providerThreadId !== execution.providerThreadId ||
          attempt.providerInstanceId !== execution.providerInstanceId ||
          attempt.rootNodeId !== execution.rootNodeId ||
          providerThread === undefined ||
          providerThread.appThreadId !== task.childThreadId ||
          providerThread.providerInstanceId !== execution.providerInstanceId ||
          providerThread.providerSessionId === null ||
          turn === undefined ||
          (attempt.providerTurnId !== null && attempt.providerTurnId !== turn.id) ||
          turn.nodeId !== execution.rootNodeId ||
          turn.status !== "running" ||
          turn.runAttemptId !== attempt.id ||
          turn.providerThreadId !== providerThread.id
        )
          continue;
        active.set(execution.id, {
          attemptId: attempt.id,
          providerThreadId: providerThread.id,
          providerTurnId: turn.id,
        });
      }
    }
    const executions: Array<FeatureThreadRelatedWorkSnapshot[number]["executions"][number]> = [];
    for (const execution of child.runs) {
      if (execution.policyWork === undefined) return yield* refusal("invalid-decision");
      // A settled execution can no longer be cancelled or interrupted, so it is not sent to the
      // plugin; otherwise a long-lived child's history would exhaust the callback budget.
      if (settledExecutionStatuses.has(execution.status)) continue;
      const activeExecution = active.get(execution.id);
      executions.push({
        key: execution.policyWork.key,
        runId: execution.id,
        messageId: execution.userMessageId,
        status: execution.status,
        ...(execution.policyWork.origin === undefined
          ? {}
          : { origin: execution.policyWork.origin }),
        ...(activeExecution === undefined ? {} : { active: activeExecution }),
      });
    }
    relatedWork.push({
      target: {
        parentRunId: task.runId,
        taskId: task.id,
        childThreadId: task.childThreadId,
        key: task.policyOwnership.key,
      },
      status: task.status,
      executions,
    });
  }
  return { relatedWork, coreRevisions: [...revisions.values()] };
});
