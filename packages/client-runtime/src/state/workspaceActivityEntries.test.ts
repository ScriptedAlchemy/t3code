import type { ActivityActor, ActivityEntry } from "@t3tools/plugin-api/ui";
import { describe, expect, it } from "@rstest/core";

import {
  mergeWorkspaceActivityEntries,
  visitWorkspaceActivityChildren,
  workspaceActivitySourceThreadIds,
} from "./workspaceActivityEntries.ts";

const entry = (id: string, actorId: string, second: number): ActivityEntry => ({
  id,
  actorId,
  updatedAt: `2026-01-01T00:00:0${second}Z`,
  itemId: id,
  runId: null,
  kind: "command_execution",
  status: "completed",
  title: id,
  targets: [],
});

const actor = (sourceThreadId: string, environmentId = "local"): ActivityActor => ({
  id: `${environmentId}:${sourceThreadId}`,
  sourceThreadId,
  environmentId,
  label: sourceThreadId,
});

function stream(actorId: string, length: number, second: number) {
  return Array.from({ length }, (_, index) => entry(`${actorId}-${index}`, actorId, second));
}

describe("mergeWorkspaceActivityEntries", () => {
  it("merges by head timestamp, breaking ties by stream without reordering a projection", () => {
    const first = entry("root-first", "root", 3);
    const lateUpdate = entry("root-second", "root", 1);
    const earlierChild = entry("child-first", "child", 2);
    const tiedChild = entry("child-second", "child", 3);
    const streams = [[first, lateUpdate], [], [earlierChild, tiedChild]];
    const expected = { entries: [earlierChild, first, lateUpdate, tiedChild], truncated: false };

    expect(mergeWorkspaceActivityEntries(streams)).toEqual(expected);
    expect(mergeWorkspaceActivityEntries(streams)).toEqual(expected);
  });

  it("keeps the first copy in stream order even if another copy has an earlier timestamp", () => {
    const first = entry("shared", "root", 4);
    const laterInRoot = { ...first, title: "Later copy in root" };
    const earlierInChild = entry("shared", "child", 1);
    const childWork = entry("child-work", "child", 2);

    expect(
      mergeWorkspaceActivityEntries([
        [first, laterInRoot],
        [earlierInChild, childWork],
      ]),
    ).toEqual({ entries: [childWork, first], truncated: false });
  });

  it("does not report truncation when duplicates leave exactly 128 unique entries", () => {
    const root = stream("root", 128, 2);
    const copies = root.map((item) => ({ ...item, actorId: "child" }));

    expect(mergeWorkspaceActivityEntries([root, copies])).toEqual({
      entries: root,
      truncated: false,
    });
  });

  it("caps a truncated result at 128 while reserving the last eight of each stream", () => {
    const root = stream("root", 12, 1);
    const quietChild = stream("quiet-child", 12, 2);
    const busyChild = stream("busy-child", 128, 3);

    expect(mergeWorkspaceActivityEntries([root, busyChild, quietChild])).toEqual({
      entries: [...root.slice(-8), ...quietChild.slice(-8), ...busyChild.slice(-112)],
      truncated: true,
    });
  });
});

describe("visitWorkspaceActivityChildren", () => {
  it("visits canonical local children once despite aliases, remote actors, and cycles", () => {
    const visited: ActivityActor[] = [];
    const child = actor("child");
    const grandchild = actor("grandchild");
    const descendants = new Map([
      ["child", [actor("root"), grandchild, child, actor("remote-only", "remote")]],
      ["grandchild", [child, grandchild]],
    ]);
    const result = visitWorkspaceActivityChildren({
      environmentId: "local",
      threadId: "root",
      actors: [actor("root"), actor("child", "remote"), child, { ...child, id: "native-alias" }],
      visit: (next) => {
        visited.push(next);
        return descendants.get(next.sourceThreadId);
      },
    });

    expect(visited).toEqual([child, grandchild]);
    expect(result).toEqual({ children: visited, truncated: false });
  });

  it("uses one breadth-first eight-child budget and reports only discovered overflow", () => {
    const firstEight = Array.from({ length: 4 }, (_, depth) => [
      actor(`a-${depth}`),
      actor(`b-${depth}`),
    ]).flat();
    const nextById = new Map(
      firstEight.slice(0, 6).map((child, index) => [child.id, firstEight[index + 2]!]),
    );
    for (const overflow of [false, true]) {
      const visited: ActivityActor[] = [];
      const result = visitWorkspaceActivityChildren({
        environmentId: "local",
        threadId: "root",
        actors: firstEight.slice(0, 2),
        visit: (child) => {
          visited.push(child);
          const next = nextById.get(child.id);
          if (next) return [next];
          return overflow ? [actor("ninth")] : [actor("root")];
        },
      });

      expect(visited).toEqual(firstEight);
      expect(result).toEqual({ children: firstEight, truncated: overflow });
    }
  });
});

describe("workspaceActivitySourceThreadIds", () => {
  it("returns unique same-environment canonical thread IDs in first-seen order", () => {
    const child = actor("child");
    expect(
      workspaceActivitySourceThreadIds("local", [
        actor("grandchild", "remote"),
        child,
        actor("root"),
        { ...child, id: "native-alias" },
        actor("remote-only", "remote"),
        actor("grandchild"),
        actor("root"),
      ]),
    ).toEqual(["child", "root", "grandchild"]);
  });
});
