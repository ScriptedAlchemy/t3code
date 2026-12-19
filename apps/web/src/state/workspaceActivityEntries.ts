import type { ActivityActor, ActivityEntry } from "@t3tools/plugin-api/ui";

const MAX_ENTRIES = 128;
const RESERVED_PER_SOURCE = 8;
const MAX_CHILD_STREAMS = 8;

/** Traverse only canonical same-environment relations, with one shared budget for every depth. */
export function visitWorkspaceActivityChildren(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly actors: Iterable<ActivityActor>;
  readonly visit: (actor: ActivityActor) => Iterable<ActivityActor> | undefined;
}) {
  const seen = new Set([input.threadId]);
  const children: ActivityActor[] = [];
  let truncated = false;
  const enqueue = (actors: Iterable<ActivityActor>) => {
    for (const actor of actors) {
      if (actor.environmentId !== input.environmentId || seen.has(actor.sourceThreadId)) continue;
      seen.add(actor.sourceThreadId);
      if (children.length === MAX_CHILD_STREAMS) {
        truncated = true;
        continue;
      }
      children.push(actor);
    }
  };
  enqueue(input.actors);
  for (let index = 0; index < children.length; index++) {
    const descendants = input.visit(children[index]!);
    if (descendants !== undefined) enqueue(descendants);
  }
  return { children, truncated };
}

/**
 * Canonical relations authorize sources even when their activity rows leave the visible window.
 * Threads proven outside the scope (another project or deleted) are never authorized.
 */
export function workspaceActivitySourceThreadIds(
  environmentId: string,
  actors: Iterable<ActivityActor>,
  excludedThreadIds: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> {
  const threadIds = new Set<string>();
  for (const actor of actors) {
    if (actor.environmentId === environmentId && !excludedThreadIds.has(actor.sourceThreadId))
      threadIds.add(actor.sourceThreadId);
  }
  return [...threadIds];
}

/**
 * A source's projection order wins over timestamps, including when an older tool finishes late.
 * An entry reached through several sources keeps its first occurrence, so an ancestor's copy wins.
 */
export function mergeWorkspaceActivityEntries(
  sources: ReadonlyArray<ReadonlyArray<ActivityEntry>>,
) {
  const seen = new Set<string>();
  const streams = sources.map((source) =>
    source.filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    }),
  );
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
