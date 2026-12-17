import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  deriveThreadListShelves,
  partitionThreadList,
} from "@t3tools/client-runtime/state/thread-list";
import { ThreadId } from "@t3tools/contracts";
import type { SidebarCollectionPolicy } from "@t3tools/plugin-api/ui";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import { orderSidebarThreadSections, selectSidebarThreadCollection } from "./sidebarCollection";

describe("sidebar collection host integration", () => {
  it("filters before the host partitions and pages, preserving the routed row and ancestor", () => {
    const threads = Array.from({ length: 30 }, (_, index) => {
      const thread = makeThreadFixture({
        id: ThreadId.make(`thread-${index}`),
        title: `Thread ${index}`,
        settledOverride: index === 0 ? "active" : "settled",
        settledAt: index === 0 ? null : "2026-01-01T00:00:00.000Z",
      });
      return {
        ...thread,
        source: {
          ...thread.source,
          policySummary: {
            configVersion: 1,
            revision: 1,
            kind: {
              pluginId: "example/collection",
              localId: index % 2 === 0 ? "worker" : "chat",
              contractVersion: "1",
            },
          },
        },
      };
    });
    const keyOf = (thread: EnvironmentThreadShell) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const routed = keyOf(threads[28]!);
    const ancestor = keyOf(threads[0]!);
    const policy: SidebarCollectionPolicy = {
      id: "example/collection/threads",
      fields: ["visibility", "order"],
      select: (input) => {
        expect(input.hasUnloadedSettledThreads).toBe(true);
        expect(input.threads[0]?.policy.localId).toBe("worker");
        return {
          hiddenKeys: input.threads
            .filter((thread) => thread.policy.localId === "worker")
            .map((thread) => thread.key),
          orderedKeys: input.threads.toReversed().map((thread) => thread.key),
        };
      },
    };
    const collection = selectSidebarThreadCollection({
      threads,
      policies: [policy],
      protectedKeys: [routed, ancestor],
      hasUnloadedSettledThreads: true,
    });
    const partition = orderSidebarThreadSections(
      partitionThreadList({ threads: collection.threads, now: "2026-01-02T00:00:00.000Z" }),
      collection.orderedKeys,
    );
    const shelf = deriveThreadListShelves({
      workingThreads: partition.workingThreads,
      snoozedThreads: partition.snoozedThreads,
      settledThreads: partition.settledThreads,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
      settledShelfExpanded: true,
      workingRouteThreadKey: ancestor,
      parkedRouteThreadKey: routed,
      settledLimit: 10,
    });
    expect(partition.activeThreads.map(keyOf)).toEqual([ancestor]);
    expect(shelf.renderedSettledThreads.map(keyOf)).toEqual(
      threads
        .filter((thread, index) => index % 2 === 1 || keyOf(thread) === routed)
        .toReversed()
        .slice(0, 10)
        .map(keyOf),
    );
    expect(shelf.settledCount).toBe(16);
    expect(collection.filtersVisibility).toBe(true);
    const ordinary = selectSidebarThreadCollection({
      threads,
      policies: [],
      protectedKeys: [],
      hasUnloadedSettledThreads: false,
    });
    expect(ordinary.threads).toBe(threads);
    expect(orderSidebarThreadSections(partition, ordinary.orderedKeys)).toBe(partition);
  });
});
