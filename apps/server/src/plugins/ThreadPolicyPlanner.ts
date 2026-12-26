import {
  CommandId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import {
  ThreadPolicyRefusal,
  type ThreadPolicyBinding,
  type ThreadPolicyActiveExecution,
  type ThreadPolicyWorkOwner,
  type ThreadPolicyRunWork,
} from "@t3tools/contracts/threadPolicy";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import {
  FEATURE_THREAD_RELATED_EXECUTION_LIMIT,
  FEATURE_THREAD_RELATED_WORK_LIMIT,
  type FeatureThreadRelatedWorkSnapshot,
} from "@t3tools/plugin-api/feature-thread-policy";

import { stableId } from "./DomainPlanner.ts";

interface PreparedRelatedWork {
  readonly intent: Extract<FeatureHostIntent, { readonly type: "related-work.create" }>;
  readonly commandId: CommandId;
  readonly owner: ThreadPolicyWorkOwner;
}

export type PreparedRelatedWorkOperation =
  | {
      readonly type: "enqueue";
      readonly intent: Extract<FeatureHostIntent, { readonly type: "related-work.enqueue" }>;
      readonly commandId: CommandId;
      readonly policyWork: Omit<ThreadPolicyRunWork, "queuedOrdinal">;
    }
  | {
      readonly type: "cancel";
      readonly intent: Extract<FeatureHostIntent, { readonly type: "related-work.cancel" }>;
      readonly commandId: CommandId;
      readonly owner: ThreadPolicyWorkOwner;
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly origin?: "create";
    }
  | ({
      readonly type: "interrupt";
      readonly intent: Extract<FeatureHostIntent, { readonly type: "related-work.interrupt" }>;
      readonly commandId: CommandId;
      readonly sourceCommandId: CommandId;
      readonly owner: ThreadPolicyWorkOwner;
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly origin?: "create";
    } & ThreadPolicyActiveExecution);

type RelatedWorkOperationIntent = PreparedRelatedWorkOperation["intent"];
type RelatedWorkInterruptIntent = Extract<
  RelatedWorkOperationIntent,
  { readonly type: "related-work.interrupt" }
>;

export function relatedWorkOperationCommandId(
  parentThreadId: ThreadId,
  owner: ThreadPolicyWorkOwner,
  intent:
    | Pick<
        Exclude<RelatedWorkOperationIntent, RelatedWorkInterruptIntent>,
        "type" | "target" | "key"
      >
    | RelatedWorkInterruptIntent,
): CommandId {
  const { target } = intent;
  return CommandId.make(
    stableId(
      "thread-policy-work-operation",
      intent.type,
      parentThreadId,
      target.parentRunId,
      target.taskId,
      target.childThreadId,
      owner.pluginId,
      owner.domainId,
      owner.kindLocalId,
      owner.kindContractVersion,
      String(owner.bindingRevision),
      owner.key,
      intent.key,
      ...(intent.type === "related-work.interrupt"
        ? [intent.runId, intent.attemptId, intent.providerThreadId, intent.providerTurnId]
        : []),
    ),
  );
}

function workOwner(
  binding: ThreadPolicyBinding,
  domainId: string,
  key: string,
): ThreadPolicyWorkOwner {
  return {
    pluginId: binding.kind.pluginId,
    domainId,
    kindLocalId: binding.kind.localId,
    kindContractVersion: binding.kind.contractVersion,
    bindingRevision: binding.revision,
    key,
  };
}

/**
 * The snapshot entries a plan's control intents point at. A proposal stays valid while unrelated
 * children settle; only a targeted child whose captured state changed makes it stale.
 */
export function referencedRelatedWork(
  intents: ReadonlyArray<FeatureHostIntent>,
  relatedWork: FeatureThreadRelatedWorkSnapshot | undefined,
): FeatureThreadRelatedWorkSnapshot {
  if (relatedWork === undefined) return [];
  return intents.flatMap((intent) => {
    if (
      intent.type !== "related-work.enqueue" &&
      intent.type !== "related-work.cancel" &&
      intent.type !== "related-work.interrupt"
    )
      return [];
    const { target } = intent;
    return relatedWork.filter(
      (work) =>
        work.target.parentRunId === target.parentRunId &&
        work.target.taskId === target.taskId &&
        work.target.childThreadId === target.childThreadId &&
        work.target.key === target.key,
    );
  });
}

export function prepareRelatedWorkOperations(input: {
  readonly binding: ThreadPolicyBinding;
  readonly domainId: string;
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly intents: ReadonlyArray<FeatureHostIntent>;
  readonly relatedWork: FeatureThreadRelatedWorkSnapshot;
  readonly supportsRelatedWork: boolean;
  readonly supportsRelatedWorkInterrupts: boolean;
  readonly supportsInitialRelatedWork: boolean;
}): ReadonlyArray<PreparedRelatedWorkOperation> {
  // Settled executions still occupy the next snapshot. Reserve space for the entire plan
  // so that the parent can keep sending commands, including cancellation at the limit.
  const recorded = input.relatedWork.reduce((count, work) => count + work.executions.length, 0);
  const added = input.intents.filter(
    (intent) =>
      intent.type === "related-work.enqueue" ||
      (intent.type === "related-work.create" && intent.initialExecutionKey !== undefined),
  ).length;
  if (recorded + added > FEATURE_THREAD_RELATED_EXECUTION_LIMIT)
    throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "invalid-decision" });

  const operations: PreparedRelatedWorkOperation[] = [];
  const keys = new Set<string>();
  for (const intent of input.intents) {
    if (
      intent.type !== "related-work.enqueue" &&
      intent.type !== "related-work.cancel" &&
      intent.type !== "related-work.interrupt"
    )
      continue;
    const { target } = intent;
    const key = JSON.stringify([target.taskId, intent.key]);
    if (
      !input.supportsRelatedWork ||
      (intent.type === "related-work.interrupt" && !input.supportsRelatedWorkInterrupts) ||
      keys.has(key)
    )
      throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "invalid-decision" });
    keys.add(key);
    const matches = input.relatedWork.filter(
      (work) =>
        work.target.parentRunId === target.parentRunId &&
        work.target.taskId === target.taskId &&
        work.target.childThreadId === target.childThreadId &&
        work.target.key === target.key,
    );
    const work = matches[0];
    if (matches.length !== 1 || work === undefined || target.childThreadId === input.threadId)
      throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "invalid-decision" });
    if (!["idle", "pending", "running", "waiting"].includes(work.status))
      throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "busy" });
    const owner = workOwner(input.binding, input.domainId, target.key);
    const commandId = relatedWorkOperationCommandId(input.threadId, owner, intent);
    const executions = work.executions.filter((execution) => execution.key === intent.key);
    if (intent.type === "related-work.enqueue") {
      if (executions.length !== 0)
        throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "invalid-decision" });
      operations.push({
        type: "enqueue",
        intent,
        commandId,
        policyWork: {
          parentThreadId: input.threadId,
          parentRunId: target.parentRunId,
          taskId: target.taskId,
          owner,
          key: intent.key,
          commandId: input.commandId,
        },
      });
      continue;
    }
    const execution = executions[0];
    if (executions.length !== 1 || execution === undefined || execution.runId !== intent.runId)
      throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "invalid-decision" });
    if (execution.origin === "create" && !input.supportsInitialRelatedWork)
      throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "invalid-decision" });
    if (intent.type === "related-work.interrupt") {
      if (execution.status !== "running" || execution.active === undefined)
        throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "busy" });
      if (
        execution.active.attemptId !== intent.attemptId ||
        execution.active.providerThreadId !== intent.providerThreadId ||
        execution.active.providerTurnId !== intent.providerTurnId
      )
        throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "invalid-decision" });
      operations.push({
        type: "interrupt",
        intent,
        commandId,
        sourceCommandId: input.commandId,
        owner,
        runId: execution.runId,
        messageId: execution.messageId,
        ...(execution.origin === undefined ? {} : { origin: execution.origin }),
        ...execution.active,
      });
      continue;
    }
    if (execution.status !== "queued")
      throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "busy" });
    operations.push({
      type: "cancel",
      intent,
      commandId,
      owner,
      runId: execution.runId,
      messageId: execution.messageId,
      ...(execution.origin === undefined ? {} : { origin: execution.origin }),
    });
  }
  return operations;
}

export function prepareRelatedWork(input: {
  readonly binding: ThreadPolicyBinding;
  readonly domainId: string;
  readonly threadId: ThreadId;
  readonly parentRunId: RunId;
  readonly supportsInitialRelatedWork: boolean;
  readonly intents: ReadonlyArray<FeatureHostIntent>;
  /** Open owned subagents the parent already holds, counted the way the snapshot reads them. */
  readonly ownedWorkCount: number;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "threadId" | "runId" | "origin" | "policyOwnership">
  >;
}): ReadonlyArray<PreparedRelatedWork> {
  const keys = new Set<string>();
  const prepared: PreparedRelatedWork[] = [];
  for (const intent of input.intents) {
    if (intent.type !== "related-work.create") continue;
    if (intent.initialExecutionKey !== undefined && !input.supportsInitialRelatedWork)
      throw new ThreadPolicyRefusal({ threadId: input.threadId, reason: "invalid-decision" });
    if (keys.has(intent.key)) throw new Error("A policy plan repeats a related-work key.");
    keys.add(intent.key);
    const owner = workOwner(input.binding, input.domainId, intent.key);
    if (
      input.subagents.some((task) => {
        const current = task.policyOwnership;
        return (
          task.threadId === input.threadId &&
          task.runId === input.parentRunId &&
          task.origin === "app_owned" &&
          current !== undefined &&
          current.pluginId === owner.pluginId &&
          current.domainId === owner.domainId &&
          current.kindLocalId === owner.kindLocalId &&
          current.kindContractVersion === owner.kindContractVersion &&
          current.bindingRevision === owner.bindingRevision &&
          current.key === owner.key
        );
      })
    ) {
      throw new Error("A policy already owns this related-work key for the parent run.");
    }
    prepared.push({
      intent,
      owner,
      commandId: CommandId.make(
        stableId(
          "thread-policy-work",
          input.threadId,
          input.parentRunId,
          owner.pluginId,
          owner.domainId,
          owner.kindLocalId,
          owner.kindContractVersion,
          String(owner.bindingRevision),
          owner.key,
        ),
      ),
    });
  }
  // The next parent send builds its snapshot from at most FEATURE_THREAD_RELATED_WORK_LIMIT owned
  // targets; admitting more would make every later send fail before the plugin runs.
  if (input.ownedWorkCount + prepared.length > FEATURE_THREAD_RELATED_WORK_LIMIT)
    throw new Error("A policy plan would open more owned work than the snapshot can hold.");
  return prepared;
}
