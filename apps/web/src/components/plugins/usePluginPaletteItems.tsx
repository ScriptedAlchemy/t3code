import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import {
  AuthFilesystemReadScope,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  AuthOrchestrationReadScope,
  type ServerConfig,
} from "@t3tools/contracts";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import type { PluginSearchResult } from "@t3tools/plugin-api/ui";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { RegisteredPluginPage, RegisteredSearchSource } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { PlugIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";

import { createHostFeatureClient } from "~/federation/featureClient";
import { createFeatureClientLifetime } from "~/federation/featureClientLifetime";
import { getUiComposition, useUiComposition } from "~/federation/uiComposition";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readThreadShell, useProject, useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import {
  livePluginWorktree,
  pluginPageLink,
  type validatePluginPageSearch,
} from "./pluginPageNavigation";
import { queryPluginSource } from "./queryPluginSource";
import {
  readRuntimeRequestSession,
  workspaceRuntimeRequestGeneration,
} from "./workspaceRuntimeRequests";

const noSession = Atom.make(AsyncResult.success(Option.none<RpcSession>()));
const noConfig = Atom.make(null);
const noThread = Atom.make(null);

type Scope = Omit<ReturnType<typeof validatePluginPageSearch>, "resultKey">;

function generation(
  config: ServerConfig | null,
  environmentId: string,
  release: Pick<RegisteredPluginPage, "pluginId" | "releaseId">,
) {
  return workspaceRuntimeRequestGeneration(config, { environmentId }, release);
}

interface PaletteOwner {
  readonly registry: ReturnType<typeof getUiComposition>;
  readonly href: string;
  readonly query: string;
  readonly searchSources: readonly RegisteredSearchSource[];
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | undefined;
  readonly projectCreatedAt: string;
  readonly projectRoot: string;
  readonly worktree: string | null | undefined;
  readonly threadCreatedAt: string | undefined;
  readonly config: ServerConfig | null;
  readonly session: RpcSession;
  readonly canReadFiles: boolean;
}

function ownerIsCurrent(owner: PaletteOwner, href: string) {
  const { environmentId, projectId, threadId } = owner;
  if (
    href !== owner.href ||
    getUiComposition() !== owner.registry ||
    readRuntimeRequestSession(environmentId) !== owner.session ||
    !readEnvironmentScope(environmentId, AuthOrchestrationReadScope) ||
    (owner.canReadFiles && !readEnvironmentScope(environmentId, AuthFilesystemReadScope))
  )
    return false;
  const live = readProject({ environmentId, projectId });
  if (
    !live ||
    live.isScratch ||
    live.archivedAt != null ||
    live.createdAt !== owner.projectCreatedAt ||
    live.workspaceRoot !== owner.projectRoot
  )
    return false;
  if (!threadId) return true;
  const ref = { environmentId, threadId };
  const current = readThreadShell(ref);
  return (
    current?.createdAt === owner.threadCreatedAt &&
    livePluginWorktree(
      appAtomRegistry.get(environmentThreadDetails.stateAtom(ref)),
      { ...ref, projectId },
      current,
    ) === owner.worktree
  );
}

function releaseIsCurrent(
  owner: PaletteOwner,
  release: Pick<RegisteredPluginPage, "pluginId" | "releaseId">,
) {
  const { environmentId } = owner;
  const expected = generation(owner.config, environmentId, release);
  return (
    expected !== null &&
    expected ===
      generation(
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
        environmentId,
        release,
      )
  );
}

export function usePluginPaletteItems(input: string, scope: Scope | undefined) {
  const registry = useUiComposition();
  const { pages, searchSources } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const query = input.trim().slice(0, 256);
  const { environmentId, projectId, threadId } = pages.length ? (scope ?? {}) : {};
  const projectRef = environmentId && projectId ? { environmentId, projectId } : null;
  const threadRef = environmentId && projectId && threadId ? { environmentId, threadId } : null;
  const project = useProject(projectRef);
  const thread = useQuietThreadShell(threadRef);
  const config = useAtomValue(
    environmentId ? serverEnvironment.configValueAtom(environmentId) : noConfig,
  );
  const session = useAtomValue(
    environmentId ? environmentSession.transportSessionAtom(environmentId) : noSession,
    (value) => Option.getOrNull(AsyncResult.getOrElse(value, () => Option.none())),
  );
  const canRead = useEnvironmentScope(environmentId ?? null, AuthOrchestrationReadScope);
  const canReadFiles = useEnvironmentScope(environmentId ?? null, AuthFilesystemReadScope);
  const worktree = useAtomValue(
    threadRef && session && canRead ? environmentThreadDetails.stateAtom(threadRef) : noThread,
    (state) => livePluginWorktree(state, scope ?? {}, thread),
  );
  const next: PaletteOwner | null =
    environmentId &&
    projectId &&
    session &&
    canRead &&
    project &&
    !project.isScratch &&
    project.archivedAt == null &&
    (!threadRef || (thread !== null && worktree !== undefined))
      ? {
          registry,
          href,
          query,
          searchSources,
          environmentId,
          projectId,
          threadId,
          projectCreatedAt: project.createdAt,
          projectRoot: project.workspaceRoot,
          worktree,
          threadCreatedAt: thread?.createdAt,
          config,
          session,
          canReadFiles,
        }
      : null;
  const [owner, setOwner] = useState(next);
  if (!shallow(owner, next)) setOwner(next);

  const committed = useRef<PaletteOwner | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Revoke retained result handlers at commit, before passive search cleanup.
  useLayoutEffect(() => {
    committed.current = owner;
    return () => {
      committed.current = null;
    };
  }, [owner]);

  const [batch, setBatch] = useState<{
    owner: PaletteOwner;
    hits: ReadonlyMap<string, readonly PluginSearchResult[]>;
  }>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancels search and in-flight operations when the authenticated owner changes.
  useEffect(() => {
    if (!owner || owner.searchSources.length === 0) return;
    const { environmentId, projectId, threadId, config, session, canReadFiles } = owner;
    if (!owner.query || !ownerIsCurrent(owner, router.latestLocation.href)) return;
    const projectScope = Object.freeze({ type: "project" as const, environmentId, projectId });
    const threadScope = threadId ? Object.freeze({ environmentId, projectId, threadId }) : null;
    const capturedScope = threadScope ?? Object.freeze({ environmentId, projectId });
    const controller = new AbortController();
    const lifetime = createFeatureClientLifetime(() =>
      ownerIsCurrent(owner, router.latestLocation.href),
    );
    const projectClient = createHostFeatureClient(
      projectScope,
      session,
      config,
      true,
      canReadFiles,
      lifetime,
    );
    const threadClient =
      threadScope &&
      createHostFeatureClient(threadScope, session, config, true, canReadFiles, lifetime);
    const hits = new Map<string, readonly PluginSearchResult[]>();
    for (const source of owner.searchSources) {
      const identity = {
        pluginId: source.pluginId,
        releaseId: source.releaseId,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
      };
      const isCurrent = () =>
        committed.current === owner &&
        !controller.signal.aborted &&
        ownerIsCurrent(owner, router.latestLocation.href) &&
        releaseIsCurrent(owner, source) &&
        owner.registry
          .getSnapshot()
          .searchSources.some(
            (active) => active.id === source.id && active.instanceId === source.instanceId,
          );
      if (!isCurrent()) continue;
      void queryPluginSource(
        source.search,
        owner.query,
        capturedScope,
        controller.signal,
        (page) => {
          if (!isCurrent()) return;
          hits.set(source.id, [...(hits.get(source.id) ?? []), ...page]);
          setBatch({ owner, hits: new Map(hits) });
        },
        async (operation, value, signal) => {
          const scope = operation.scope === "project" ? projectScope : threadScope;
          const client = operation.scope === "project" ? projectClient : threadClient;
          if (!isCurrent() || !client || !scope) {
            return { ok: false, code: "unavailable", retryable: false };
          }
          const result = await client.invoke(identity, operation, value, { scope, signal });
          return isCurrent() ? result : { ok: false, code: "cancelled", retryable: false };
        },
      ).catch(() => undefined);
    }
    return () => {
      controller.abort();
      lifetime.dispose();
    };
  }, [owner, router]);

  function openPage(
    page: RegisteredPluginPage,
    resultKey?: string,
    source?: RegisteredSearchSource,
  ) {
    return async () => {
      const current = registry.getSnapshot();
      if (
        !owner ||
        committed.current !== owner ||
        !ownerIsCurrent(owner, router.latestLocation.href) ||
        !releaseIsCurrent(owner, page) ||
        !current.pages.some(
          (active) => active.id === page.id && active.instanceId === page.instanceId,
        ) ||
        (source &&
          !current.searchSources.some(
            (active) => active.id === source.id && active.instanceId === source.instanceId,
          ))
      )
        return;
      await router.navigate(pluginPageLink(page, scope, resultKey));
    };
  }

  if (!owner) {
    return { pageItems: [], searchItems: [] };
  }
  const visiblePages = pages.filter(
    (page) => generation(owner.config, owner.environmentId, page) !== null,
  );
  const pageItems = visiblePages.map<CommandPaletteActionItem>((page) => ({
    kind: "action",
    value: `plugin-page:${page.id}`,
    title: page.title,
    searchTerms: [page.title],
    icon: <PlugIcon className={ITEM_ICON_CLASS} />,
    run: openPage(page),
  }));
  const searchItems =
    batch?.owner !== owner
      ? []
      : searchSources.flatMap((source) =>
          (batch.hits.get(source.id) ?? []).flatMap<CommandPaletteActionItem>((hit) => {
            const page = visiblePages.find(
              (entry) =>
                entry.id === (hit.destination?.pageId ?? hit.pageId) &&
                entry.pluginId === source.pluginId &&
                entry.releaseId === source.releaseId &&
                entry.instanceId === source.instanceId,
            );
            if (!page) return [];
            return [
              {
                kind: "action",
                value: JSON.stringify(["plugin-search", source.id, hit.id]),
                title: hit.title,
                searchTerms: [owner.query],
                icon: <PlugIcon className={ITEM_ICON_CLASS} />,
                run: openPage(page, hit.destination?.resultKey, source),
              },
            ];
          }),
        );
  return { pageItems, searchItems };
}
