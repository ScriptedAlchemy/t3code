import { describe, expect, it } from "effect-rstest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadPolicyBinding } from "@t3tools/contracts/threadPolicy";
import {
  FEATURE_THREAD_RELATED_EXECUTION_LIMIT,
  type FeatureThreadRelatedWork,
} from "@t3tools/plugin-api/feature-thread-policy";

import { prepareRelatedWorkOperations } from "./ThreadPolicyPlanner.ts";

const binding: ThreadPolicyBinding = {
  kind: { pluginId: "fixture.policy", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: {},
  revision: 1,
};
const target = {
  parentRunId: RunId.make("policy-parent-run"),
  taskId: NodeId.make("owned-task"),
  childThreadId: ThreadId.make("owned-child"),
  key: "review",
};
const active = {
  attemptId: RunAttemptId.make("active-attempt"),
  providerThreadId: ProviderThreadId.make("active-provider-thread"),
  providerTurnId: ProviderTurnId.make("active-provider-turn"),
};
const execution = {
  key: "follow-up",
  runId: RunId.make("active-run"),
  messageId: MessageId.make("active-message"),
  status: "running" as const,
  active,
};
const intent = {
  type: "related-work.interrupt",
  target,
  key: execution.key,
  runId: execution.runId,
  ...active,
} as const;
const work: FeatureThreadRelatedWork = { target, status: "running", executions: [execution] };
const interruption = {
  binding,
  domainId: "review",
  threadId: ThreadId.make("policy-parent"),
  parentRunId: target.parentRunId,
  ownedWorkCount: 1,
  subagents: [],
  commandId: CommandId.make("source-command"),
  intents: [intent],
  relatedWork: [work],
  supportsRelatedWork: true,
  supportsRelatedWorkInterrupts: true,
  supportsInitialRelatedWork: true,
};

describe("policy-owned active interruption planning", () => {
  it("binds the operation to the captured attempt and keeps it stable across decisions", () => {
    const prepared = prepareRelatedWorkOperations(interruption)[0]!;
    expect(prepared).toMatchObject({
      type: "interrupt",
      sourceCommandId: interruption.commandId,
      runId: execution.runId,
      messageId: execution.messageId,
      owner: {
        pluginId: "fixture.policy",
        domainId: "review",
        kindLocalId: "review",
        kindContractVersion: "1",
        bindingRevision: 1,
        key: "review",
      },
      ...active,
    });
    const replay = prepareRelatedWorkOperations({
      ...interruption,
      commandId: CommandId.make("later-decision"),
    })[0]!;
    expect(replay.commandId).toBe(prepared.commandId);
    expect(replay).toMatchObject({ sourceCommandId: "later-decision" });
    const replacement = {
      ...active,
      attemptId: RunAttemptId.make("replacement-attempt"),
      providerTurnId: ProviderTurnId.make("replacement-turn"),
    };
    const next = prepareRelatedWorkOperations({
      ...interruption,
      intents: [{ ...intent, ...replacement }],
      relatedWork: [{ ...work, executions: [{ ...execution, active: replacement }] }],
    })[0]!;
    expect(next.commandId).not.toBe(prepared.commandId);
  });

  it("refuses an interrupt that does not name the exact active execution", () => {
    for (const change of [
      { runId: RunId.make("other-run") },
      { attemptId: RunAttemptId.make("other-attempt") },
      { providerThreadId: ProviderThreadId.make("other-provider-thread") },
      { providerTurnId: ProviderTurnId.make("other-turn") },
    ])
      expect(() =>
        prepareRelatedWorkOperations({ ...interruption, intents: [{ ...intent, ...change }] }),
      ).toThrowError(expect.objectContaining({ reason: "invalid-decision" }));
    expect(() =>
      prepareRelatedWorkOperations({ ...interruption, supportsRelatedWorkInterrupts: false }),
    ).toThrowError(expect.objectContaining({ reason: "invalid-decision" }));
    expect(() =>
      prepareRelatedWorkOperations({ ...interruption, intents: [intent, intent] }),
    ).toThrowError(expect.objectContaining({ reason: "invalid-decision" }));
  });

  it("is busy for anything that is not a promoted, running execution", () => {
    for (const status of [
      "queued",
      "preparing",
      "starting",
      "waiting",
      "completed",
      "interrupted",
    ] as const)
      expect(() =>
        prepareRelatedWorkOperations({
          ...interruption,
          relatedWork: [{ ...work, executions: [{ ...execution, status }] }],
        }),
      ).toThrowError(expect.objectContaining({ reason: "busy" }));
    const { active: _active, ...withoutActive } = execution;
    expect(() =>
      prepareRelatedWorkOperations({
        ...interruption,
        relatedWork: [{ ...work, executions: [withoutActive] }],
      }),
    ).toThrowError(expect.objectContaining({ reason: "busy" }));
  });
});

describe("policy execution admission", () => {
  const enqueue = { type: "related-work.enqueue", target, key: "next", text: "Review" } as const;
  const create = { type: "related-work.create", key: "new", task: "Review" } as const;
  const queued = {
    key: "queued",
    runId: RunId.make("queued-run"),
    messageId: MessageId.make("queued-message"),
    status: "queued" as const,
  };
  const cancel = {
    type: "related-work.cancel",
    target,
    key: queued.key,
    runId: queued.runId,
  } as const;
  const other = {
    ...work,
    target: {
      ...target,
      taskId: NodeId.make("other-task"),
      childThreadId: ThreadId.make("other-child"),
      key: "other",
    },
    executions: Array.from({ length: FEATURE_THREAD_RELATED_EXECUTION_LIMIT - 2 }, (_, i) => ({
      key: "settled-" + i,
      runId: RunId.make("settled-run-" + i),
      messageId: MessageId.make("settled-message-" + i),
      status: "cancelled" as const,
    })),
  };

  it("shares the last slot across enqueues and initial executions of new children", () => {
    const input = { ...interruption, relatedWork: [work, other] };
    expect(prepareRelatedWorkOperations({ ...input, intents: [enqueue, create] })).toHaveLength(1);
    const initial = { ...create, initialExecutionKey: "initial" };
    expect(prepareRelatedWorkOperations({ ...input, intents: [initial] })).toHaveLength(0);
    for (const added of [initial, { ...enqueue, target: other.target }]) {
      expect(() =>
        prepareRelatedWorkOperations({ ...input, intents: [enqueue, added] }),
      ).toThrowError(expect.objectContaining({ reason: "invalid-decision" }));
    }
  });

  it("allows cancellation and interruption at capacity without freeing a settled slot", () => {
    const input = {
      ...interruption,
      relatedWork: [{ ...work, executions: [execution, queued] }, other],
    };
    expect(prepareRelatedWorkOperations({ ...input, intents: [cancel, intent] })).toHaveLength(2);
    expect(() =>
      prepareRelatedWorkOperations({ ...input, intents: [cancel, enqueue] }),
    ).toThrowError(expect.objectContaining({ reason: "invalid-decision" }));
  });
});
