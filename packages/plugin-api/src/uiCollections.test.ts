import { describe, expect, it } from "@rstest/core";

import {
  orderSidebarCollection,
  selectSidebarCollection,
  type SidebarCollectionInput,
} from "./uiCollections.ts";

const collection: SidebarCollectionInput = {
  threads: ["open", "private-worker", "recent", "older"].map((key) => ({
    key,
    environmentId: "environment",
    projectId: "project",
    threadId: key,
    title: key,
    parentThreadId: null,
    policy: { pluginId: "fixture", localId: key === "private-worker" ? "worker" : "chat" },
  })),
  protectedKeys: ["open"],
  hasUnloadedSettledThreads: true,
};

describe("sidebar collection policies", () => {
  it("filters and orders loaded rows before a page is taken while retaining the routed row", () => {
    let sawIncomplete = false;
    const selected = selectSidebarCollection(collection, [
      {
        id: "fixture/collection",
        fields: ["visibility", "order"],
        select: (input) => {
          sawIncomplete = input.hasUnloadedSettledThreads;
          expect(Object.isFrozen(input.threads[0])).toBe(true);
          expect(Object.isFrozen(input.threads[0]!.policy)).toBe(true);
          return { hiddenKeys: ["open", "private-worker"], orderedKeys: ["older", "open"] };
        },
      },
    ]);
    const visible = collection.threads.filter(({ key }) => !selected.hiddenKeys.has(key));
    expect(
      orderSidebarCollection(visible, selected.orderedKeys, ({ key }) => key).slice(0, 2),
    ).toEqual([collection.threads[3], collection.threads[0]]);
    expect(sawIncomplete).toBe(true);
    expect([...selected.hiddenKeys]).toEqual(["private-worker"]);
    expect(selected.failedPolicies).toEqual([]);
  });

  it("rejects invented rows, duplicate keys, undeclared fields, and asynchronous selection", () => {
    const selected = selectSidebarCollection(collection, [
      {
        id: "foreign",
        fields: ["visibility"],
        select: () => ({ hiddenKeys: ["another-environment"] }),
      },
      { id: "duplicate", fields: ["order"], select: () => ({ orderedKeys: ["recent", "recent"] }) },
      { id: "unowned", fields: ["visibility"], select: () => ({ orderedKeys: ["older"] }) },
      {
        id: "async",
        fields: ["visibility"],
        select: (() => Promise.resolve({ hiddenKeys: ["recent"] })) as never,
      },
    ]);
    expect([...selected.hiddenKeys]).toEqual([]);
    expect(selected.orderedKeys).toEqual([]);
    expect(selected.failedPolicies).toEqual(["foreign", "duplicate", "unowned", "async"]);
    expect(collection.threads.map(({ key }) => key)).toEqual([
      "open",
      "private-worker",
      "recent",
      "older",
    ]);
  });

  it("keeps a valid visibility policy when another fails and leaves the empty host path unchanged", () => {
    const selected = selectSidebarCollection(collection, [
      {
        id: "hide-worker",
        fields: ["visibility"],
        select: () => ({ hiddenKeys: ["private-worker"] }),
      },
      {
        id: "broken",
        fields: ["visibility"],
        select: () => {
          throw new Error("unavailable");
        },
      },
    ]);
    expect([...selected.hiddenKeys]).toEqual(["private-worker"]);
    expect(selected.failedPolicies).toEqual(["broken"]);
    expect(selectSidebarCollection(collection, []).hiddenKeys.size).toBe(0);
    expect(orderSidebarCollection(collection.threads, [], ({ key }) => key)).toBe(
      collection.threads,
    );
  });
});
