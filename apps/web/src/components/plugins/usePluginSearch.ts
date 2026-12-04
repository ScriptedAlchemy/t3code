import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { PluginPageScope, PluginSearchResult } from "@t3tools/plugin-api/ui";
import { getUiComposition } from "../../federation/uiComposition";
import { queryPluginSource } from "./queryPluginSource";

export function usePluginSearch(query: string, scope?: PluginPageScope) {
  const registry = getUiComposition();
  const { searchSources } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const { environmentId, projectId, threadId } = scope ?? {};
  const session = useMemo(
    () => ({
      query: query.trim().slice(0, 256),
      sources: searchSources,
      scope: Object.freeze({
        ...(environmentId && { environmentId }),
        ...(projectId && { projectId }),
        ...(threadId && { threadId }),
      }),
    }),
    [query, searchSources, environmentId, projectId, threadId],
  );
  const [batch, setBatch] = useState<{
    session: typeof session;
    sources: ReadonlyMap<string, readonly PluginSearchResult[]>;
  }>();
  useEffect(() => {
    if (!session.query || !session.sources.length) return;
    const controller = new AbortController();
    for (const source of session.sources) {
      void queryPluginSource(
        source.search,
        session.query,
        session.scope,
        controller.signal,
        (page) => {
          if (
            controller.signal.aborted ||
            !registry
              .getSnapshot()
              .searchSources.some(
                (active) => active.id === source.id && active.instanceId === source.instanceId,
              )
          )
            return;
          setBatch((previous) => {
            const sources = new Map(previous?.session === session ? previous.sources : []);
            sources.set(source.id, [...(sources.get(source.id) ?? []), ...page]);
            return { session, sources };
          });
        },
      ).catch((error: unknown) => {
        if (!controller.signal.aborted) console.warn("Extension search failed", source.id, error);
      });
    }
    return () => controller.abort();
  }, [registry, session]);
  return session.sources.flatMap((source) =>
    batch?.session === session
      ? (batch.sources.get(source.id) ?? []).map((item) => ({
          ...item,
          sourceId: source.id,
          instanceId: source.instanceId,
        }))
      : [],
  );
}
