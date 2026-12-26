import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { PluginActivityLabels } from "@t3tools/client-runtime/state/plugin-activity";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ActivityScope, ActivitySnapshot } from "@t3tools/plugin-api/ui";
import * as DateTime from "effect/DateTime";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, rs } from "@rstest/core";

import { workspaceActivityAtom } from "./workspaceActivity";

const detail = await rs.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  const { scopedThreadKey } = await import("@t3tools/client-runtime/environment");
  const quiet = Atom.family((_key: string) =>
    Atom.make<{ projection: ThreadStructure } | null>(null),
  );
  const status = Atom.family((_key: string) =>
    Atom.make<ActivitySnapshot["status"]>("synchronizing"),
  );
  const sequence = Atom.family((_key: string) => Atom.make(0));
  return {
    quietThreadAtom: rs.fn((ref: Parameters<typeof scopedThreadKey>[0]) =>
      quiet(scopedThreadKey(ref)),
    ),
    statusAtom: rs.fn((ref: Parameters<typeof scopedThreadKey>[0]) => status(scopedThreadKey(ref))),
    sequenceAtom: rs.fn((ref: Parameters<typeof scopedThreadKey>[0]) =>
      sequence(scopedThreadKey(ref)),
    ),
  };
});

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Replace only the connection-backed thread details; exercise the real atom family and registry lifecycle.
rs.mock("./threads", () => ({ environmentThreadDetails: detail }));

const labels: PluginActivityLabels = {
  agent: "Agent",
  fileChange: "File change",
  fileSearch: "File search",
  webSearch: "Web search",
  command: "Command",
  tool: "Tool",
  checkpoint: "Checkpoint",
};

function scope(projectId: string, threadId: string): ActivityScope {
  return { environmentId: "local", projectId, threadId };
}

const activity = (selected: ActivityScope) =>
  workspaceActivityAtom(JSON.stringify([selected, labels]));

type ActivityProjectionFixture = Pick<
  ThreadStructure,
  "nodes" | "providerThreads" | "runs" | "visibleTurnItems"
> & {
  readonly thread: Pick<
    ThreadStructure["thread"],
    "id" | "projectId" | "title" | "deletedAt" | "lineage"
  >;
  readonly subagents: ReadonlyArray<
    Pick<
      ThreadStructure["subagents"][number],
      "id" | "threadId" | "runId" | "parentNodeId" | "childThreadId" | "title"
    >
  >;
};

function projection(
  selected: ActivityScope,
  options: {
    readonly children?: ReadonlyArray<string>;
    readonly items?: ReadonlyArray<{ id: string; second: number; title?: string }>;
  } = {},
): ThreadStructure {
  const threadId = ThreadId.make(selected.threadId);
  const visibleTurnItems = (options.items ?? [{ id: `${threadId}-work`, second: 1 }]).map(
    ({ id, second, title }, position): ThreadStructure["visibleTurnItems"][number] => {
      const itemId = TurnItemId.make(id);
      const updatedAt = DateTime.makeUnsafe(`2026-01-01T00:00:0${second}Z`);
      return {
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: itemId,
        item: {
          id: itemId,
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: position,
          type: "command_execution",
          status: "completed",
          title: title ?? id,
          startedAt: updatedAt,
          completedAt: updatedAt,
          updatedAt,
          input: "true",
        },
      };
    },
  );
  const fixture: ActivityProjectionFixture = {
    thread: {
      id: threadId,
      projectId: ProjectId.make(selected.projectId),
      title: `Thread ${threadId}`,
      deletedAt: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    },
    nodes: [],
    subagents: (options.children ?? []).map((id) => ({
      id: NodeId.make(`${threadId}:${id}`),
      threadId,
      runId: null,
      parentNodeId: NodeId.make(`${threadId}:node`),
      childThreadId: ThreadId.make(id),
      title: `Relation to ${id}`,
    })),
    providerThreads: [],
    runs: [],
    visibleTurnItems,
  };
  return fixture as ThreadStructure;
}

function setup() {
  detail.quietThreadAtom.mockClear();
  detail.statusAtom.mockClear();
  detail.sequenceAtom.mockClear();
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const ref = (selected: ActivityScope) =>
    scopeThreadRef(EnvironmentId.make(selected.environmentId), ThreadId.make(selected.threadId));
  const setProjection = (selected: ActivityScope, next: ThreadStructure) =>
    registry.set(detail.quietThreadAtom(ref(selected)), { projection: next });
  const setStatus = (selected: ActivityScope, status: ActivitySnapshot["status"]) =>
    registry.set(detail.statusAtom(ref(selected)), status);

  return {
    registry,
    read: (selected: ActivityScope) => registry.get(activity(selected)),
    setProjection,
    setStatus,
    seed(
      selected: ActivityScope,
      next = projection(selected),
      status: ActivitySnapshot["status"] = "live",
      sequence = 1,
    ) {
      setProjection(selected, next);
      setStatus(selected, status);
      registry.set(detail.sequenceAtom(ref(selected)), sequence);
    },
    flush() {
      for (let task = scheduled.shift(); task !== undefined; task = scheduled.shift()) task();
    },
    [Symbol.dispose]: () => registry.dispose(),
  };
}

const itemIds = (snapshot: ActivitySnapshot) => snapshot.entries.map((entry) => entry.itemId);
const actorThreadIds = (snapshot: ActivitySnapshot) =>
  snapshot.actors.map((actor) => actor.sourceThreadId);

describe("workspaceActivityAtom", () => {
  it("drops the previous project's root and child activity on a project switch", () => {
    using harness = setup();
    const a = scope("project-a", "thread-a");
    const child = scope(a.projectId, "child-a");
    const b = scope("project-b", "thread-b");
    harness.seed(a, projection(a, { children: [child.threadId] }));
    harness.seed(child);
    harness.seed(b);

    const before = harness.read(a);
    expect(itemIds(before.snapshot)).toEqual(["thread-a-work", "child-a-work"]);
    expect(actorThreadIds(before.snapshot)).toEqual([a.threadId, child.threadId]);
    expect(before.sourceThreadIds).toEqual([a.threadId, child.threadId]);

    const after = harness.read(b);
    expect(after.snapshot.scope).toEqual(b);
    expect(itemIds(after.snapshot)).toEqual(["thread-b-work"]);
    expect(actorThreadIds(after.snapshot)).toEqual([b.threadId]);
    expect(after.sourceThreadIds).toEqual([b.threadId]);
  });

  it("releases unmounted activity nodes across 50 project selections", () => {
    using harness = setup();
    const { registry } = harness;
    const baseline = registry.getNodes().size;
    for (let index = 0; index < 50; index++) {
      const selected = scope(`project-${index}`, `thread-${index}`);
      harness.seed(selected);
      const atom = activity(selected);
      const unmount = registry.mount(atom);
      harness.flush();
      expect(registry.getNodes().has(atom)).toBe(true);
      expect(itemIds(registry.get(atom).snapshot)).toEqual([`${selected.threadId}-work`]);

      unmount();
      harness.flush();
      expect(registry.getNodes().has(atom)).toBe(false);
    }
    expect(registry.getNodes().size).toBe(baseline);
  });

  it("clears entries and sources when a selected thread is deleted or moves away", () => {
    using harness = setup();
    const selected = scope("project-a", "root");
    harness.seed(selected);
    expect(itemIds(harness.read(selected).snapshot)).toEqual(["root-work"]);

    harness.setStatus(selected, "deleted");
    const deleted = harness.read(selected);
    expect(deleted.snapshot.status).toBe("deleted");
    expect(deleted.snapshot.entries).toEqual([]);
    expect(deleted.sourceThreadIds).toEqual([]);

    harness.setProjection(selected, projection(scope("project-b", selected.threadId)));
    harness.setStatus(selected, "live");
    const moved = harness.read(selected);
    expect(moved.snapshot.entries).toEqual([]);
    expect(moved.sourceThreadIds).toEqual([]);
  });

  it("returns a stable empty snapshot immediately without reading thread details", () => {
    using harness = setup();
    const selected = scope("empty-project", "");
    const atom = activity(selected);
    const first = harness.registry.get(atom);
    expect(first).toEqual({
      snapshot: {
        scope: selected,
        status: "empty",
        sequence: 0,
        actors: [],
        entries: [],
        truncated: false,
      },
      sourceThreadIds: [],
    });
    expect(harness.read(selected)).toBe(first);
    expect(detail.quietThreadAtom).not.toHaveBeenCalled();
    expect(detail.statusAtom).not.toHaveBeenCalled();
    expect(detail.sequenceAtom).not.toHaveBeenCalled();
  });

  it("merges root and child work by timestamp while a cached child keeps it synchronizing", () => {
    using harness = setup();
    const root = scope("project-a", "root");
    const child = scope(root.projectId, "child");
    harness.seed(
      root,
      projection(root, {
        children: [child.threadId],
        items: [
          { id: "shared", second: 2, title: "Root copy" },
          { id: "shared", second: 4, title: "Duplicate root copy" },
          { id: "last", second: 5 },
        ],
      }),
      "live",
      17,
    );
    harness.seed(
      child,
      projection(child, { items: [{ id: "shared", second: 1, title: "Child copy" }] }),
      "cached",
      9,
    );

    const { snapshot } = harness.read(root);
    expect(snapshot.status).toBe("synchronizing");
    expect(snapshot.sequence).toBe(17);
    expect(snapshot.entries.map((entry) => entry.title)).toEqual([
      "Child copy",
      "Root copy",
      "last",
    ]);
    expect(new Set(snapshot.entries.map((entry) => entry.id)).size).toBe(3);

    harness.setStatus(child, "live");
    expect(harness.read(root).snapshot.status).toBe("live");
  });

  it("terminates cycles without replacing the root actor or visiting work twice", () => {
    using harness = setup();
    const root = scope("project-a", "root");
    const child = scope(root.projectId, "child");
    harness.seed(root, projection(root, { children: [child.threadId] }));
    harness.seed(child, projection(child, { children: [root.threadId, child.threadId] }));

    const { snapshot, sourceThreadIds } = harness.read(root);
    expect(itemIds(snapshot)).toEqual(["root-work", "child-work"]);
    expect(actorThreadIds(snapshot)).toEqual([root.threadId, child.threadId]);
    expect(snapshot.actors[0]).toEqual({
      id: snapshot.entries[0]?.actorId,
      label: "Thread root",
      environmentId: root.environmentId,
      sourceThreadId: root.threadId,
    });
    expect(sourceThreadIds).toEqual([root.threadId, child.threadId]);
    expect(snapshot.truncated).toBe(false);
  });

  it("excludes foreign and deleted children but keeps unloaded canonical source IDs", () => {
    using harness = setup();
    const root = scope("project-a", "root");
    const moved = scope(root.projectId, "moved-child");
    const deleted = scope(root.projectId, "deleted-child");
    const unloaded = scope(root.projectId, "unloaded-child");
    harness.seed(
      root,
      projection(root, { children: [moved.threadId, deleted.threadId, unloaded.threadId] }),
    );
    harness.seed(moved);
    harness.seed(deleted);
    const before = harness.read(root);
    expect(itemIds(before.snapshot)).toEqual([
      "root-work",
      "moved-child-work",
      "deleted-child-work",
    ]);
    expect(before.sourceThreadIds).toEqual([
      root.threadId,
      moved.threadId,
      deleted.threadId,
      unloaded.threadId,
    ]);

    harness.setProjection(moved, projection(scope("project-b", moved.threadId)));
    harness.setStatus(deleted, "deleted");
    const after = harness.read(root);
    expect(itemIds(after.snapshot)).toEqual(["root-work"]);
    expect(after.sourceThreadIds).toEqual([root.threadId, unloaded.threadId]);
  });
});
