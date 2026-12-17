import { useEffect, useState, useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";
import { useAtomValue } from "@effect/atom-react";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import type { PluginPageScope, PluginSearchResult } from "@t3tools/plugin-api/ui";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useComposerDraftStore } from "../../composerDraftStore";
import { connectionAtomRuntime } from "../../connection/runtime";
import { createHostFeatureClient } from "../../federation/featureClient";
import { createFeatureClientLifetime } from "../../federation/featureClientLifetime";
import { getUiComposition, getWebServiceContainer } from "../../federation/uiComposition";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { environmentSession, useEnvironmentScope } from "../../state/session";
import { queryPluginSource } from "./queryPluginSource";

type ConnectionAtom = ReturnType<typeof environmentConnectionAtom>;
const NO_SESSION_ATOM: ConnectionAtom = Atom.make(AsyncResult.success(null));

const NO_CONFIG_ATOM = Atom.make(null);

const connectedSession = (value: Atom.Type<ConnectionAtom>) => {
  const connection = AsyncResult.getOrElse(value, () => null);
  return connection?.[0].phase === "connected" ? Option.getOrNull(connection[1]) : null;
};

export function usePluginSearch(input: string, scope?: PluginPageScope) {
  const registry = getUiComposition();
  const { searchSources } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const query = input.trim().slice(0, 256);
  const { environmentId, projectId, threadId } = scope ?? {};
  const session = useAtomValue(
    environmentId
      ? environmentConnectionAtom(connectionAtomRuntime, environmentId)
      : NO_SESSION_ATOM,
    connectedSession,
  );
  const canRead = useEnvironmentScope(environmentId ?? null, AuthOrchestrationReadScope);
  const config = useAtomValue(
    environmentId ? environmentSession.initialConfigValueAtom(environmentId) : NO_CONFIG_ATOM,
  );
  const project = useProject(environmentId && projectId ? { environmentId, projectId } : null);
  const thread = useQuietThreadShell(
    environmentId && threadId ? { environmentId, threadId } : null,
  );
  const draftProject = useComposerDraftStore((state) =>
    environmentId && threadId && !thread
      ? state.getDraftThread({ environmentId, threadId })?.projectId
      : undefined,
  );
  const ownsProject = Boolean(
    project && (!threadId || (thread?.projectId ?? draftProject) === projectId),
  );
  const ownsThread = Boolean(thread && thread.projectId === projectId);
  const current = {
    query,
    searchSources,
    registry,
    session,
    canRead,
    config,
    ownsProject,
    ownsThread,
    environmentId,
    projectId,
    threadId,
  };
  const [owner, setOwner] = useState(current);
  if (!shallow(owner, current)) setOwner(current);
  const [batch, setBatch] = useState<{
    owner: typeof owner;
    results: ReadonlyMap<string, readonly PluginSearchResult[]>;
  }>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancels remote searches when the query or its authenticated owner changes.
  useEffect(() => {
    const {
      query,
      searchSources,
      registry,
      session,
      canRead,
      config,
      ownsProject,
      ownsThread,
      environmentId,
      projectId,
      threadId,
    } = owner;
    if (!query || !searchSources.length) return;
    const capturedScope = Object.freeze({
      ...(environmentId && { environmentId }),
      ...(projectId && { projectId }),
      ...(threadId && { threadId }),
    });
    const controller = new AbortController();
    const lifetime = createFeatureClientLifetime();
    const projectScope =
      environmentId && projectId && ownsProject
        ? { type: "project" as const, environmentId, projectId }
        : null;
    const threadScope =
      projectScope && ownsThread && threadId
        ? { environmentId: projectScope.environmentId, projectId: projectScope.projectId, threadId }
        : null;
    const client =
      projectScope && session
        ? createHostFeatureClient(
            { ...projectScope, threadId: threadId ?? null },
            session,
            config,
            canRead,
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
          setBatch({ owner, results: new Map(hits) });
        },
        async (operation, value, signal) => {
          const readScope = operation.scope === "project" ? projectScope : threadScope;
          if (!client || !readScope || !isCurrent())
            return { ok: false, code: "unavailable", retryable: false };
          const result = await client.invoke(source.identity, operation, value, {
            scope: readScope,
            signal,
          });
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
  }, [owner]);
  if (batch?.owner !== owner) return [];
  return searchSources.flatMap((source) =>
    (batch.results.get(source.id) ?? []).map((item) => ({
      ...item,
      sourceId: source.id,
      pluginId: source.identity.pluginId,
      instanceId: source.instanceId,
    })),
  );
}
