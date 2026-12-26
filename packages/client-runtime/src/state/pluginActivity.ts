import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  workspaceResourceKey,
  type ActivityActor,
  type ActivityEntry,
  type ActivityScope,
  type ActivitySnapshot,
  type WorkspaceResource,
} from "@t3tools/plugin-api/activity";
import { activityTargetsFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";

/**
 * Plugin activity is a platform-neutral read model shared by web and mobile: this module imports
 * no DOM, React or React Native code and reads time only from the projection.
 *
 * A snapshot keeps at most this many entries. When the scope holds more, the newest are kept,
 * older entries are dropped and `truncated` is set.
 */
export const PLUGIN_ACTIVITY_MAX_ENTRIES = 128;
const MAX_ENTRIES = PLUGIN_ACTIVITY_MAX_ENTRIES;
const MAX_ACTORS = MAX_ENTRIES + 1;
const MAX_TARGETS = 16;
const MAX_LABEL = 256;
const MAX_LOCATION = 4096;

export function resolveWorkspaceRuntimeRequest(input: {
  readonly scope: ActivityScope;
  readonly resource: Extract<WorkspaceResource, { kind: "runtime-request" }>;
  readonly sourceThreadIds: ReadonlyArray<string>;
  readonly root: Pick<ThreadStructure, "thread"> | null;
  readonly rootStatus: ActivitySnapshot["status"];
  readonly owner: Pick<ThreadStructure, "thread" | "runtimeRequests" | "turnItems"> | null;
  readonly ownerStatus: ActivitySnapshot["status"];
}) {
  const { resource, scope, root, owner } = input;
  if (
    resource.environmentId !== scope.environmentId ||
    !input.sourceThreadIds.includes(resource.threadId) ||
    input.rootStatus !== "live" ||
    root?.thread.id !== scope.threadId ||
    root.thread.projectId !== scope.projectId ||
    root.thread.deletedAt !== null ||
    input.ownerStatus !== "live" ||
    owner?.thread.id !== resource.threadId ||
    owner.thread.deletedAt !== null
  )
    return null;
  const request = owner.runtimeRequests.find((candidate) => candidate.id === resource.requestId);
  if (
    !request ||
    request.status !== "pending" ||
    request.kind === "auth_refresh" ||
    request.kind === "dynamic_tool_call"
  )
    return null;
  if (request.kind === "user_input") {
    // The composer displays the last matching item, even when an older copy had questions.
    const item = owner.turnItems.findLast(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === request.id,
    );
    if (
      item?.type !== "user_input_request" ||
      item.threadId !== resource.threadId ||
      item.questions.length === 0
    )
      return null;
  }
  return request;
}

export interface PluginActivityLabels {
  readonly agent: string;
  readonly fileChange: string;
  readonly fileSearch: string;
  readonly webSearch: string;
  readonly command: string;
  readonly tool: string;
  readonly checkpoint: string;
}

const DEFAULT_LABELS: PluginActivityLabels = {
  agent: "Agent",
  fileChange: "File change",
  fileSearch: "File search",
  webSearch: "Web search",
  command: "Command",
  tool: "Tool",
  checkpoint: "Checkpoint",
};

type ActivityItem = Extract<ThreadStructureTurnItem, { readonly type: ActivityEntry["kind"] }>;
type SubagentIdentity = Pick<
  OrchestrationV2Subagent,
  "id" | "threadId" | "childThreadId" | "remoteChild" | "title"
>;

function isActivityItem(item: ThreadStructureTurnItem): item is ActivityItem {
  switch (item.type) {
    case "file_change":
    case "file_search":
    case "web_search":
    case "command_execution":
    case "dynamic_tool":
    case "subagent":
    case "checkpoint":
      return true;
    default:
      return false;
  }
}

const threadActorId = (environmentId: string, threadId: string) =>
  JSON.stringify(["thread", environmentId, threadId]);

function subagentActor(
  scope: ActivityScope,
  subagent: SubagentIdentity,
  labels: PluginActivityLabels,
): ActivityActor {
  const environmentId = subagent.remoteChild?.environmentId ?? scope.environmentId;
  const threadId = subagent.remoteChild?.threadId ?? subagent.childThreadId;
  return {
    id:
      threadId === null
        ? JSON.stringify(["subagent", environmentId, subagent.threadId, subagent.id])
        : threadActorId(environmentId, threadId),
    label: (subagent.title?.trim() || labels.agent).slice(0, MAX_LABEL),
    environmentId,
    sourceThreadId: threadId ?? subagent.threadId,
    parentId: threadActorId(scope.environmentId, subagent.threadId),
  };
}

function location(value: string | undefined): string | undefined {
  return value !== undefined &&
    value.length > 0 &&
    value.length <= MAX_LOCATION &&
    !value.includes("\0")
    ? value
    : undefined;
}

function webUrl(value: string | undefined): string | undefined {
  const candidate = location(value);
  if (candidate === undefined) return undefined;
  try {
    const url = new URL(candidate);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function itemTargets(scope: ActivityScope, item: ActivityItem): ReadonlyArray<WorkspaceResource> {
  const resourceScope = { environmentId: scope.environmentId, threadId: item.threadId };
  const targets: WorkspaceResource[] = [];
  switch (item.type) {
    case "file_change": {
      const path = location(item.changes?.[0]?.path ?? item.fileName);
      targets.push({
        ...resourceScope,
        kind: "diff",
        itemId: item.id,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(path === undefined ? {} : { path }),
      });
      for (const change of item.changes ?? [{ path: item.fileName }]) {
        const filePath = location(change.path);
        if (filePath !== undefined)
          targets.push({ ...resourceScope, kind: "file", path: filePath, sourceItemId: item.id });
        if (targets.length >= MAX_TARGETS) break;
      }
      break;
    }
    case "file_search":
      for (const result of item.results ?? []) {
        const path = location(result.fileName);
        if (path !== undefined)
          targets.push({
            ...resourceScope,
            kind: "file",
            path,
            ...(result.line === undefined ? {} : { line: result.line }),
            sourceItemId: item.id,
          });
        if (targets.length >= MAX_TARGETS) break;
      }
      break;
    case "web_search":
      for (const result of item.results ?? []) {
        const url = webUrl(result.url);
        if (url !== undefined) targets.push({ ...resourceScope, kind: "url", url });
        if (targets.length >= MAX_TARGETS) break;
      }
      break;
    case "command_execution":
      targets.push({ ...resourceScope, kind: "command", itemId: item.id });
      break;
    case "dynamic_tool": {
      for (const target of activityTargetsFromToolItem(item, resourceScope)) {
        targets.push(
          target.kind === "pull-request"
            ? { ...resourceScope, ...target, projectId: scope.projectId }
            : { ...resourceScope, ...target },
        );
      }
      const path = location(item.viewedImagePath);
      if (path !== undefined)
        targets.push({ ...resourceScope, kind: "file", path, sourceItemId: item.id });
      // Source icons identify an integration; only the item icon names its observed browser page.
      const icon = item.toolIcon;
      const url = icon?._tag === "website" ? webUrl(icon.pageUrl) : undefined;
      if (url !== undefined) targets.push({ ...resourceScope, kind: "url", url });
      break;
    }
    case "subagent": {
      const threadId = item.remoteChild?.threadId ?? item.childThreadId;
      if (threadId !== null)
        targets.push({
          environmentId: item.remoteChild?.environmentId ?? scope.environmentId,
          threadId,
          kind: "thread",
          targetThreadId: threadId,
        });
      break;
    }
    case "checkpoint":
      break;
  }
  if (targets.length === 0) targets.push({ ...resourceScope, kind: "activity", itemId: item.id });
  return [
    ...new Map(targets.map((target) => [workspaceResourceKey(target), target])).values(),
  ].slice(0, MAX_TARGETS);
}

function itemTitle(item: ActivityItem, labels: PluginActivityLabels): string {
  const title = item.title?.trim();
  if (title) return title.slice(0, MAX_LABEL);
  switch (item.type) {
    case "file_change":
      return (item.fileName || labels.fileChange).slice(0, MAX_LABEL);
    case "file_search":
      return labels.fileSearch;
    case "web_search":
      return labels.webSearch;
    case "command_execution":
      return labels.command;
    case "dynamic_tool":
      return item.toolName?.slice(0, MAX_LABEL) || labels.tool;
    case "subagent":
      return labels.agent;
    case "checkpoint":
      return labels.checkpoint;
  }
}

export function derivePluginActivity(input: {
  readonly scope: ActivityScope;
  readonly status: ActivitySnapshot["status"];
  readonly sequence: number;
  readonly projection: ThreadStructure | null;
  readonly labels?: PluginActivityLabels;
}): ActivitySnapshot {
  const { scope, projection } = input;
  const labels = input.labels ?? DEFAULT_LABELS;
  const empty: ActivitySnapshot = {
    scope,
    status: input.status,
    sequence: input.sequence,
    actors: [],
    entries: [],
    truncated: false,
  };
  if (
    projection === null ||
    input.status === "deleted" ||
    projection.thread.id !== scope.threadId ||
    projection.thread.projectId !== scope.projectId
  )
    return empty;

  const root: ActivityActor = {
    id: threadActorId(scope.environmentId, scope.threadId),
    label: projection.thread.title.slice(0, MAX_LABEL),
    environmentId: scope.environmentId,
    sourceThreadId: scope.threadId,
    ...(projection.thread.lineage.relationshipToParent === "subagent" &&
    projection.thread.lineage.parentThreadId !== null
      ? { parentId: threadActorId(scope.environmentId, projection.thread.lineage.parentThreadId) }
      : {}),
  };
  const actors = new Map<string, ActivityActor>([[root.id, root]]);
  const nodes = new Map<string, OrchestrationV2ExecutionNode>(
    projection.nodes
      .filter((node) => node.threadId === scope.threadId)
      .map((node) => [node.id, node]),
  );
  const subagents = new Map<string, OrchestrationV2Subagent>(
    projection.subagents
      .filter((subagent) => subagent.threadId === scope.threadId)
      .map((subagent) => [subagent.id, subagent]),
  );
  const providerOwners = new Map(
    projection.providerThreads.map((thread) => [thread.id, thread.ownerNodeId]),
  );
  const rolledBack = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const parentSubagent = (nodeId: string | null): OrchestrationV2Subagent | undefined => {
    const visited = new Set<string>();
    let current = nodeId;
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const subagent = subagents.get(current);
      if (subagent !== undefined) return subagent;
      current = nodes.get(current)?.parentNodeId ?? null;
    }
    return undefined;
  };
  const actorOf = (subagent: SubagentIdentity): ActivityActor => {
    const actor = subagentActor(scope, subagent, labels);
    const record = subagents.get(subagent.id);
    const parent = parentSubagent(record?.parentNodeId ?? null);
    return parent === undefined || parent.id === subagent.id
      ? actor
      : { ...actor, parentId: subagentActor(scope, parent, labels).id };
  };
  const entries: ActivityEntry[] = [];
  let truncated = false;
  for (let index = projection.visibleTurnItems.length - 1; index >= 0; index--) {
    const row = projection.visibleTurnItems[index]!;
    const item = row.item;
    if (
      row.visibility !== "local" ||
      row.sourceThreadId !== scope.threadId ||
      item.threadId !== scope.threadId ||
      !isActivityItem(item) ||
      (item.runId !== null && rolledBack.has(item.runId))
    )
      continue;
    if (entries.length === MAX_ENTRIES) {
      truncated = true;
      break;
    }
    const owner =
      parentSubagent(item.nodeId) ??
      parentSubagent(
        item.providerThreadId === null ? null : (providerOwners.get(item.providerThreadId) ?? null),
      );
    const actor =
      item.type === "subagent"
        ? actorOf({
            id: item.subagentId,
            threadId: item.threadId,
            childThreadId: item.childThreadId,
            ...(item.remoteChild === undefined ? {} : { remoteChild: item.remoteChild }),
            title: item.title,
          })
        : owner === undefined
          ? root
          : actorOf(owner);
    actors.set(actor.id, actor);
    entries.push({
      id: JSON.stringify([scope.environmentId, row.sourceThreadId, row.sourceItemId]),
      itemId: row.sourceItemId,
      actorId: actor.id,
      runId: item.runId,
      kind: item.type,
      title: itemTitle(item, labels).slice(0, MAX_LABEL),
      status: item.status,
      updatedAt: DateTime.formatIso(item.updatedAt),
      targets: itemTargets(scope, item),
    });
  }
  for (const subagent of subagents.values()) {
    if (subagent.runId !== null && rolledBack.has(subagent.runId)) continue;
    const actor = actorOf(subagent);
    if (actors.has(actor.id)) continue;
    if (actors.size === MAX_ACTORS) {
      truncated = true;
      break;
    }
    actors.set(actor.id, actor);
  }
  for (const subagent of subagents.values()) {
    if (subagent.runId !== null && rolledBack.has(subagent.runId)) continue;
    for (const child of subagent.workflow?.agents ?? []) {
      if (child.childThreadId === undefined) continue;
      const id = threadActorId(scope.environmentId, child.childThreadId);
      if (actors.has(id)) continue;
      if (actors.size === MAX_ACTORS) {
        truncated = true;
        break;
      }
      actors.set(id, {
        id,
        label: child.label.slice(0, MAX_LABEL),
        environmentId: scope.environmentId,
        sourceThreadId: child.childThreadId,
        parentId: actorOf(subagent).id,
      });
    }
  }
  return {
    ...empty,
    actors: [...actors.values()],
    entries: entries.reverse(),
    truncated,
  };
}
