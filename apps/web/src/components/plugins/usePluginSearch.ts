import { useEffect, useState, useSyncExternalStore } from "react";
import type { PluginPageScope, PluginSearchResult } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginSearch } from "@t3tools/plugin-api/ui-registry";
import { getUiComposition } from "../../federation/uiComposition";
import { queryPluginSource } from "./queryPluginSource";

interface SearchBatch {
  readonly query: string;
  readonly scope: PluginPageScope;
  readonly sources: readonly RegisteredPluginSearch[];
  readonly results: ReadonlyMap<string, readonly PluginSearchResult[]>;
}

export function usePluginSearch(input: string, scope?: PluginPageScope) {
  const registry = getUiComposition();
  const { searchSources } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const query = input.trim().slice(0, 256);
  const { environmentId, projectId, threadId } = scope ?? {};
  const [batch, setBatch] = useState<SearchBatch>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Owns remote searches for this palette query and aborts them when its scope, sources or mounted lifetime changes.
  useEffect(() => {
    if (!query || !searchSources.length) return;
    const capturedScope = Object.freeze({
      ...(environmentId && { environmentId }),
      ...(projectId && { projectId }),
      ...(threadId && { threadId }),
    });
    const controller = new AbortController();
    const hits = new Map<string, readonly PluginSearchResult[]>();
    for (const source of searchSources) {
      void queryPluginSource(source.search, query, capturedScope, controller.signal, (page) => {
        if (
          controller.signal.aborted ||
          !registry
            .getSnapshot()
            .searchSources.some(
              (active) => active.id === source.id && active.instanceId === source.instanceId,
            )
        )
          return;
        hits.set(source.id, [...(hits.get(source.id) ?? []), ...page]);
        setBatch({ query, scope: capturedScope, sources: searchSources, results: new Map(hits) });
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) console.warn("Extension search failed", source.id, error);
      });
    }
    return () => controller.abort();
  }, [registry, query, searchSources, environmentId, projectId, threadId]);
  if (
    !batch ||
    batch.query !== query ||
    batch.sources !== searchSources ||
    batch.scope.environmentId !== environmentId ||
    batch.scope.projectId !== projectId ||
    batch.scope.threadId !== threadId
  )
    return [];
  return searchSources.flatMap((source) =>
    (batch.results.get(source.id) ?? []).map((item) => ({
      ...item,
      sourceId: source.id,
      instanceId: source.instanceId,
    })),
  );
}
