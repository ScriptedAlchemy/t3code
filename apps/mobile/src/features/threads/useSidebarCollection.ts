import {
  createSidebarCollectionPages,
  mergeSidebarCollections,
  type SidebarCollectionArrangement,
  sidebarCollectionThreads,
} from "@t3tools/client-runtime/pluginRuntime/sidebarCollection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadListCollection } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

/**
 * Every thread list in the app shares one sidebar collection page per environment, as the home
 * list and the sidebar do in an expanded layout. Each list keeps its own channel on it.
 */
export const sidebarCollectionPages = createSidebarCollectionPages();

type Arrangements = ReadonlyMap<EnvironmentId, SidebarCollectionArrangement | null>;

/**
 * Runs each environment's sidebar collection policies over this list's loaded threads, as the web
 * sidebar runs them, and returns what they ask of the list. Render `SidebarCollectionPages` with
 * `pages`: the environments whose shared page this list hosts. Until a page answers this list, or
 * once it fails, that environment's rows keep the host's order and all show.
 */
export function useSidebarCollection(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** The routed thread and the row it is listed under; no policy hides them. */
  readonly protectedKeys: ReadonlyArray<string>;
  /** Each environment's unloaded settled threads; an environment with none is absent. */
  readonly unloadedSettledCounts: ReadonlyMap<EnvironmentId, number>;
}): {
  readonly collection: ThreadListCollection | null;
  readonly pages: ReadonlyArray<EnvironmentId>;
} {
  const listId = useId();
  const [arrangements, setArrangements] = useState<Arrangements>(() => new Map());
  const channelsJson = JSON.stringify(
    input.environmentIds.map((environmentId) => [
      environmentId,
      JSON.stringify(
        sidebarCollectionThreads({
          environmentId,
          threads: input.threads,
          protectedKeys: input.protectedKeys,
          hasUnloadedSettledThreads: input.unloadedSettledCounts.has(environmentId),
        }),
      ),
    ]),
  );
  const published = useRef<ReadonlySet<EnvironmentId>>(new Set());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this list's threads to each environment's shared page
  useEffect(() => {
    const channels: ReadonlyArray<readonly [EnvironmentId, string]> = JSON.parse(channelsJson);
    const next = new Set(channels.map(([environmentId]) => environmentId));
    for (const [environmentId, threadsJson] of channels)
      sidebarCollectionPages.set(environmentId, listId, {
        threadsJson,
        onArrangement: (arrangement) =>
          setArrangements((previous) =>
            previous.get(environmentId) === arrangement
              ? previous
              : new Map(previous).set(environmentId, arrangement),
          ),
      });
    const left = [...published.current].filter((environmentId) => !next.has(environmentId));
    for (const environmentId of left) sidebarCollectionPages.remove(environmentId, listId);
    // An environment this list left keeps no answer, so rejoining starts from the host's order.
    if (left.length > 0)
      setArrangements((previous) => {
        const kept = new Map(previous);
        for (const environmentId of left) kept.delete(environmentId);
        return kept;
      });
    published.current = next;
  }, [channelsJson, listId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a list that leaves stops sharing every page
  useEffect(
    () => () => {
      for (const environmentId of published.current)
        sidebarCollectionPages.remove(environmentId, listId);
      published.current = new Set();
    },
    [listId],
  );
  const owned = useSyncExternalStore(sidebarCollectionPages.subscribe, () =>
    sidebarCollectionPages.ownedBy(listId).join("\n"),
  );
  return {
    // An environment that left the list no longer arranges it.
    collection: mergeSidebarCollections(
      input.environmentIds.map((environmentId) => ({
        arrangement: arrangements.get(environmentId) ?? null,
        hasUnloadedSettledThreads: input.unloadedSettledCounts.has(environmentId),
      })),
    ),
    pages: owned === "" ? [] : (owned.split("\n") as EnvironmentId[]),
  };
}
