import {
  mergeSidebarCollections,
  type SidebarCollectionArrangement,
} from "@t3tools/client-runtime/pluginRuntime/sidebarCollection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadListCollection } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";

type Arrangements = ReadonlyMap<EnvironmentId, SidebarCollectionArrangement | null>;

export interface SidebarCollectionPageInput {
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly protectedKeys: ReadonlyArray<string>;
  readonly hasUnloadedSettledThreads: boolean;
  readonly onArrangement: (arrangement: SidebarCollectionArrangement | null) => void;
}

/**
 * Runs each environment's sidebar collection policies over its loaded threads, as the web sidebar
 * runs them, and returns what they ask of the list. Render `pages` with `SidebarCollectionPages`.
 * Until a page answers, or once it fails, its environment's rows keep the host's order and show.
 */
export function useSidebarCollection(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** The routed thread and the row it is listed under; no policy hides them. */
  readonly protectedKeys: ReadonlyArray<string>;
  readonly hasUnloadedSettledThreads: boolean;
}): {
  readonly collection: ThreadListCollection | null;
  readonly pages: ReadonlyArray<SidebarCollectionPageInput>;
} {
  const [arrangements, setArrangements] = useState<Arrangements>(() => new Map());
  // An environment that left the list no longer arranges it.
  const collection = mergeSidebarCollections(
    input.environmentIds.map((environmentId) => arrangements.get(environmentId) ?? null),
  );
  return {
    collection,
    pages: input.environmentIds.map((environmentId) => ({
      environmentId,
      threads: input.threads,
      protectedKeys: input.protectedKeys,
      hasUnloadedSettledThreads: input.hasUnloadedSettledThreads,
      onArrangement: (arrangement) =>
        setArrangements((previous) =>
          previous.get(environmentId) === arrangement
            ? previous
            : new Map(previous).set(environmentId, arrangement),
        ),
    })),
  };
}
