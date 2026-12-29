// oxlint-disable-next-line effecttsgo/node-builtin-import -- The import guard reads source files in the Node test runner.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import {
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { parseSync } from "oxc-parser";
import { transform } from "oxc-transform";
import { describe, expect, it, rs } from "@rstest/core";

import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  derivePluginActivity,
  PLUGIN_ACTIVITY_MAX_ENTRIES,
  resolveWorkspaceRuntimeRequest,
} from "./pluginActivity.ts";

const scope = {
  environmentId: "environment",
  projectId: v2Projection.thread.projectId,
  threadId: v2ThreadId,
};

function command(index: number): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  return {
    id: TurnItemId.make(`item-${index}`),
    threadId: v2ThreadId,
    runId: RunId.make("run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: index,
    status: "running",
    title: "Checking the change",
    startedAt: v2Now,
    completedAt: null,
    updatedAt: v2Now,
    type: "command_execution",
    input: "private-command-body",
    output: "private-command-output",
  };
}

function row(item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem {
  return {
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
}

function subagent(id: string, childThreadId: string | null): OrchestrationV2Subagent {
  return {
    id: NodeId.make(id),
    threadId: v2ThreadId,
    runId: RunId.make("run"),
    parentNodeId: NodeId.make("root"),
    origin: "provider_native",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: childThreadId === null ? null : ThreadId.make(childThreadId),
    nativeTaskRef: null,
    prompt: "private-child-prompt",
    title: id,
    model: null,
    status: "running",
    result: "private-child-result",
    startedAt: v2Now,
    completedAt: null,
    updatedAt: v2Now,
  };
}

function node(id: string, parentNodeId: string | null): OrchestrationV2ExecutionNode {
  return {
    id: NodeId.make(id),
    threadId: v2ThreadId,
    runId: RunId.make("run"),
    parentNodeId: parentNodeId === null ? null : NodeId.make(parentNodeId),
    rootNodeId: NodeId.make("root"),
    kind: "tool_call",
    status: "running",
    countsForRun: true,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: v2Now,
    completedAt: null,
  };
}

describe("workspace request navigation", () => {
  const request: OrchestrationV2RuntimeRequest = {
    id: RuntimeRequestId.make("nested-approval"),
    nodeId: NodeId.make("native-child-tool"),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: { type: "not_resumable", reason: "Provider session ended" },
    createdAt: v2Now,
    resolvedAt: null,
  };
  const owner = {
    ...v2Projection,
    runtimeRequests: [request],
    nodes: [node("native-child-tool", "native-child")],
    subagents: [subagent("native-child", null)],
  };
  const input = {
    scope,
    resource: {
      kind: "runtime-request" as const,
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      requestId: request.id,
    },
    sourceThreadIds: [scope.threadId],
    root: owner,
    rootStatus: "live" as const,
    owner,
    ownerStatus: "live" as const,
  };

  it("opens pending requests for their canonical owner, including unavailable native-child approvals", () => {
    expect(resolveWorkspaceRuntimeRequest(input)).toBe(request);
    const childId = ThreadId.make("app-child");
    // Activity deliberately follows canonical app children across project moves.
    const child = {
      ...owner,
      thread: { ...owner.thread, id: childId, projectId: ProjectId.make("child-project") },
    };
    const childInput = {
      ...input,
      resource: { ...input.resource, threadId: childId },
      owner: child,
      sourceThreadIds: [scope.threadId, childId],
    };
    expect(resolveWorkspaceRuntimeRequest(childInput)).toBe(request);
  });

  it("rejects out-of-scope requests and requests on non-live threads", () => {
    const childId = ThreadId.make("app-child");
    const childResource = { ...input.resource, threadId: childId };
    const refused: ReadonlyArray<[string, Parameters<typeof resolveWorkspaceRuntimeRequest>[0]]> = [
      ["other environment", { ...input, resource: { ...input.resource, environmentId: "remote" } }],
      [
        "child no longer in scope",
        {
          ...input,
          resource: childResource,
          owner: { ...owner, thread: { ...owner.thread, id: childId } },
        },
      ],
      [
        "owner from another thread",
        { ...input, resource: childResource, sourceThreadIds: [scope.threadId, childId] },
      ],
      ["root synchronizing", { ...input, rootStatus: "synchronizing" }],
      ["owner cached", { ...input, ownerStatus: "cached" }],
      ["root absent", { ...input, root: null }],
      ["owner absent", { ...input, owner: null }],
      ["other root thread", { ...input, root: { thread: { ...owner.thread, id: childId } } }],
      [
        "other root project",
        { ...input, root: { thread: { ...owner.thread, projectId: ProjectId.make("moved") } } },
      ],
      ["root deleted", { ...input, root: { thread: { ...owner.thread, deletedAt: v2Now } } }],
      [
        "owner deleted",
        { ...input, owner: { ...owner, thread: { ...owner.thread, deletedAt: v2Now } } },
      ],
    ];
    for (const [reason, candidate] of refused) {
      expect(resolveWorkspaceRuntimeRequest(candidate), reason).toBeNull();
    }
  });

  it("rejects resolved, missing, and non-navigable runtime requests", () => {
    expect(
      resolveWorkspaceRuntimeRequest({
        ...input,
        resource: { ...input.resource, requestId: "missing" },
      }),
    ).toBeNull();
    const requests: ReadonlyArray<OrchestrationV2RuntimeRequest> = [
      ...(["resolved", "expired", "cancelled"] as const).map((status) => ({
        ...request,
        status,
        resolvedAt: v2Now,
      })),
      ...(["auth_refresh", "dynamic_tool_call"] as const).map((kind) => ({ ...request, kind })),
    ];
    for (const candidate of requests) {
      expect(
        resolveWorkspaceRuntimeRequest({
          ...input,
          owner: { ...owner, runtimeRequests: [candidate] },
        }),
      ).toBeNull();
    }
  });

  it("opens only the last matching user_input item with questions in the owning thread", () => {
    const question = { ...request, kind: "user_input" as const };
    const item = {
      ...command(1),
      type: "user_input_request" as const,
      requestId: question.id,
      questions: [{ id: "next", header: "Next", question: "What happens next?", options: [] }],
    };
    const questionOwner = { ...owner, runtimeRequests: [question] };
    const resolve = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>) =>
      resolveWorkspaceRuntimeRequest({ ...input, owner: { ...questionOwner, turnItems } });
    const latest = { ...item, id: TurnItemId.make("latest"), ordinal: 2, questions: [] };
    expect(resolve([])).toBeNull();
    expect(resolve([item, { ...latest, requestId: RuntimeRequestId.make("unrelated") }])).toBe(
      question,
    );
    expect(resolve([item, latest])).toBeNull();
    expect(
      resolve([item, { ...latest, questions: item.questions, threadId: ThreadId.make("foreign") }]),
    ).toBeNull();
  });
});

describe("plugin activity projection", () => {
  it("re-derives the same snapshot and stable source IDs in visibleTurnItems order", () => {
    const first = { ...row(command(2)), sourceItemId: TurnItemId.make("source-item") };
    const second = row(command(1));
    const input = {
      scope,
      status: "live" as const,
      sequence: 7,
      projection: {
        ...v2Projection,
        subagents: [subagent("child", "child-thread")],
        visibleTurnItems: [first, second],
      },
    };
    const snapshot = derivePluginActivity(input);
    expect(derivePluginActivity(input)).toEqual(snapshot);
    const ids = [first, second].map((item) =>
      JSON.stringify([scope.environmentId, item.sourceThreadId, item.sourceItemId]),
    );
    expect(snapshot.entries.map((entry) => entry.id)).toEqual(ids);
    expect(
      derivePluginActivity({ ...input, sequence: 8 }).entries.map((entry) => entry.id),
    ).toEqual(ids);
    expect(snapshot.actors[0]).toMatchObject({ sourceThreadId: v2ThreadId, label: "Thread" });
    expect(snapshot.actors[1]).toMatchObject({ sourceThreadId: "child-thread" });
  });

  it("uses the item's updatedAt instead of the device or projection clock", () => {
    using _now = rs.spyOn(Date, "now").mockReturnValue(0);
    const item = { ...command(1), updatedAt: DateTime.makeUnsafe("2026-06-20T01:02:03.456Z") };
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 1,
      projection: { ...v2Projection, visibleTurnItems: [row(item)] },
    });
    expect(snapshot.entries[0]!.updatedAt).toBe(DateTime.formatIso(item.updatedAt));
  });

  it("skips an unknown item kind without throwing or suppressing known work", () => {
    const futureItem = { ...command(1), type: "future_kind" } as unknown as OrchestrationV2TurnItem;
    const checkpoint: OrchestrationV2TurnItem = {
      ...command(2),
      type: "checkpoint",
      checkpointId: CheckpointId.make("checkpoint"),
      scopeId: CheckpointScopeId.make("checkpoint-scope"),
      files: [],
    };
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 1,
      projection: { ...v2Projection, visibleTurnItems: [row(futureItem), row(checkpoint)] },
    });
    expect(snapshot.entries.map(({ kind, itemId }) => ({ kind, itemId }))).toEqual([
      { kind: "checkpoint", itemId: checkpoint.id },
    ]);
  });

  it("keeps local work references without including foreign rows, subagents, or source bodies", () => {
    const first = command(1);
    const foreignThread = ThreadId.make("other");
    const foreignAgent = { ...subagent("foreign-agent", "foreign-child"), threadId: foreignThread };
    const foreignItem = { ...command(3), threadId: foreignThread };
    const dynamic: OrchestrationV2TurnItem = {
      ...command(4),
      type: "dynamic_tool",
      title: null,
      toolName: "opaque_tool",
      input: { file: "do-not-infer.ts", private: "private-tool-input" },
      output: { url: "https://do-not-infer.example", private: "private-tool-output" },
    };
    const projection = {
      ...v2Projection,
      subagents: [subagent("child", null), foreignAgent],
      visibleTurnItems: [
        row({ ...command(0), type: "reasoning", text: "private-reasoning", streaming: true }),
        row(first),
        { ...row(command(2)), visibility: "inherited" as const },
        { ...row(foreignItem), sourceThreadId: v2ThreadId },
        row(dynamic),
        { ...row(command(5)), visibility: "synthetic" as const },
        { ...row(command(6)), sourceThreadId: foreignThread },
      ],
    };
    const snapshot = derivePluginActivity({ scope, status: "live", sequence: 7, projection });
    expect(snapshot.entries.map((entry) => entry.itemId)).toEqual(["item-1", "item-4"]);
    expect(snapshot.actors.map((actor) => actor.label)).toEqual(["Thread", "child"]);
    expect(snapshot.entries[0]!.targets).toEqual([
      { environmentId: "environment", threadId: v2ThreadId, kind: "command", itemId: "item-1" },
    ]);
    expect(snapshot.entries[1]!.targets).toEqual([
      { environmentId: "environment", threadId: v2ThreadId, kind: "activity", itemId: "item-4" },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("private-");
    expect(JSON.stringify(snapshot)).not.toContain("do-not-infer");
    expect(snapshot.status).toBe("live");
    expect(snapshot.sequence).toBe(7);
  });

  it("attributes interleaved tools by canonical ancestry and keeps real child identity stable", () => {
    const child = subagent("child-node", "child-thread");
    const native = subagent("native-node", null);
    const cyclic = { ...command(4), nodeId: NodeId.make("cycle") };
    const projection = {
      ...v2Projection,
      subagents: [child, native],
      nodes: [node("child-tool", child.id), node("native-tool", native.id), node("cycle", "cycle")],
      visibleTurnItems: [
        row({ ...command(1), nodeId: NodeId.make("child-tool") }),
        row({ ...command(2), nodeId: NodeId.make("native-tool") }),
        row({ ...command(3), nodeId: NodeId.make("child-tool") }),
        row(cyclic),
      ],
    };
    const snapshot = derivePluginActivity({ scope, status: "live", sequence: 8, projection });
    const childActor = snapshot.actors.find((actor) => actor.sourceThreadId === "child-thread")!;
    expect(snapshot.entries.map((entry) => entry.actorId)).toEqual([
      childActor.id,
      snapshot.actors.find((actor) => actor.label === "native-node")!.id,
      childActor.id,
      snapshot.actors[0]!.id,
    ]);
    expect(childActor.parentId).toBe(snapshot.actors[0]!.id);
    const childSnapshot = derivePluginActivity({
      scope: { ...scope, threadId: "child-thread" },
      status: "live",
      sequence: 1,
      projection: {
        ...v2Projection,
        thread: { ...v2Projection.thread, id: ThreadId.make("child-thread") },
      },
    });
    expect(childSnapshot.actors[0]!.id).toBe(childActor.id);
  });

  it("retains historical diff identity while current file links and structured web links stay separate", () => {
    const change: OrchestrationV2TurnItem = {
      ...command(1),
      type: "file_change",
      fileName: "src/index.ts",
      diffStr: "private-diff-body",
      changes: [{ operation: "modify", path: "src/index.ts" }],
    };
    const search: OrchestrationV2TurnItem = {
      ...command(2),
      type: "file_search",
      results: [{ fileName: "src/other.ts", line: 14, preview: "private-search-body" }],
    };
    const web: OrchestrationV2TurnItem = {
      ...command(3),
      type: "web_search",
      results: [
        { url: "https://example.test/review", snippet: "private-web-body" },
        { url: "https://user:password@example.test" },
        { url: "javascript:alert(1)" },
      ],
    };
    const snapshot = derivePluginActivity({
      scope,
      status: "cached",
      sequence: 4,
      projection: { ...v2Projection, visibleTurnItems: [row(change), row(search), row(web)] },
    });
    expect(snapshot.entries[0]!.targets.map((target) => target.kind)).toEqual(["diff", "file"]);
    expect(snapshot.entries[0]!.targets[0]).toMatchObject({ itemId: "item-1", runId: "run" });
    expect(snapshot.entries[1]!.targets[0]).toMatchObject({ path: "src/other.ts", line: 14 });
    expect(snapshot.entries[2]!.targets).toEqual([
      {
        environmentId: "environment",
        threadId: v2ThreadId,
        kind: "url",
        url: "https://example.test/review",
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("private-");
    expect(snapshot.status).toBe("cached");
  });

  it("uses observed browser pages rather than integration identity icons", () => {
    const tool: OrchestrationV2TurnItem = {
      ...command(1),
      type: "dynamic_tool",
      toolName: "browser_tool",
      toolSource: {
        key: "service",
        name: "Service",
        kind: "integration",
        icon: { _tag: "website", pageUrl: "https://service.example/" },
      },
    };
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 1,
      projection: {
        ...v2Projection,
        visibleTurnItems: [
          row(tool),
          row({
            ...tool,
            id: TurnItemId.make("observed-page"),
            ordinal: 2,
            toolIcon: { _tag: "website", pageUrl: "https://observed.example/review" },
          }),
          row({
            ...tool,
            id: TurnItemId.make("credentialed-page"),
            ordinal: 3,
            toolIcon: { _tag: "website", pageUrl: "https://user:password@observed.example/" },
          }),
          row({
            ...tool,
            id: TurnItemId.make("non-http-page"),
            ordinal: 4,
            toolIcon: { _tag: "website", pageUrl: "file:///workspace/private.html" },
          }),
        ],
      },
    });
    expect(snapshot.entries[0]!.targets[0]!.kind).toBe("activity");
    expect(snapshot.entries[1]!.targets[0]).toMatchObject({
      kind: "url",
      url: "https://observed.example/review",
    });
    expect(snapshot.entries.slice(2).map((entry) => entry.targets[0]!.kind)).toEqual([
      "activity",
      "activity",
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("service.example");
  });

  it("uses a dynamic tool's viewed image path but does not navigate to destinations from opaque output", () => {
    const tool: OrchestrationV2TurnItem = {
      ...command(1),
      type: "dynamic_tool",
      toolName: "pull_request_read",
      input: { environmentId: "remote", threadId: "other-project-thread" },
      output: {
        activityTargets: [
          {
            kind: "pull-request",
            repository: "acme/app",
            number: 42,
            url: "https://github.com/acme/app/pull/42",
          },
          { kind: "url", url: "https://output.example/private" },
        ],
      },
    };
    const image = {
      ...tool,
      id: TurnItemId.make("image"),
      ordinal: 2,
      viewedImagePath: "review.png",
    };
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 3,
      projection: { ...v2Projection, visibleTurnItems: [row(tool), row(image)] },
    });
    const targetScope = { environmentId: scope.environmentId, threadId: v2ThreadId };
    expect(snapshot.entries.map((entry) => entry.targets)).toEqual([
      [{ ...targetScope, kind: "activity", itemId: tool.id }],
      [{ ...targetScope, kind: "file", path: "review.png", sourceItemId: image.id }],
    ]);
  });

  it("uses resolved compact destinations in the canonical source scope, including child projects", () => {
    const childScope = { ...scope, threadId: "child-thread", projectId: "child-project" };
    const targets = [
      { kind: "preview", tabId: "resolved-tab" },
      { kind: "device", hostId: "host", deviceId: "device", platform: "ios", name: "Phone" },
      {
        kind: "pull-request",
        host: "github.com",
        repository: "acme/app",
        number: 42,
        url: "https://github.com/acme/app/pull/42",
      },
    ];
    const tools = ["preview_act", "device_open", "pull_request_read"];
    const snapshot = derivePluginActivity({
      scope: childScope,
      status: "live",
      sequence: 3,
      projection: {
        ...v2Projection,
        thread: {
          ...v2Projection.thread,
          id: ThreadId.make(childScope.threadId),
          projectId: ProjectId.make(childScope.projectId),
        },
        visibleTurnItems: targets.map((target, index) =>
          row({
            ...command(index),
            type: "dynamic_tool",
            threadId: ThreadId.make(childScope.threadId),
            toolName: tools[index]!,
            input: {},
            output: {
              activityTargets: [{ ...target, threadId: "spoofed", projectId: "spoofed" }],
              body: "private-tool-body",
            },
          }),
        ),
      },
    });
    expect(snapshot.entries.map((entry) => entry.targets[0])).toEqual(
      targets.map((target) => ({
        ...target,
        environmentId: childScope.environmentId,
        threadId: childScope.threadId,
        ...(target.kind === "pull-request" ? { projectId: childScope.projectId } : {}),
      })),
    );
    expect(JSON.stringify(snapshot)).not.toContain("private-");
    expect(JSON.stringify(snapshot)).not.toContain("spoofed");
  });

  it("never binds a forwarded or unknown PR destination to the source project's native panel", () => {
    const url = "https://github.com/acme/app/pull/42";
    const inputs = [{ environmentId: "remote" }, { threadId: "other-project-thread" }, undefined];
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 3,
      projection: {
        ...v2Projection,
        visibleTurnItems: inputs.map((input, index) =>
          row({
            ...command(index),
            type: "dynamic_tool",
            toolName: "pull_request_read",
            input,
            output: { host: "github.com", repository: "acme/app", number: 42, url },
          }),
        ),
      },
    });
    for (const entry of snapshot.entries) {
      expect(entry.targets).toEqual([
        { kind: "url", url, environmentId: scope.environmentId, threadId: scope.threadId },
      ]);
      expect(entry.targets[0]).not.toHaveProperty("projectId");
    }
  });

  it("includes only real workflow child threads and accepts localized fallback labels", () => {
    const workflow = {
      ...subagent("workflow", null),
      title: null,
      workflow: {
        phases: [],
        agents: [
          {
            index: 0,
            label: "Designer",
            state: "running" as const,
            childThreadId: ThreadId.make("design-thread"),
          },
          {
            index: 1,
            label: "Queued",
            state: "queued" as const,
            agentId: "provider-agent-not-app-thread",
          },
        ],
      },
    };
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 1,
      labels: {
        agent: "Agent traduit",
        fileChange: "Modification",
        fileSearch: "Recherche",
        webSearch: "Web",
        command: "Commande",
        tool: "Outil",
        checkpoint: "Point",
      },
      projection: {
        ...v2Projection,
        subagents: [workflow],
        visibleTurnItems: [row({ ...command(1), title: null })],
      },
    });
    const workflowActor = snapshot.actors.find((actor) => actor.label === "Agent traduit")!;
    expect(snapshot.actors.find((actor) => actor.sourceThreadId === "design-thread")).toMatchObject(
      { parentId: workflowActor.id },
    );
    expect(snapshot.actors).toHaveLength(3);
    expect(snapshot.entries[0]!.title).toBe("Commande");
    expect(JSON.stringify(snapshot)).not.toContain("provider-agent-not-app-thread");
  });

  it("keeps remote child targets on their actual environment without borrowing the parent thread", () => {
    const child: OrchestrationV2TurnItem = {
      ...command(1),
      type: "subagent",
      subagentId: NodeId.make("remote-task"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      remoteChild: {
        environmentId: EnvironmentId.make("remote"),
        threadId: ThreadId.make("remote-child"),
        label: "Remote machine",
      },
      prompt: "private-remote-prompt",
      result: null,
    };
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 9,
      projection: { ...v2Projection, visibleTurnItems: [row(child)] },
    });
    const entry = snapshot.entries[0]!;
    expect(entry.targets).toEqual([
      {
        environmentId: "remote",
        threadId: "remote-child",
        kind: "thread",
        targetThreadId: "remote-child",
      },
    ]);
    expect(snapshot.actors.find((actor) => actor.id === entry.actorId)).toMatchObject({
      environmentId: "remote",
      sourceThreadId: "remote-child",
      parentId: snapshot.actors[0]!.id,
    });
    expect(JSON.stringify(snapshot)).not.toContain("private-remote-prompt");
  });

  it("keeps the newest PLUGIN_ACTIVITY_MAX_ENTRIES and marks dropped work as truncated", () => {
    const count = PLUGIN_ACTIVITY_MAX_ENTRIES + 12;
    const items = Array.from({ length: count }, (_, index) => row(command(index)));
    const last: OrchestrationV2TurnItem = {
      ...command(count),
      type: "file_search",
      title: "x".repeat(1000),
      results: Array.from({ length: 1000 }, (_, index) => ({ fileName: `${index}.ts` })),
    };
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 1,
      projection: { ...v2Projection, visibleTurnItems: [...items, row(last)] },
    });
    expect(PLUGIN_ACTIVITY_MAX_ENTRIES).toBe(128);
    expect(snapshot.entries.map((entry) => entry.itemId)).toEqual(
      [...items, row(last)].slice(-PLUGIN_ACTIVITY_MAX_ENTRIES).map((item) => item.sourceItemId),
    );
    expect(snapshot.entries.at(-1)!.title).toHaveLength(256);
    expect(snapshot.entries.at(-1)!.targets).toHaveLength(16);
    expect(snapshot.truncated).toBe(true);
    const atLimit = derivePluginActivity({
      scope,
      status: "live",
      sequence: 1,
      projection: { ...v2Projection, visibleTurnItems: items.slice(-PLUGIN_ACTIVITY_MAX_ENTRIES) },
    });
    expect(atLimit.entries).toHaveLength(PLUGIN_ACTIVITY_MAX_ENTRIES);
    expect(atLimit.truncated).toBe(false);
  });

  it("excludes rolled-back work and its actors from the activity snapshot", () => {
    const rolledBackItem = command(1);
    const kept = { ...command(2), runId: RunId.make("current") };
    const snapshot = derivePluginActivity({
      scope,
      status: "live",
      sequence: 1,
      projection: {
        ...v2Projection,
        runs: [
          {
            id: rolledBackItem.runId!,
            threadId: v2ThreadId,
            ordinal: 1,
            providerInstanceId: v2Projection.thread.providerInstanceId,
            modelSelection: v2Projection.thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("rolled-back-message"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "rolled_back",
            requestedAt: v2Now,
            startedAt: v2Now,
            completedAt: v2Now,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
        subagents: [subagent("rolled-back-child", "undone-thread")],
        visibleTurnItems: [row(rolledBackItem), row(kept)],
      },
    });
    expect(snapshot.entries.map((entry) => entry.itemId)).toEqual([kept.id]);
    expect(snapshot.actors.map((actor) => actor.sourceThreadId)).toEqual([v2ThreadId]);
  });

  it("does not project another thread or project into the current scope, including deleted state", () => {
    const projection = { ...v2Projection, visibleTurnItems: [row(command(1))] };
    for (const input of [
      { scope: { ...scope, threadId: "other" }, status: "live" as const },
      { scope: { ...scope, projectId: "other" }, status: "live" as const },
      { scope, status: "deleted" as const },
    ]) {
      expect(derivePluginActivity({ ...input, sequence: 8, projection })).toMatchObject({
        entries: [],
        actors: [],
        truncated: false,
      });
    }
  });

  it("has a platform-neutral runtime import graph and no window or document globals", async () => {
    const bannedPackage =
      /^(?:~\/|@expo\/|expo|react(?:-dom|-native)?(?:\/|$)|(?:jsdom|happy-dom|dompurify)(?:\/|$)|@testing-library\/(?:dom|react)(?:\/|$)|@t3tools\/(?:web|mobile)(?:\/|$))/u;
    const bannedPath = /(?:^|\/)(?:apps\/(?:web|mobile)\/|(?:dom|browser)(?:[./]|$))/u;
    const visited = new Set<string>();
    const seen = new Set<string>();
    const files = [new URL("./pluginActivity.ts", import.meta.url)];
    for (const file of files) {
      if (visited.has(file.href)) continue;
      visited.add(file.href);
      const filename = NodeURL.fileURLToPath(file);
      const source = NodeFS.readFileSync(file, "utf8");
      const { code } = await transform(filename, source, {
        typescript: { onlyRemoveTypeImports: true },
        define: {
          window: "__pluginActivityDomGlobal",
          document: "__pluginActivityDomGlobal",
          "globalThis.window": "__pluginActivityDomGlobal",
          "globalThis.document": "__pluginActivityDomGlobal",
        },
      });
      expect(code, filename).not.toContain("__pluginActivityDomGlobal");
      for (const specifier of runtimeImports(parseSync(filename, code).program)) {
        seen.add(specifier);
        expect(specifier, filename).not.toMatch(bannedPackage);
        expect(specifier, filename).not.toMatch(bannedPath);
        if (specifier.startsWith("./") || specifier.startsWith("../")) {
          files.push(new URL(specifier, file));
        }
      }
    }
    // The walk must see the real runtime edges, and type-only imports must stay erased.
    expect([...seen].toSorted()).toEqual([
      "@t3tools/plugin-api/activity",
      "@t3tools/shared/toolOutput",
      "effect/DateTime",
    ]);
  });
});

function* runtimeImports(node: unknown): Generator<string> {
  if (!node || typeof node !== "object") return;
  if (
    "type" in node &&
    (node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ImportExpression") &&
    "source" in node &&
    node.source &&
    typeof node.source === "object" &&
    "value" in node.source &&
    typeof node.source.value === "string"
  ) {
    yield node.source.value;
  }
  for (const child of Object.values(node)) yield* runtimeImports(child);
}
