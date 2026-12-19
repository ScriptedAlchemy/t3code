import { describe, expect, it, vi } from "vite-plus/test";

import {
  createActivityController,
  workspaceResourceKey,
  type ActivitySnapshot,
  type WorkspaceResource,
} from "./activity.ts";

function snapshot(): ActivitySnapshot {
  return {
    scope: { environmentId: "environment", projectId: "project", threadId: "thread" },
    status: "live",
    sequence: 3,
    actors: [
      { id: "actor", label: "Agent", environmentId: "environment", sourceThreadId: "thread" },
    ],
    entries: [
      {
        id: "entry",
        itemId: "item",
        actorId: "actor",
        runId: "run",
        kind: "command_execution",
        title: "Check the change",
        status: "running",
        updatedAt: "2026-12-01T12:00:00.000Z",
        targets: [
          { kind: "command", environmentId: "environment", threadId: "thread", itemId: "item" },
        ],
      },
    ],
    truncated: false,
  };
}

describe("activity controller", () => {
  it("keeps scope and subscription lifetime while retaining immutable observations", () => {
    const source = snapshot();
    const owner = createActivityController(source);
    const listener = vi.fn();
    const unsubscribe = owner.controller.subscribe(listener);
    const captured = owner.controller.getSnapshot();
    expect(captured).not.toBe(source);
    expect(Object.isFrozen(captured.scope)).toBe(true);
    expect(Object.isFrozen(captured.actors[0])).toBe(true);
    expect(Object.isFrozen(captured.entries[0]!.targets[0])).toBe(true);

    expect(owner.publish({ ...source, scope: { ...source.scope, threadId: "other" } })).toBe(false);
    expect(owner.publish({ ...source, scope: { ...source.scope, environmentId: "other" } })).toBe(
      false,
    );
    expect(owner.publish({ ...source, scope: { ...source.scope, projectId: "other" } })).toBe(
      false,
    );
    expect(listener).not.toHaveBeenCalled();
    expect(owner.publish({ ...source, sequence: 4, entries: [] })).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(captured.entries).toHaveLength(1);
    expect(owner.controller.getSnapshot().entries).toHaveLength(0);

    unsubscribe();
    owner.publish({ ...source, sequence: 5 });
    expect(listener).toHaveBeenCalledTimes(1);
    owner.controller.subscribe(listener);
    owner.dispose();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(owner.controller.getSnapshot()).toMatchObject({
      status: "deleted",
      entries: [],
      actors: [],
    });
    expect(captured.status).toBe("live");
    expect(owner.publish({ ...source, sequence: 6 })).toBe(false);
    owner.controller.subscribe(listener);
    owner.resume();
    owner.publish({ ...source, sequence: 7 });
    expect(listener).toHaveBeenCalledTimes(2);
    owner.controller.subscribe(listener);
    owner.publish({ ...source, status: "synchronizing", sequence: 8 });
    expect(listener).toHaveBeenCalledTimes(3);
    owner.dispose();
  });

  it("publishes child work changes at the same parent cursor but ignores cursor-only advances", () => {
    const initial = snapshot();
    const owner = createActivityController(initial);
    const captured = owner.controller.getSnapshot();
    const listener = vi.fn();
    owner.controller.subscribe(listener);
    expect(owner.publish({ ...initial, sequence: 100 })).toBe(true);
    expect(owner.controller.getSnapshot()).toBe(captured);
    expect(listener).not.toHaveBeenCalled();
    expect(
      owner.publish({
        ...initial,
        entries: initial.entries.map((entry) => ({ ...entry, status: "completed" })),
      }),
    ).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(owner.controller.getSnapshot().entries[0]!.status).toBe("completed");
  });
});

it("identifies resource versions and environments without depending on property order", () => {
  const resource: WorkspaceResource = {
    environmentId: "environment",
    threadId: "thread",
    kind: "file",
    path: "src/index.ts",
    line: 10,
    sourceItemId: "first-read",
  };
  expect(
    workspaceResourceKey({
      sourceItemId: "first-read",
      line: 10,
      path: "src/index.ts",
      kind: "file",
      threadId: "thread",
      environmentId: "environment",
    }),
  ).toBe(workspaceResourceKey(resource));
  expect(workspaceResourceKey({ ...resource, sourceItemId: "second-read" })).not.toBe(
    workspaceResourceKey(resource),
  );
  expect(workspaceResourceKey({ ...resource, environmentId: "remote" })).not.toBe(
    workspaceResourceKey(resource),
  );
  const request: WorkspaceResource = {
    kind: "runtime-request",
    environmentId: "environment",
    threadId: "owner",
    requestId: "request",
  };
  for (const other of [
    { ...request, environmentId: "remote" },
    { ...request, threadId: "other-owner" },
    { ...request, requestId: "other-request" },
  ])
    expect(workspaceResourceKey(other)).not.toBe(workspaceResourceKey(request));
});
