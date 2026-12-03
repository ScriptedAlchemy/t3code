import type { ActivityActor, ActivityEntry, WorkspaceResource } from "@t3tools/plugin-api/ui";
import { describe, expect, it } from "vite-plus/test";

import {
  mergeWorkspaceActivityEntries,
  visitWorkspaceActivityChildren,
  workspaceActivitySourceThreadIds,
} from "./workspaceActivityEntries";

const entry = (id: string, actorId: string, updatedAt: string): ActivityEntry => ({
  id,
  actorId,
  updatedAt,
  itemId: id,
  runId: null,
  kind: "dynamic_tool",
  status: "completed",
  title: id,
  targets: [],
});

describe("workspace activity merge", () => {
  const actor = (threadId: string, environmentId = "local"): ActivityActor => ({
    id: `actor:${environmentId}:${threadId}`,
    sourceThreadId: threadId,
    environmentId,
    label: threadId,
  });

  it("recursively visits canonical local descendants once, ignoring native aliases, remote actors, and cycles", () => {
    const visited: string[] = [];
    const descendants: Record<string, ActivityActor[]> = {
      child: [actor("grandchild"), actor("root")],
      grandchild: [actor("great-grandchild"), actor("child"), actor("elsewhere", "remote")],
      "great-grandchild": [actor("grandchild")],
    };
    const result = visitWorkspaceActivityChildren({
      environmentId: "local",
      threadId: "root",
      actors: [
        actor("root"),
        actor("child"),
        { ...actor("child"), id: "native-alias" },
        actor("elsewhere", "remote"),
      ],
      visit: (child) => {
        visited.push(child.sourceThreadId);
        return descendants[child.sourceThreadId];
      },
    });
    expect(visited).toEqual(["child", "grandchild", "great-grandchild"]);
    expect(result.children.map((child) => child.sourceThreadId)).toEqual(visited);
    expect(result.truncated).toBe(false);
  });

  it("shares one eight-stream budget across siblings and every descendant depth", () => {
    const visited: string[] = [];
    const result = visitWorkspaceActivityChildren({
      environmentId: "local",
      threadId: "root",
      actors: [actor("child-a"), actor("child-b")],
      visit: (child) => {
        visited.push(child.sourceThreadId);
        return [actor(`${child.sourceThreadId}-next`)];
      },
    });
    expect(visited).toHaveLength(8);
    expect(visited.slice(0, 4)).toEqual(["child-a", "child-b", "child-a-next", "child-b-next"]);
    expect(result.children).toHaveLength(8);
    expect(result.truncated).toBe(true);
  });

  it("authorizes canonical grandchildren discovered in a child snapshot after their rows are evicted, but excludes remote actors", () => {
    const environmentId = "environment-a";
    const canonicalActors: ActivityActor[] = [
      { id: "root", label: "Root", environmentId, sourceThreadId: "root-thread" },
      {
        id: "child",
        label: "Child",
        environmentId,
        sourceThreadId: "child-thread",
        parentId: "root",
      },
      {
        id: "grandchild",
        label: "Grandchild",
        environmentId,
        sourceThreadId: "grandchild-thread",
        parentId: "child",
      },
      {
        id: "native-child",
        label: "Native child",
        environmentId,
        sourceThreadId: "child-thread",
        parentId: "child",
      },
      {
        id: "remote-grandchild",
        label: "Remote grandchild",
        environmentId: "environment-b",
        sourceThreadId: "remote-thread",
        parentId: "child",
      },
    ];
    const target: WorkspaceResource = {
      kind: "thread",
      environmentId,
      threadId: "grandchild-thread",
      targetThreadId: "grandchild-thread",
    };
    const grandchild = {
      ...entry("grandchild-card", "grandchild", "2026-01-01T00:00:01Z"),
      targets: [target],
    };
    const newChildWork = Array.from({ length: 128 }, (_, index) =>
      entry(`child-${index}`, "child", "2026-01-01T00:00:02Z"),
    );
    const sourceThreadIds = workspaceActivitySourceThreadIds(environmentId, canonicalActors);
    const merged = mergeWorkspaceActivityEntries([[grandchild, ...newChildWork]]);

    expect(sourceThreadIds).toEqual(["root-thread", "child-thread", "grandchild-thread"]);
    expect(sourceThreadIds).toContain(target.threadId);
    expect(sourceThreadIds).not.toContain("remote-thread");
    expect(merged.entries).not.toContain(grandchild);
    expect(workspaceActivitySourceThreadIds(environmentId, canonicalActors)).toContain(
      target.threadId,
    );
  });

  it("preserves canonical source order for equal timestamps and late updates to older tools", () => {
    const root = [
      entry("z-first", "root", "2026-01-01T00:00:03Z"),
      entry("a-second", "root", "2026-01-01T00:00:01Z"),
      entry("c-third", "root", "2026-01-01T00:00:01Z"),
    ];
    const child = [entry("child-first", "child", "2026-01-01T00:00:02Z")];
    const merged = mergeWorkspaceActivityEntries([root, child]);
    expect(merged.entries.filter((item) => item.actorId === "root")).toEqual(root);
    expect(merged.entries.at(-1)?.id).toBe("c-third");
    expect(merged.truncated).toBe(false);
  });

  it("bounds retained rows without letting a busy child remove its parent's current work", () => {
    const root = Array.from({ length: 12 }, (_, index) =>
      entry(`root-${index}`, "root", "2026-01-01T00:00:01Z"),
    );
    const child = Array.from({ length: 128 }, (_, index) =>
      entry(`child-${index}`, "child", "2026-01-01T00:00:02Z"),
    );
    const merged = mergeWorkspaceActivityEntries([root, child]);
    expect(merged.entries).toHaveLength(128);
    expect(merged.entries.filter((item) => item.actorId === "root")).toEqual(root.slice(-8));
    expect(merged.entries.filter((item) => item.actorId === "child").at(-1)).toEqual(child.at(-1));
    expect(merged.truncated).toBe(true);
  });
});
