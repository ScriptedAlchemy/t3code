import type {
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";

import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";

type ThreadEventItem = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

/**
 * The latest update to each turn item whose row is not loaded. The timeline skips these, but a
 * history page read before one can arrive after it.
 */
export type UnloadedItemUpdates = ReadonlyMap<string, ThreadEventItem>;

export const NO_UNLOADED_ITEM_UPDATES: UnloadedItemUpdates = new Map();

/** `applied` is false when the timeline skipped the update. */
export function recordItemUpdate(
  updates: UnloadedItemUpdates,
  update: ThreadEventItem,
  applied: boolean,
): UnloadedItemUpdates {
  if (update.event.type !== "turn-item.updated") return updates;
  const { id } = update.event.payload;
  if (applied && !updates.has(id)) return updates;
  const next = new Map(updates);
  if (applied) next.delete(id);
  else next.set(id, update);
  return next;
}

/** Call after merging `page`: its rows take any update that is newer than the page. */
export function applyUpdatesNewerThanPage(
  projection: OrchestrationV2ThreadProjection,
  updates: UnloadedItemUpdates,
  page: Pick<OrchestrationV2ThreadHistoryPage, "items" | "snapshotSequence">,
): readonly [OrchestrationV2ThreadProjection, UnloadedItemUpdates] {
  if (updates.size === 0) return [projection, updates];
  const loaded = new Set(projection.turnItems.map((item) => item.id));
  const remaining = new Map(updates);
  let next = projection;
  for (const { sourceItemId } of page.items) {
    const update = remaining.get(sourceItemId);
    if (update === undefined || !loaded.has(sourceItemId)) continue;
    remaining.delete(sourceItemId);
    if (update.sequence > page.snapshotSequence)
      next = applyOrchestrationV2ProjectionEvent(next, update.event) ?? next;
  }
  // The thread itself did not change now.
  return [
    next === projection ? projection : { ...next, updatedAt: projection.updatedAt },
    remaining,
  ];
}
