import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";

import {
  BUILTIN_CHAT_POLICY_BINDING,
  ThreadKindDeclaration,
  ThreadPolicyBinding,
  ThreadPolicyHistoryInput,
  ThreadPolicyWorkOwner,
  ThreadPolicyRunWork,
  ThreadPolicyWorkTarget,
  ThreadPolicyInterruptMarker,
  ThreadPolicyApprovalRespondRequest,
  threadPolicyBindingOf,
  threadPolicySummaryOf,
} from "./threadPolicy.ts";
import {
  OrchestrationV2DomainEventJson,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
} from "./orchestrationV2.ts";

const decodeEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson);
const isTurnItem = Schema.is(OrchestrationV2TurnItem);
const decodeBinding = Schema.decodeUnknownSync(ThreadPolicyBinding);
const bindingJson = Schema.fromJsonString(ThreadPolicyBinding);
const encodeBindingJson = Schema.encodeSync(bindingJson);
const decodeBindingJson = Schema.decodeUnknownSync(bindingJson);
const decodeHistoryInput = Schema.decodeUnknownSync(ThreadPolicyHistoryInput);
const decodeWorkOwner = Schema.decodeUnknownSync(ThreadPolicyWorkOwner, {
  onExcessProperty: "error",
});
const decodeDeclaration = Schema.decodeUnknownSync(ThreadKindDeclaration, {
  onExcessProperty: "error",
});
const decodeApprovalRequest = Schema.decodeUnknownSync(ThreadPolicyApprovalRespondRequest, {
  onExcessProperty: "error",
});
const decodeNoticeJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson, {
  onExcessProperty: "error",
});
const encodeNoticeJson = Schema.encodeSync(OrchestrationV2TurnItemJson);
const decodeInterruptMarker = Schema.decodeUnknownSync(ThreadPolicyInterruptMarker, {
  onExcessProperty: "error",
});
const decodeWorkTarget = Schema.decodeUnknownSync(ThreadPolicyWorkTarget, {
  onExcessProperty: "error",
});
const decodeRunWork = Schema.decodeUnknownSync(ThreadPolicyRunWork, { onExcessProperty: "error" });
const runWorkJson = Schema.fromJsonString(ThreadPolicyRunWork);
const encodeRunWorkJson = Schema.encodeSync(runWorkJson);
const decodeRunWorkJson = Schema.decodeSync(runWorkJson);

describe("thread policy wire compatibility", () => {
  it("keeps approval authority and executable plans out of the client response request", () => {
    const request = {
      scope: { environmentId: "environment", projectId: "project", threadId: "thread" },
      proposalId: "proposal",
      commandId: "approve-command",
      digest: "host-generated-digest",
      decision: "approve",
    };
    expect(decodeApprovalRequest(request)).toEqual(request);
    expect(() => decodeApprovalRequest({ ...request, principal: "administrator" })).toThrow();
    expect(() => decodeApprovalRequest({ ...request, plan: { intents: [] } })).toThrow();
    expect(() => decodeApprovalRequest({ ...request, digest: undefined })).toThrow();
  });
  it("round-trips host approval snapshots through runtime and JSON notices", () => {
    const now = "2026-12-01T10:00:00.000Z";
    const approval = {
      id: "approval",
      scope: { environmentId: "environment", projectId: "project", threadId: "thread" },
      sourceCommandId: "source-command",
      digest: "host-generated-digest",
      binding: BUILTIN_CHAT_POLICY_BINDING,
      summary: "Create the requested review task.",
      requestedAt: now,
      expiresAt: "2026-12-02T10:00:00.000Z",
      status: "pending",
    };
    const notice = decodeNoticeJson({
      id: "approval-notice",
      type: "system_notice",
      threadId: "thread",
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Approval requested",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      message: approval.summary,
      policyApproval: approval,
    });
    expect(notice).toMatchObject({ type: "system_notice", policyApproval: approval });
    expect(encodeNoticeJson(notice)).toMatchObject({
      policyApproval: approval,
    });
    expect(isTurnItem(notice)).toBe(true);
  });
  it("round-trips a distinct attempt-scoped control marker in runtime and JSON notices", () => {
    const marker = {
      sourceCommandId: "source",
      runId: "run",
      attemptId: "attempt",
      providerThreadId: "provider-thread",
      providerTurnId: "turn",
    };
    expect(decodeInterruptMarker(marker)).toEqual(marker);
    expect(() => decodeInterruptMarker({ ...marker, attemptId: undefined })).toThrow();
    expect(() =>
      decodeInterruptMarker({ ...marker, providerSessionId: "private-session" }),
    ).toThrow();
    const now = "2026-12-01T06:00:00.000Z";
    const notice = decodeNoticeJson({
      id: "interrupt-operation",
      type: "system_notice",
      threadId: "child",
      runId: marker.runId,
      nodeId: null,
      providerThreadId: marker.providerThreadId,
      providerTurnId: marker.providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Policy interrupt requested",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      message: "Interrupt the captured execution.",
      policyInterrupt: marker,
    });
    expect(notice).toMatchObject({ type: "system_notice", policyInterrupt: marker });
    const decodeRuntimeNotice = Schema.decodeUnknownSync(OrchestrationV2TurnItem, {
      onExcessProperty: "error",
    });
    const runtimeNotice = {
      ...notice,
      startedAt: DateTime.makeUnsafe(now),
      completedAt: DateTime.makeUnsafe(now),
      updatedAt: DateTime.makeUnsafe(now),
    };
    expect(decodeRuntimeNotice(runtimeNotice)).toMatchObject({
      type: "system_notice",
      policyInterrupt: marker,
    });
    expect(() =>
      decodeRuntimeNotice({ ...runtimeNotice, policyInterrupt: { ...marker, attemptId: null } }),
    ).toThrow();
  });
  it("round-trips exact owned-work targets and host run provenance without admitting guessed ownership", () => {
    const target = {
      parentRunId: "parent-run",
      taskId: "task",
      childThreadId: "child",
      key: "review",
    };
    expect(decodeWorkTarget(target)).toEqual(target);
    expect(() => decodeWorkTarget({ key: target.key })).toThrow();
    const provenance = {
      parentThreadId: "parent",
      parentRunId: target.parentRunId,
      taskId: target.taskId,
      owner: {
        pluginId: "fixture.policy",
        domainId: "review",
        kindLocalId: "review",
        kindContractVersion: "1",
        bindingRevision: 2,
        key: target.key,
      },
      key: "follow-up",
      commandId: "source-command",
      queuedOrdinal: 2,
    };
    expect(decodeRunWorkJson(encodeRunWorkJson(decodeRunWork(provenance)))).toEqual(provenance);
    const initial = { ...provenance, key: "initial", queuedOrdinal: 1, origin: "create" };
    expect(decodeRunWorkJson(encodeRunWorkJson(decodeRunWork(initial)))).toEqual(initial);
    expect(() => decodeRunWork({ ...provenance, origin: "enqueue" })).toThrow();
    expect(() => decodeRunWork({ ...initial, origin: null })).toThrow();
    expect(() => decodeRunWork({ ...provenance, owner: undefined })).toThrow();
    expect(() => decodeRunWork({ ...provenance, key: "../other" })).toThrow();
    expect(() => decodeRunWork({ ...provenance, threadId: "arbitrary-child" })).toThrow();
  });
  it("decodes retained ordinary thread events without changing their kind identity", () => {
    const payload = {
      id: "legacy-thread",
      projectId: "project",
      title: "Existing conversation",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "legacy-thread" },
      forkedFrom: null,
      createdAt: "2026-11-30T00:00:00.000Z",
      updatedAt: "2026-11-30T00:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
    };
    const event = decodeEvent({
      id: "legacy-created",
      threadId: "legacy-thread",
      occurredAt: "2026-11-30T00:00:00.000Z",
      type: "thread.created",
      payload,
    });
    if (event.type !== "thread.created") throw new Error(`Unexpected event: ${event.type}`);
    expect(threadPolicyBindingOf(event.payload)).toEqual({
      kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
      configVersion: 1,
      config: {},
      revision: 1,
    });
    expect(threadPolicySummaryOf(event.payload)).toEqual({
      kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
      configVersion: 1,
      revision: 1,
    });
  });

  it("retains a selected identity and rejects unbounded configuration or invalid revisions", () => {
    const binding = {
      kind: { pluginId: "fixture.workflow", localId: "review", contractVersion: "1" },
      configVersion: 2,
      config: { threshold: 4, nested: { enabled: true } },
      revision: 7,
    };
    expect(JSON.parse(encodeBindingJson(binding))).toEqual(binding);
    expect(decodeBindingJson(JSON.stringify(binding))).toEqual(binding);
    expect(() => decodeBinding({ ...binding, revision: 0 })).toThrow();
    expect(() => decodeBinding({ ...binding, config: "😀".repeat(17_000) })).toThrow();
    expect(() => decodeHistoryInput({ threadId: "thread", limit: 101 })).toThrow();
    const owner = {
      pluginId: binding.kind.pluginId,
      domainId: "review-work",
      kindLocalId: binding.kind.localId,
      kindContractVersion: binding.kind.contractVersion,
      bindingRevision: binding.revision,
      key: "first-review",
    };
    expect(decodeWorkOwner(owner)).toEqual(owner);
    expect(() => decodeWorkOwner({ ...owner, bindingRevision: 0 })).toThrow();
    expect(() => decodeWorkOwner({ ...owner, key: "../different-work" })).toThrow();
  });

  it("refuses unsupported policy implementations instead of silently treating them as builtin", () => {
    const builtin = { type: "builtin", localId: "chat", contractVersion: "1" };
    const declaration = {
      localId: "review",
      contractVersion: "1",
      configVersion: 1,
      routing: builtin,
      continuation: builtin,
    };
    expect(decodeDeclaration(declaration)).toEqual(declaration);
    expect(() =>
      decodeDeclaration({
        ...declaration,
        routing: { ...builtin, handler: "custom-routing" },
      }),
    ).toThrow();
  });
});
