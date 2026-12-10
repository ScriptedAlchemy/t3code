import { useEffect, useState, useSyncExternalStore } from "react";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import type { PluginPageScope, PluginSearchResult } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginSearch } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { connectionAtomRuntime } from "../../connection/runtime";
import { createHostFeatureClient } from "../../federation/featureClient";
import { createFeatureClientLifetime } from "../../federation/featureClientLifetime";
import { getUiComposition, getWebServiceContainer } from "../../federation/uiComposition";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentSession, readEnvironmentScope } from "../../state/session";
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
    const lifetime = createFeatureClientLifetime();
    const scope =
      environmentId &&
      projectId &&
      threadId &&
      readThreadShell({ environmentId, threadId })?.projectId === projectId
        ? { environmentId, projectId, threadId }
        : null;
    const connection = scope
      ? AsyncResult.getOrElse(
          appAtomRegistry.get(
            environmentConnectionAtom(connectionAtomRuntime, scope.environmentId),
          ),
          () => null,
        )
      : null;
    const session = connection?.[0].phase === "connected" ? Option.getOrNull(connection[1]) : null;
    const client =
      scope && session
        ? createHostFeatureClient(
            scope,
            session,
            appAtomRegistry.get(environmentSession.initialConfigValueAtom(scope.environmentId)),
            readEnvironmentScope(scope.environmentId, AuthOrchestrationReadScope),
            false,
            lifetime,
            getWebServiceContainer(),
          )
        : null;
    const hits = new Map<string, readonly PluginSearchResult[]>();
    for (const source of searchSources) {
      const isCurrent = () =>
        registry === getUiComposition() &&
        registry
          .getSnapshot()
          .searchSources.some(
            (active) => active.id === source.id && active.instanceId === source.instanceId,
          );
      void queryPluginSource(
        source.search,
        query,
        capturedScope,
        controller.signal,
        (page) => {
          if (controller.signal.aborted || !isCurrent()) return;
          hits.set(source.id, [...(hits.get(source.id) ?? []), ...page]);
          setBatch({ query, scope: capturedScope, sources: searchSources, results: new Map(hits) });
        },
        async (operation, value, signal) => {
          if (!client || !scope || !isCurrent())
            return { ok: false, code: "unavailable", retryable: false };
          const result = await client.invoke(source.identity, operation, value, { scope, signal });
          return isCurrent() ? result : { ok: false, code: "cancelled", retryable: false };
        },
      ).catch((error: unknown) => {
        if (!controller.signal.aborted) console.warn("Extension search failed", source.id, error);
      });
    }
    return () => {
      controller.abort();
      lifetime.dispose();
    };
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
      pluginId: source.identity.pluginId,
      instanceId: source.instanceId,
    })),
  );
}
