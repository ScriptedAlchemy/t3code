import type { ActivityActor, ActivityEntry } from "@t3tools/plugin-api/ui";

const MAX_ENTRIES = 128;
const RESERVED_PER_SOURCE = 8;

/** Canonical relations authorize sources even when their activity rows leave the visible window. */
export function workspaceActivitySourceThreadIds(
  environmentId: string,
  actors: Iterable<ActivityActor>,
): ReadonlyArray<string> {
  const threadIds = new Set<string>();
  for (const actor of actors) {
    if (actor.environmentId === environmentId) threadIds.add(actor.sourceThreadId);
  }
  return [...threadIds];
}

/** A source's projection order wins over timestamps, including when an older tool finishes late. */
export function mergeWorkspaceActivityEntries(
  streams: ReadonlyArray<ReadonlyArray<ActivityEntry>>,
) {
  const positions = streams.map(() => 0);
  const ordered: ActivityEntry[] = [];
  while (true) {
    let next = -1;
    for (let index = 0; index < streams.length; index++) {
      const head = streams[index]![positions[index]!];
      if (!head) continue;
      const candidate = next === -1 ? undefined : streams[next]![positions[next]!];
      if (!candidate || head.updatedAt < candidate.updatedAt) next = index;
    }
    if (next === -1) break;
    ordered.push(streams[next]![positions[next]!]!);
    positions[next]! += 1;
  }
  // A busy child must not evict all work from its parent or another observed agent.
  const retained = new Set(
    streams.flatMap((stream) => stream.slice(-RESERVED_PER_SOURCE).map((entry) => entry.id)),
  );
  for (let index = ordered.length - 1; index >= 0 && retained.size < MAX_ENTRIES; index--) {
    retained.add(ordered[index]!.id);
  }
  return {
    entries: ordered.filter((entry) => retained.has(entry.id)),
    truncated: ordered.length > MAX_ENTRIES,
  };
}
