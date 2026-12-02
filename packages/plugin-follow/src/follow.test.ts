import type { ActivityEntry, ActivitySnapshot } from "@t3tools/plugin-api/ui";
import { describe, expect, it } from "vite-plus/test";

import {
  captureFollowEntry,
  currentFollowEntry,
  followedActor,
  initialFollowSelection,
  resumeFollowing,
  selectFollowActor,
} from "./follow.ts";

const scope = { environmentId: "environment", projectId: "project", threadId: "thread" };
const entry = (id: string, actorId = "parent"): ActivityEntry => ({
  id,
  itemId: id,
  actorId,
  runId: "run",
  kind: "command_execution",
  title: id,
  status: "completed",
  updatedAt: "2026-12-02T00:00:00.000Z",
  targets: [],
});
const snapshot = (entries: readonly ActivityEntry[]): ActivitySnapshot => ({
  scope,
  status: "live",
  sequence: entries.length,
  actors: [
    { id: "parent", label: "Parent", environmentId: "environment", sourceThreadId: "thread" },
    {
      id: "child",
      label: "Child",
      environmentId: "environment",
      sourceThreadId: "thread",
      parentId: "parent",
    },
  ],
  entries,
  truncated: false,
});

describe("follow selection", () => {
  it("defaults to the active thread's actor when that thread retains parent lineage", () => {
    const ownWork = entry("child-thread-work", "scoped-child");
    const state: ActivitySnapshot = {
      ...snapshot([ownWork]),
      scope: { ...scope, threadId: "child-thread" },
      actors: [
        {
          id: "scoped-child",
          label: "Scoped child",
          environmentId: scope.environmentId,
          sourceThreadId: "child-thread",
          parentId: "ancestor-outside-this-scope",
        },
        {
          id: "other-root",
          label: "Other root",
          environmentId: scope.environmentId,
          sourceThreadId: "other-thread",
        },
      ],
    };
    expect(followedActor(state, initialFollowSelection)).toBe("scoped-child");
    expect(currentFollowEntry(state, initialFollowSelection)).toBe(ownWork);
  });

  it("keeps the selected actor stable while background children produce newer work", () => {
    const first = entry("first");
    const child = entry("child-work", "child");
    const state = snapshot([first, child]);
    expect(followedActor(state, initialFollowSelection)).toBe("parent");
    expect(currentFollowEntry(state, initialFollowSelection)).toBe(first);
    const selected = selectFollowActor("child");
    expect(currentFollowEntry(state, selected)).toBe(child);
    const updated = snapshot([first, child, entry("new-parent-work")]);
    expect(currentFollowEntry(updated, selected)).toBe(child);
    expect(currentFollowEntry(updated, selectFollowActor("missing"))).toBeNull();
  });

  it("keeps concrete child work visible when its parent's subagent card updates later", () => {
    const card: ActivityEntry = { ...entry("child-card", "child"), kind: "subagent" };
    const selected = selectFollowActor("child");
    expect(currentFollowEntry(snapshot([card]), selected)).toBe(card);
    const childWork = entry("child-file", "child");
    const updatedCard = { ...card, title: "Child completed" };
    const state = snapshot([childWork, updatedCard]);
    expect(currentFollowEntry(state, selected)).toBe(childWork);
    const inspectingCard = captureFollowEntry(selected, updatedCard, "paused");
    expect(currentFollowEntry(state, inspectingCard)).toBe(updatedCard);
  });

  it("keeps the latest concrete view while a newer tool has only opaque in-flight activity", () => {
    const browser: ActivityEntry = {
      ...entry("open-browser"),
      kind: "dynamic_tool",
      targets: [{ kind: "preview", ...scope, tabId: "tab" }],
    };
    const pending: ActivityEntry = {
      ...entry("navigate-browser"),
      kind: "dynamic_tool",
      status: "running",
      targets: [{ kind: "activity", ...scope, itemId: "navigate-browser" }],
    };
    const state = snapshot([browser, pending]);
    expect(currentFollowEntry(state, initialFollowSelection)).toBe(browser);
    const inspected = captureFollowEntry(initialFollowSelection, pending, "paused");
    expect(currentFollowEntry(state, inspected)).toBe(pending);
    expect(currentFollowEntry(state, resumeFollowing(inspected))).toBe(browser);

    const resolved: ActivityEntry = {
      ...pending,
      status: "completed",
      targets: [{ ...browser.targets[0]! }],
    };
    expect(currentFollowEntry(snapshot([browser, resolved]), initialFollowSelection)).toBe(
      resolved,
    );
  });

  it("falls back to the selected actor's opaque work without borrowing another actor's resource", () => {
    const otherBrowser: ActivityEntry = {
      ...entry("parent-browser"),
      kind: "dynamic_tool",
      targets: [{ kind: "preview", ...scope, tabId: "parent-tab" }],
    };
    const pending: ActivityEntry = {
      ...entry("child-tool", "child"),
      kind: "dynamic_tool",
      status: "running",
      targets: [{ kind: "activity", ...scope, itemId: "child-tool" }],
    };
    const selected = selectFollowActor("child");
    expect(currentFollowEntry(snapshot([pending, otherBrowser]), selected)).toBe(pending);
    expect(currentFollowEntry(snapshot([otherBrowser]), selected)).toBeNull();
  });

  it("retains the inspected entry through new activity, eviction and same-item revisions until resume", () => {
    const original = entry("first");
    const paused = captureFollowEntry(initialFollowSelection, original, "paused", 2);
    const revised = { ...original, title: "Updated output", status: "running" as const };
    const newer = entry("second");
    expect(currentFollowEntry(snapshot([revised, newer]), paused)).toBe(original);
    expect(paused.targetIndex).toBe(2);
    expect(currentFollowEntry({ ...snapshot([newer]), truncated: true }, paused)).toBe(original);
    expect(currentFollowEntry(snapshot([revised, newer]), resumeFollowing(paused))).toBe(newer);
    expect(resumeFollowing(paused).targetIndex).toBe(0);
    expect(captureFollowEntry(initialFollowSelection, null, "paused")).toBe(initialFollowSelection);
  });

  it("keeps a pin while newer activity arrives and leaves deleted scopes unavailable", () => {
    const original = entry("first");
    const pinned = captureFollowEntry(initialFollowSelection, original, "pinned");
    expect(currentFollowEntry(snapshot([entry("second")]), pinned)).toBe(original);
    expect(currentFollowEntry({ ...snapshot([original]), status: "deleted" }, pinned)).toBeNull();
    const selected = selectFollowActor("child");
    expect(selected.mode).toBe("following");
    expect(selected.captured).toBeNull();
  });
});
