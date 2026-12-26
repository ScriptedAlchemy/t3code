import * as NodeAssert from "node:assert/strict";

import { MessageId, RunId, ThreadId, type NodeId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPolicyApproval, ThreadPolicyState } from "@t3tools/contracts/threadPolicy";
import {
  policyRecoveryDomain,
  policyRecoveryFollowUp,
  policyRecoveryKind,
  policyRecoveryIdentity,
  policyRecoveryPrompts,
  policyRecoveryTask,
} from "@t3tools/plugin-thread-context/policy-recovery-metadata";
import * as Schema from "effect/Schema";

export const unrelatedPrompt = "Keep this unrelated request";

export const policyRecoverySelection = {
  kind: {
    pluginId: policyRecoveryIdentity.pluginId,
    localId: policyRecoveryKind.localId,
    contractVersion: policyRecoveryKind.contractVersion,
  },
  configVersion: policyRecoveryKind.configVersion,
  config: {},
};

type RunIdentity = Pick<OrchestrationV2Run, "id" | "userMessageId"> & {
  readonly policyWork?: OrchestrationV2Run["policyWork"] | undefined;
};

export const runIdentity = (run: OrchestrationV2Run): RunIdentity => ({
  id: run.id,
  userMessageId: run.userMessageId,
  policyWork: run.policyWork,
});

/** What the first launch created. Later launches must find the same identities. */
export interface PolicyRecoveryBaseline {
  readonly childThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly runs: {
    readonly parent: RunIdentity;
    readonly initial: RunIdentity;
    readonly queued: RunIdentity;
    readonly unrelated: RunIdentity;
  };
  readonly proposals: {
    readonly stop: ThreadPolicyApproval;
    readonly decline: ThreadPolicyApproval;
    readonly restore: ThreadPolicyApproval;
  };
}

export type PolicyRecoveryStage = "available" | "missing" | "stopped" | "restored" | "approved";

interface ObservedThread {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly approvals: ReadonlyArray<ThreadPolicyApproval>;
  readonly policy: ThreadPolicyState;
}

export interface PolicyRecoveryObservation {
  readonly stop: ObservedThread;
  readonly decline: ObservedThread;
  readonly restore: ObservedThread;
  readonly child: OrchestrationV2ThreadProjection;
  readonly restoredChild?: OrchestrationV2ThreadProjection | undefined;
}

const evidencePrefix = "T3_FIXTURE_EVIDENCE:";
const decodeProviderInput = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      phase: Schema.Literals(["start", "steer"]),
      threadId: ThreadId,
      runId: RunId,
      providerTurnId: Schema.String,
      messageId: MessageId,
      messageText: Schema.String,
    }),
  ),
);

/** The inputs the provider reported receiving, in transcript order. */
export const providerInputs = (projection: OrchestrationV2ThreadProjection) =>
  projection.messages
    .filter((message) => message.role === "assistant" && message.text.startsWith(evidencePrefix))
    .map((message) => ({
      ...decodeProviderInput(message.text.slice(evidencePrefix.length)),
      receivedAt: message.createdAt,
    }));

export const providerStarts = (projection: OrchestrationV2ThreadProjection) =>
  providerInputs(projection).filter((input) => input.phase === "start");

export const completionNotices = (projection: OrchestrationV2ThreadProjection) =>
  projection.visibleTurnItems.flatMap(({ item }) =>
    item.type === "notification" && item.source.kind === "delegated_task"
      ? [{ runId: item.runId, taskIds: item.source.taskIds }]
      : [],
  );

const requireRun = (
  projection: OrchestrationV2ThreadProjection,
  original: RunIdentity,
  label: string,
) => {
  const run = projection.runs.find((candidate) => candidate.id === original.id);
  NodeAssert.ok(run, `${label} is retained.`);
  NodeAssert.equal(run.userMessageId, original.userMessageId, `${label} keeps its message ID.`);
  NodeAssert.deepEqual(run.policyWork, original.policyWork, `${label} keeps its policy work.`);
  return run;
};

/** The provider received this run's original input once, in the only turn the run has. */
const assertDelivered = (
  projection: OrchestrationV2ThreadProjection,
  original: RunIdentity,
  text: string,
  label: string,
) => {
  const run = requireRun(projection, original, label);
  const runId = run.id;
  const message = projection.messages.find((item) => item.id === run.userMessageId);
  NodeAssert.equal(message?.text, text, `${label} keeps its original message.`);
  const starts = providerStarts(projection).filter((input) => input.runId === runId);
  NodeAssert.equal(starts.length, 1, `${label} reached the provider once.`);
  const input = starts[0]!;
  NodeAssert.equal(input.threadId, projection.thread.id, `${label} ran in its own thread.`);
  NodeAssert.equal(input.messageId, run.userMessageId, `${label} sent its original message ID.`);
  NodeAssert.ok(input.messageText.endsWith(text), `${label} sent its original text.`);
  const attempts = new Set(
    projection.attempts.filter((item) => item.runId === runId).map((item) => item.id),
  );
  NodeAssert.deepEqual(
    projection.providerTurns
      .filter((turn) => turn.runAttemptId !== null && attempts.has(turn.runAttemptId))
      .map((turn) => turn.id),
    [input.providerTurnId],
    `${label} has one provider turn.`,
  );
  return run;
};

/** Queued work that never reached the provider. */
const assertUndelivered = (
  projection: OrchestrationV2ThreadProjection,
  original: RunIdentity,
  expected: { readonly status: "queued" | "cancelled"; readonly held?: boolean },
  text: string,
  label: string,
) => {
  const run = requireRun(projection, original, label);
  const runId = run.id;
  NodeAssert.equal(run.status, expected.status, `${label} is ${expected.status}.`);
  NodeAssert.equal(run.startedAt, null, `${label} never started.`);
  if (expected.held !== undefined)
    NodeAssert.equal(run.queueHeld === true, expected.held, `${label} has the expected hold.`);
  NodeAssert.ok(
    providerStarts(projection).every(
      (input) => input.runId !== runId && input.messageId !== run.userMessageId,
    ),
    `${label} never reached the provider.`,
  );
  if (expected.status === "queued") {
    const message = projection.messages.find((item) => item.id === run.userMessageId);
    NodeAssert.equal(message?.text, text, `${label} keeps its original message.`);
    return;
  }
  NodeAssert.ok(
    projection.messages.every(
      (message) => message.id !== run.userMessageId && message.runId !== runId,
    ),
    `${label} left no message.`,
  );
  for (const { item } of projection.visibleTurnItems) {
    if (item.type !== "user_message") continue;
    NodeAssert.notEqual(item.messageId, run.userMessageId, `${label} left no input by message.`);
    NodeAssert.notEqual(item.runId, runId, `${label} left no input by run.`);
  }
};

const assertApproval = (
  thread: ObservedThread,
  original: ThreadPolicyApproval,
  status: ThreadPolicyApproval["status"],
  label: string,
) => {
  NodeAssert.equal(thread.approvals.length, 1, `${label} has one stored approval.`);
  const stored = thread.approvals[0]!;
  const { resolvedAt, resultSequence, ...request } = stored;
  NodeAssert.equal(stored.status, status, `${label} is ${status}.`);
  if (status === "pending") NodeAssert.deepEqual(stored, original, `${label} is unchanged.`);
  else {
    NodeAssert.ok(resolvedAt, `${label} records when it was resolved.`);
    NodeAssert.deepEqual(
      { ...request, status: "pending" },
      original,
      `${label} keeps the original request.`,
    );
    if (status !== "cancelled")
      NodeAssert.equal(typeof resultSequence, "number", `${label} records its response.`);
  }
  // The transcript card omits only the response sequence.
  const { resultSequence: _sequence, ...expectedCard } = stored;
  NodeAssert.deepEqual(
    thread.projection.visibleTurnItems.flatMap(({ item }) =>
      item.type === "system_notice" && item.policyApproval ? [item.policyApproval] : [],
    ),
    [expectedCard],
    `${label} shows exactly its stored card.`,
  );
};

const assertInert = ({ projection }: ObservedThread, label: string) => {
  for (const key of ["runs", "messages", "subagents", "providerTurns"] as const)
    NodeAssert.equal(projection[key].length, 0, `${label} created no ${key}.`);
};

const soleTask = (
  parent: OrchestrationV2ThreadProjection,
  child: OrchestrationV2ThreadProjection,
  sourceRunId: RunId,
  label: string,
) => {
  NodeAssert.equal(parent.subagents.length, 1, `${label} has one delegated task.`);
  const task = parent.subagents[0]!;
  NodeAssert.equal(task.runId, sourceRunId, `${label} belongs to its source run.`);
  NodeAssert.equal(task.childThreadId, child.thread.id, `${label} links its child.`);
  NodeAssert.equal(
    child.thread.lineage.parentThreadId,
    parent.thread.id,
    `${label} keeps its child under its parent.`,
  );
  NodeAssert.deepEqual(
    task.policyOwnership,
    {
      pluginId: policyRecoveryIdentity.pluginId,
      domainId: policyRecoveryDomain.localId,
      kindLocalId: policyRecoveryKind.localId,
      kindContractVersion: policyRecoveryKind.contractVersion,
      bindingRevision: 2,
      key: "review",
    },
    `${label} keeps its policy owner.`,
  );
  return task;
};

/** Checks one launch's public state against what the first launch recorded. */
export function checkPolicyRecovery(
  stage: PolicyRecoveryStage,
  baseline: PolicyRecoveryBaseline,
  observed: PolicyRecoveryObservation,
) {
  const { stop, decline, restore, child } = observed;
  const first = stage === "available";
  const settled = stage === "stopped" || stage === "restored" || stage === "approved";
  const codeAvailable = first || stage === "restored" || stage === "approved";

  for (const [name, thread] of Object.entries({ stop, decline, restore })) {
    NodeAssert.deepEqual(
      thread.policy.binding,
      { ...policyRecoverySelection, revision: 2 },
      `The ${name} thread keeps its policy.`,
    );
    NodeAssert.deepEqual(
      thread.policy.availability,
      codeAvailable ? { available: true } : { available: false, reason: "unavailable" },
      `The ${name} thread reports whether its policy code is available.`,
    );
  }

  NodeAssert.deepEqual(
    stop.projection.runs.map((run) => run.id),
    [baseline.runs.parent.id],
    "The stopped thread has only its original run.",
  );
  const parentRun = assertDelivered(
    stop.projection,
    baseline.runs.parent,
    policyRecoveryPrompts.delegate,
    "The original request",
  );
  const heldTask = soleTask(stop.projection, child, parentRun.id, "The held review");
  NodeAssert.equal(heldTask.id, baseline.taskId, "The held review keeps its task ID.");
  NodeAssert.deepEqual(
    child.runs.map((run) => run.id).toSorted(),
    [baseline.runs.initial.id, baseline.runs.queued.id, baseline.runs.unrelated.id].toSorted(),
    "The owned child has only its original runs.",
  );
  const initial = assertDelivered(
    child,
    baseline.runs.initial,
    policyRecoveryTask(policyRecoveryPrompts.delegate),
    "The owned child's first run",
  );
  for (const run of [parentRun, initial])
    NodeAssert.equal(
      run.status,
      first ? "running" : "cancelled",
      "Started work is running, or cancelled once its backend has stopped.",
    );
  assertUndelivered(
    child,
    baseline.runs.queued,
    first ? { status: "queued" } : { status: "cancelled" },
    policyRecoveryFollowUp,
    "The owned follow-up",
  );
  assertUndelivered(
    child,
    baseline.runs.unrelated,
    { status: "queued", ...(first ? {} : { held: true }) },
    unrelatedPrompt,
    "The unrelated request",
  );

  assertApproval(
    stop,
    baseline.proposals.stop,
    settled ? "cancelled" : "pending",
    "The stopped proposal",
  );
  assertApproval(
    decline,
    baseline.proposals.decline,
    settled ? "declined" : "pending",
    "The declined proposal",
  );
  assertInert(decline, "The declined proposal");
  assertApproval(
    restore,
    baseline.proposals.restore,
    stage === "approved" ? "approved" : "pending",
    "The restored proposal",
  );
  if (stage !== "approved") {
    assertInert(restore, "The restored proposal");
    return;
  }

  const { restoredChild } = observed;
  NodeAssert.ok(restoredChild, "The approved proposal created a child.");
  const users = restore.projection.messages.filter(
    (message) => message.role === "user" && message.createdBy === "user",
  );
  NodeAssert.equal(users.length, 1, "Approval restores one user message.");
  const sources = restore.projection.runs.filter((run) => run.userMessageId === users[0]!.id);
  NodeAssert.equal(sources.length, 1, "Approval starts one source run.");
  const source = assertDelivered(
    restore.projection,
    sources[0]!,
    policyRecoveryPrompts.propose,
    "The approved request",
  );
  NodeAssert.equal(source.status, "completed", "The approved request completes.");
  const task = soleTask(restore.projection, restoredChild, source.id, "The approved review");
  NodeAssert.equal(restoredChild.runs.length, 1, "The approved child runs once.");
  const execution = assertDelivered(
    restoredChild,
    restoredChild.runs[0]!,
    policyRecoveryTask(policyRecoveryPrompts.propose),
    "The approved child",
  );
  NodeAssert.equal(execution.status, "completed", "The approved child completes.");
  NodeAssert.equal(
    execution.policyWork?.commandId,
    baseline.proposals.restore.sourceCommandId,
    "The child belongs to the command that made the proposal.",
  );
  const wakes = restore.projection.runs.filter((run) => run.id !== source.id);
  NodeAssert.equal(wakes.length, 1, "The child's completion wakes its parent once.");
  const wake = wakes[0]!;
  NodeAssert.equal(wake.status, "completed", "The wake completes.");
  NodeAssert.equal(task.completionDelivery?.state, "delivered", "The completion is delivered.");
  NodeAssert.deepEqual(
    completionNotices(restore.projection),
    [{ runId: wake.id, taskIds: [task.id] }],
    "The transcript shows one completion notice.",
  );
  NodeAssert.deepEqual(
    providerStarts(restore.projection).map((input) => input.runId),
    [source.id, wake.id],
    "The provider received only the request and one completion.",
  );
}
