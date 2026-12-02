import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import type { FeatureThreadRelatedWork } from "@t3tools/plugin-api/feature-thread-policy";

import {
  prepareRelatedWork,
  prepareRelatedWorkOperations,
  referencedRelatedWork,
} from "./ThreadPolicyPlanner.ts";

const binding: ThreadPolicyBinding = {
  kind: { pluginId: "fixture.policy", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: {},
  revision: 1,
};
const input = {
  binding,
  domainId: "review",
  threadId: ThreadId.make("policy-parent"),
  parentRunId: RunId.make("policy-parent-run"),
  supportsInitialRelatedWork: false,
  intents: [{ type: "related-work.create", key: "review", task: "Review this change." }] as const,
  ownedWorkCount: 0,
  subagents: [],
};

const expectedOwner = {
  pluginId: "fixture.policy",
  domainId: "review",
  kindLocalId: "review",
  kindContractVersion: "1",
  bindingRevision: 1,
  key: "review",
};

describe("thread policy related-work planning", () => {
  it("requires initial ownership support for an explicit creation execution key", () => {
    const initial = { ...input.intents[0], initialExecutionKey: "initial" };
    expect(() => prepareRelatedWork({ ...input, intents: [initial] })).toThrowError(
      expect.objectContaining({ _tag: "ThreadPolicyRefusal", reason: "invalid-decision" }),
    );
    const prepared = prepareRelatedWork({
      ...input,
      intents: [initial],
      supportsInitialRelatedWork: true,
    })[0]!;
    expect(prepared.intent.initialExecutionKey).toBe("initial");
    expect(prepared.commandId).toBe(prepareRelatedWork(input)[0]!.commandId);
    expect(
      prepareRelatedWork({ ...input, supportsInitialRelatedWork: true })[0]!.intent,
    ).not.toHaveProperty("initialExecutionKey");
  });
  it("keeps command identities stable for a work episode and separates parent runs and bindings", () => {
    const first = prepareRelatedWork(input)[0]!;
    expect(prepareRelatedWork(input)[0]!.commandId).toBe(first.commandId);
    expect(first.owner).toEqual(expectedOwner);
    const variants = [
      { ...input, parentRunId: RunId.make("other-run") },
      { ...input, binding: { ...binding, revision: 2 } },
      { ...input, domainId: "other-domain" },
      { ...input, threadId: ThreadId.make("other-parent") },
    ].map((variant) => prepareRelatedWork(variant)[0]!.commandId);
    expect(new Set([first.commandId, ...variants]).size).toBe(variants.length + 1);
  });

  it("refuses a plan that would open more owned work than the snapshot can hold", () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        type: "related-work.create" as const,
        key: `review-${index}`,
        task: "Review this change.",
      }));
    expect(prepareRelatedWork({ ...input, intents: many(31) })).toHaveLength(31);
    expect(() => prepareRelatedWork({ ...input, intents: many(32) })).toThrow();
    expect(prepareRelatedWork({ ...input, intents: many(1), ownedWorkCount: 30 })).toHaveLength(1);
    expect(() => prepareRelatedWork({ ...input, intents: many(2), ownedWorkCount: 30 })).toThrow();
    expect(prepareRelatedWork({ ...input, intents: [], ownedWorkCount: 31 })).toHaveLength(0);
  });

  it("rejects duplicate keys only for the exact owned parent episode", () => {
    const task = {
      threadId: input.threadId,
      runId: input.parentRunId,
      origin: "app_owned" as const,
      policyOwnership: expectedOwner,
    };
    expect(() =>
      prepareRelatedWork({ ...input, intents: [...input.intents, ...input.intents] }),
    ).toThrow();
    expect(() => prepareRelatedWork({ ...input, subagents: [task] })).toThrow();
    expect(
      prepareRelatedWork({ ...input, subagents: [{ ...task, runId: RunId.make("older-run") }] }),
    ).toHaveLength(1);
    expect(
      prepareRelatedWork({
        ...input,
        subagents: [
          { ...task, policyOwnership: { ...task.policyOwnership, pluginId: "another.plugin" } },
        ],
      }),
    ).toHaveLength(1);
  });

  const target = {
    parentRunId: input.parentRunId,
    taskId: NodeId.make("owned-task"),
    childThreadId: ThreadId.make("owned-child"),
    key: "review",
  };
  const enqueue = {
    type: "related-work.enqueue",
    target,
    key: "revision-one",
    text: "Review the next change.",
  } as const;
  const work: FeatureThreadRelatedWork = { target, status: "running", executions: [] };
  const operations = {
    ...input,
    commandId: CommandId.make("source-command"),
    intents: [enqueue],
    relatedWork: [work],
    supportsRelatedWork: true,
    supportsRelatedWorkInterrupts: true,
  };

  it("derives stable execution IDs while preserving the source command as provenance", () => {
    const first = prepareRelatedWorkOperations(operations)[0]!;
    const second = prepareRelatedWorkOperations({
      ...operations,
      commandId: CommandId.make("different-source"),
    })[0]!;
    expect(first.type).toBe("enqueue");
    expect(second.commandId).toBe(first.commandId);
    if (first.type !== "enqueue" || second.type !== "enqueue")
      throw new Error("Expected enqueue operations.");
    expect(first.policyWork).toEqual({
      parentThreadId: input.threadId,
      parentRunId: target.parentRunId,
      taskId: target.taskId,
      owner: expectedOwner,
      key: enqueue.key,
      commandId: operations.commandId,
    });
    expect(second.policyWork.commandId).toBe("different-source");
    expect(first.intent).toEqual(enqueue);
    const changed = prepareRelatedWorkOperations({
      ...operations,
      intents: [{ ...enqueue, key: "revision-two" }],
    })[0]!;
    expect(changed.commandId).not.toBe(first.commandId);
  });

  it("refuses uncaptured targets, unsupported hosts, and reused execution keys", () => {
    const existing = {
      key: enqueue.key,
      runId: RunId.make("queued-run"),
      messageId: MessageId.make("queued-message"),
      status: "queued" as const,
    };
    for (const invalid of [
      { ...operations, supportsRelatedWork: false },
      { ...operations, relatedWork: [] },
      { ...operations, relatedWork: [work, work] },
      { ...operations, intents: [enqueue, enqueue] },
      { ...operations, relatedWork: [{ ...work, executions: [existing] }] },
      ...[
        { parentRunId: RunId.make("other-parent-run") },
        { taskId: NodeId.make("other-task") },
        { childThreadId: ThreadId.make("other-child") },
        { key: "other-work" },
      ].map((change) => ({
        ...operations,
        intents: [{ ...enqueue, target: { ...target, ...change } }],
      })),
    ])
      expect(() => prepareRelatedWorkOperations(invalid)).toThrowError(
        expect.objectContaining({ _tag: "ThreadPolicyRefusal", reason: "invalid-decision" }),
      );
  });

  it("cancels only the exact captured queued execution and uses a separate operation ID", () => {
    const execution = {
      key: enqueue.key,
      runId: RunId.make("queued-run"),
      messageId: MessageId.make("queued-message"),
      status: "queued" as const,
    };
    const cancel = {
      type: "related-work.cancel",
      target,
      key: enqueue.key,
      runId: execution.runId,
    } as const;
    const cancellation = {
      ...operations,
      intents: [cancel],
      relatedWork: [{ ...work, executions: [execution] }],
    };
    const prepared = prepareRelatedWorkOperations(cancellation)[0]!;
    expect(prepared).toMatchObject({
      type: "cancel",
      runId: execution.runId,
      messageId: execution.messageId,
      owner: expectedOwner,
    });
    expect(prepared.commandId).not.toBe(prepareRelatedWorkOperations(operations)[0]!.commandId);
    expect(() =>
      prepareRelatedWorkOperations({
        ...cancellation,
        intents: [{ ...cancel, runId: RunId.make("unrelated-run") }],
      }),
    ).toThrowError(expect.objectContaining({ reason: "invalid-decision" }));
    for (const status of [
      "preparing",
      "starting",
      "running",
      "waiting",
      "completed",
      "failed",
      "interrupted",
    ] as const)
      expect(() =>
        prepareRelatedWorkOperations({
          ...cancellation,
          relatedWork: [{ ...work, executions: [{ ...execution, status }] }],
        }),
      ).toThrowError(expect.objectContaining({ _tag: "ThreadPolicyRefusal", reason: "busy" }));
  });

  it("keeps a proposal valid while unrelated children settle and stale only for a targeted child", () => {
    const sibling = {
      target: {
        ...target,
        taskId: NodeId.make("sibling-task"),
        childThreadId: ThreadId.make("sibling-child"),
      },
      status: "running" as const,
      executions: [],
    };
    const captured = [sibling, { ...work, executions: [] }];
    const settled = [
      { ...sibling, status: "completed" as const },
      { ...work, executions: [] },
    ];
    const create = [{ type: "related-work.create", key: "review", task: "Review." }] as const;
    expect(referencedRelatedWork(create, captured)).toEqual([]);
    expect(referencedRelatedWork(create, settled)).toEqual([]);
    const enqueueIntent = { ...enqueue, key: "revision-one" };
    const referenced = referencedRelatedWork([enqueueIntent], captured);
    expect(referenced).toEqual([{ ...work, executions: [] }]);
    expect(referencedRelatedWork([enqueueIntent], settled)).toEqual(referenced);
    const targetedChange = [
      sibling,
      {
        ...work,
        executions: [
          {
            key: "revision-one",
            runId: RunId.make("queued-run"),
            messageId: MessageId.make("queued-message"),
            status: "queued" as const,
          },
        ],
      },
    ];
    expect(referencedRelatedWork([enqueueIntent], targetedChange)).not.toEqual(referenced);
    expect(referencedRelatedWork([enqueueIntent], undefined)).toEqual([]);
  });

  it("binds interruption to the captured active attempt and keeps its operation stable across decisions", () => {
    const active = {
      attemptId: RunAttemptId.make("active-attempt"),
      providerThreadId: ProviderThreadId.make("active-provider-thread"),
      providerTurnId: ProviderTurnId.make("active-provider-turn"),
    };
    const execution = {
      key: enqueue.key,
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
    const interruption = {
      ...operations,
      intents: [intent],
      relatedWork: [{ ...work, executions: [execution] }],
    };
    const prepared = prepareRelatedWorkOperations(interruption)[0]!;
    expect(prepared).toMatchObject({
      type: "interrupt",
      sourceCommandId: operations.commandId,
      runId: execution.runId,
      messageId: execution.messageId,
      owner: expectedOwner,
      ...active,
    });
    const replay = prepareRelatedWorkOperations({
      ...interruption,
      commandId: CommandId.make("later-decision"),
    })[0]!;
    expect(replay.commandId).toBe(prepared.commandId);
    expect(replay).toMatchObject({ sourceCommandId: "later-decision" });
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

  it("authorizes queued cancellation and exact interruption of the original execution only with format 12", () => {
    const execution = {
      key: "initial",
      runId: RunId.make("initial-run"),
      messageId: MessageId.make("initial-message"),
      status: "queued" as const,
      origin: "create" as const,
    };
    const active = {
      attemptId: RunAttemptId.make("initial-attempt"),
      providerThreadId: ProviderThreadId.make("initial-provider-thread"),
      providerTurnId: ProviderTurnId.make("initial-provider-turn"),
    };
    const cancel = {
      type: "related-work.cancel",
      target,
      key: execution.key,
      runId: execution.runId,
    } as const;
    const interrupt = { ...cancel, type: "related-work.interrupt", ...active } as const;
    for (const candidate of [
      { intents: [cancel], executions: [execution] },
      { intents: [interrupt], executions: [{ ...execution, status: "running" as const, active }] },
    ]) {
      const request = {
        ...operations,
        intents: candidate.intents,
        relatedWork: [{ ...work, executions: candidate.executions }],
      };
      expect(() => prepareRelatedWorkOperations(request)).toThrowError(
        expect.objectContaining({ _tag: "ThreadPolicyRefusal", reason: "invalid-decision" }),
      );
      const prepared = prepareRelatedWorkOperations({
        ...request,
        supportsInitialRelatedWork: true,
      })[0]!;
      expect(prepared).toMatchObject({
        type: candidate.intents[0]?.type === "related-work.cancel" ? "cancel" : "interrupt",
        owner: expectedOwner,
        origin: "create",
        runId: execution.runId,
        messageId: execution.messageId,
      });
      expect(() =>
        prepareRelatedWorkOperations({
          ...request,
          supportsInitialRelatedWork: true,
          relatedWork: [{ ...work, executions: [] }],
        }),
      ).toThrowError(expect.objectContaining({ reason: "invalid-decision" }));
    }
    expect(() =>
      prepareRelatedWorkOperations({
        ...operations,
        supportsInitialRelatedWork: true,
        intents: [{ ...enqueue, key: execution.key }],
        relatedWork: [{ ...work, executions: [execution] }],
      }),
    ).toThrowError(expect.objectContaining({ reason: "invalid-decision" }));
  });
});
