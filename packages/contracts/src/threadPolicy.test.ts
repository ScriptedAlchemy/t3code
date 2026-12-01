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
  threadPolicyBindingOf,
  threadPolicySummaryOf,
} from "./threadPolicy.ts";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2DomainEventJson,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
} from "./orchestrationV2.ts";

const decodeThread = Schema.decodeUnknownSync(OrchestrationV2AppThreadJson);
const encodeThread = Schema.encodeSync(OrchestrationV2AppThreadJson);
const decodeEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson);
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

describe("thread policy wire compatibility", () => {
  it("round-trips a distinct attempt-scoped control marker in runtime and JSON notices", () => {
    const marker = {
      sourceCommandId: "source",
      runId: "run",
      attemptId: "attempt",
      providerThreadId: "provider-thread",
      providerTurnId: "turn",
    };
    const decodeMarker = Schema.decodeUnknownSync(ThreadPolicyInterruptMarker, {
      onExcessProperty: "error",
    });
    expect(decodeMarker(marker)).toEqual(marker);
    expect(() => decodeMarker({ ...marker, attemptId: undefined })).toThrow();
    expect(() => decodeMarker({ ...marker, providerSessionId: "private-session" })).toThrow();
    const now = "2026-12-01T06:00:00.000Z";
    const decodeNotice = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson, {
      onExcessProperty: "error",
    });
    const notice = decodeNotice({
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
    const decodeTarget = Schema.decodeUnknownSync(ThreadPolicyWorkTarget, {
      onExcessProperty: "error",
    });
    expect(decodeTarget(target)).toEqual(target);
    expect(() => decodeTarget({ key: target.key })).toThrow();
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
    const decode = Schema.decodeUnknownSync(ThreadPolicyRunWork, { onExcessProperty: "error" });
    const codec = Schema.fromJsonString(ThreadPolicyRunWork);
    expect(Schema.decodeSync(codec)(Schema.encodeSync(codec)(decode(provenance)))).toEqual(
      provenance,
    );
    const initial = { ...provenance, key: "initial", queuedOrdinal: 1, origin: "create" };
    expect(Schema.decodeSync(codec)(Schema.encodeSync(codec)(decode(initial)))).toEqual(initial);
    expect(() => decode({ ...provenance, origin: "enqueue" })).toThrow();
    expect(() => decode({ ...initial, origin: null })).toThrow();
    expect(() => decode({ ...provenance, owner: undefined })).toThrow();
    expect(() => decode({ ...provenance, key: "../other" })).toThrow();
    expect(() => decode({ ...provenance, threadId: "arbitrary-child" })).toThrow();
  });
  it("decodes retained ordinary thread events without changing their kind identity", () => {
    const thread = decodeThread({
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
    });
    const event = decodeEvent({
      id: "legacy-created",
      threadId: thread.id,
      occurredAt: "2026-11-30T00:00:00.000Z",
      type: "thread.created",
      payload: encodeThread(thread),
    });
    expect(event.type).toBe("thread.created");
    expect(thread.policyBinding).toBeUndefined();
    for (const legacy of [thread, { policyBinding: undefined }]) {
      expect(threadPolicyBindingOf(legacy)).toEqual(BUILTIN_CHAT_POLICY_BINDING);
      expect(threadPolicySummaryOf(legacy)).toEqual({
        kind: BUILTIN_CHAT_POLICY_BINDING.kind,
        configVersion: 1,
        revision: 1,
      });
    }
    expect(Object.isFrozen(BUILTIN_CHAT_POLICY_BINDING.config)).toBe(true);
  });

  it("retains a selected identity and rejects unbounded configuration or invalid revisions", () => {
    const binding = {
      kind: { pluginId: "fixture.workflow", localId: "review", contractVersion: "1" },
      configVersion: 2,
      config: { threshold: 4, nested: { enabled: true } },
      revision: 7,
    };
    expect(decodeBindingJson(encodeBindingJson(binding))).toEqual(binding);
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
