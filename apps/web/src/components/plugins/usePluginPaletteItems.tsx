import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import {
  pluginScreenEntries,
  pluginScreenForTarget,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { PluginSearchResult } from "@t3tools/plugin-api/ui";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  RegisteredPluginPage,
  RegisteredScreenView,
  RegisteredSearchSource,
  RegisteredSettingsPage,
} from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { PuzzleIcon } from "lucide-react";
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
import { readPluginSettingsWorld } from "./openSiblingPage";
import {
  livePluginWorktree,
  pluginPageLink,
  readPluginPageResultKey,
  type validatePluginPageSearch,
} from "./pluginPageNavigation";
import { pluginSettingsPageLink, pluginSettingsSearch } from "./pluginPageSettings";
import { openPluginScreen } from "./pluginScreenNavigation";
import { queryPluginSource } from "./queryPluginSource";
import { openScreenView, openScreenViewResult } from "./screenViewNavigation";
import { screenViewEntries } from "./useScreenViewActions";
import {
  readRuntimeRequestSession,
  workspaceRuntimeRequestGeneration,
} from "./workspaceRuntimeRequests";

const noSession = Atom.make(AsyncResult.success(Option.none<RpcSession>()));
const noConfig = Atom.make(null);
const noThread = Atom.make(null);
const NO_PLUGINS: ReadonlySet<string> = new Set();

type Scope = Omit<ReturnType<typeof validatePluginPageSearch>, "resultKey">;

/**
 * A search hit opens a screen's live view or a navigation page in the palette's scope, or a
 * settings page on its project.
 */
type PaletteDestination =
  | { readonly kind: "screenViews"; readonly entry: RegisteredScreenView }
  | { readonly kind: "pages"; readonly entry: RegisteredPluginPage }
  | { readonly kind: "settingsPages"; readonly entry: RegisteredSettingsPage };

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

/** `panels` are the workspace panels the palette also lists, so a page can say it is the other one. */
export function usePluginPaletteItems(
  input: string,
  scope: Scope | undefined,
  panels: ReadonlyArray<{ readonly pluginId: string }>,
) {
  const gt = useGT();
  const registry = useUiComposition();
  const { pages, settingsPages, searchSources, screenViews } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const query = input.trim().slice(0, 256);
  const { environmentId, projectId, threadId } = scope ?? {};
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
    emptyMessages: ReadonlyMap<string, string>;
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
    const hits = new Map<string, readonly PluginSearchResult[]>();
    const emptyMessages = new Map<string, string>();
    const publish = () =>
      setBatch({ owner, hits: new Map(hits), emptyMessages: new Map(emptyMessages) });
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
      const clientFor = (scope: typeof projectScope | NonNullable<typeof threadScope>) =>
        createHostFeatureClient(
          scope,
          session,
          config,
          true,
          canReadFiles,
          lifetime,
          false,
          source.pluginId,
        );
      const projectClient = clientFor(projectScope);
      const threadClient = threadScope && clientFor(threadScope);
      void queryPluginSource(
        source.search,
        owner.query,
        capturedScope,
        controller.signal,
        (page) => {
          if (!isCurrent()) return;
          hits.set(source.id, [...(hits.get(source.id) ?? []), ...page]);
          publish();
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
      )
        .then((emptyMessage) => {
          if (!emptyMessage || !isCurrent()) return;
          emptyMessages.set(source.id, emptyMessage);
          publish();
        })
        .catch(() => undefined);
    }
    return () => {
      controller.abort();
      lifetime.dispose();
    };
  }, [owner, router]);

  function openPage(
    destination: PaletteDestination,
    resultKey?: string,
    source?: RegisteredSearchSource,
  ) {
    return async () => {
      const current = registry.getSnapshot();
      const { entry: page } = destination;
      if (
        !owner ||
        committed.current !== owner ||
        !ownerIsCurrent(owner, router.latestLocation.href) ||
        !releaseIsCurrent(owner, page) ||
        !current[destination.kind].some(
          (active) => active.id === page.id && active.instanceId === page.instanceId,
        ) ||
        (source &&
          !current.searchSources.some(
            (active) => active.id === source.id && active.instanceId === source.instanceId,
          ))
      )
        return;
      if (destination.kind === "screenViews") {
        const { environmentId, projectId, threadId } = owner;
        const key = readPluginPageResultKey(resultKey);
        if (key !== undefined && threadId)
          openScreenViewResult(
            window,
            router,
            page.id,
            { kind: "thread", environmentId, projectId, threadId },
            key,
          );
        else openScreenView(window, router, page.id, { environmentId, projectId });
        return;
      }
      if (destination.kind === "pages") {
        await router.navigate(pluginPageLink(destination.entry, scope, resultKey));
        return;
      }
      // Settings selects its own target. A scope the host cannot vouch for opens nothing, so a hit
      // never lands on a broader environment target.
      const search = pluginSettingsSearch(
        {
          environmentId: owner.environmentId,
          projectId: owner.projectId,
          ...(owner.threadId && { threadId: owner.threadId }),
        },
        readPluginSettingsWorld(),
      );
      if (search) {
        await router.navigate(pluginSettingsPageLink(destination.entry, search, resultKey));
      }
    };
  }

  if (!owner) {
    return { pageItems: [], pagePluginIds: NO_PLUGINS, searchItems: [], emptyMessages: [] };
  }
  const visible = (entry: Pick<RegisteredPluginPage, "pluginId" | "releaseId">) =>
    generation(owner.config, owner.environmentId, entry) !== null;
  const views = screenViewEntries(owner.config, owner, screenViews.filter(visible));
  // A screen's live view is listed once, under its screen.
  const visiblePages = pages.filter(
    (page) => visible(page) && !views.some((view) => view.id === page.id),
  );
  const destinations: readonly PaletteDestination[] = [
    ...screenViews
      .filter((entry) => views.some((view) => view.id === entry.id))
      .map((entry) => ({ kind: "screenViews" as const, entry })),
    ...visiblePages.map((entry) => ({ kind: "pages" as const, entry })),
    ...settingsPages.filter(visible).map((entry) => ({ kind: "settingsPages" as const, entry })),
  ];
  const pageDescription = (pluginId: string) =>
    panels.some((panel) => panel.pluginId === pluginId) ? { description: gt`Full page` } : {};
  const remotePages = visiblePages.map<CommandPaletteActionItem>((page) => ({
    kind: "action",
    value: `plugin-page:${page.id}`,
    title: page.title,
    ...pageDescription(page.pluginId),
    searchTerms: [
      page.title,
      ...(owner.config?.featurePlugins?.find((plugin) => plugin.pluginId === page.pluginId)
        ?.navigationPageSearchTerms?.[page.id] ?? []),
    ],
    icon: <PuzzleIcon className={ITEM_ICON_CLASS} />,
    run: openPage({ kind: "pages", entry: page }),
  }));
  const threadScreens = owner.threadId
    ? pluginScreenEntries(owner.config, "thread-actions", owner)
    : [];
  const screens = views.concat(
    threadScreens.filter(
      ({ target }) =>
        ![...visiblePages, ...views].some(
          ({ id }) => id === `${target.pluginId}/${target.screenId}`,
        ),
    ),
  );
  const pageItems = remotePages.concat(
    screens.map<CommandPaletteActionItem>(({ id, title, description, target }) => ({
      kind: "action",
      value: `plugin-screen:${id}`,
      title,
      ...pageDescription(target.pluginId),
      searchTerms: description === undefined ? [title] : [title, description],
      icon: <PuzzleIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        if (
          committed.current === owner &&
          ownerIsCurrent(owner, router.latestLocation.href) &&
          pluginScreenForTarget(
            appAtomRegistry.get(serverEnvironment.configValueAtom(owner.environmentId)),
            target,
          )
        ) {
          openPluginScreen(target, router);
        }
      },
    })),
  );
  const searchItems =
    batch?.owner !== owner
      ? []
      : searchSources.flatMap((source) =>
          (batch.hits.get(source.id) ?? []).flatMap<CommandPaletteActionItem>((hit) => {
            const destination = destinations.find(
              ({ entry }) =>
                entry.id === (hit.destination?.pageId ?? hit.pageId) &&
                entry.pluginId === source.pluginId &&
                entry.releaseId === source.releaseId &&
                entry.instanceId === source.instanceId,
            );
            const resultKey = hit.destination?.resultKey;
            // A live view shows a result with the thread it came from in hand.
            if (
              !destination ||
              (destination.kind === "screenViews" && resultKey !== undefined && !owner.threadId)
            )
              return [];
            return [
              {
                kind: "action",
                value: JSON.stringify(["plugin-search", source.id, hit.id]),
                title: hit.title,
                searchTerms: [owner.query],
                icon: <PuzzleIcon className={ITEM_ICON_CLASS} />,
                run: openPage(destination, resultKey, source),
              },
            ];
          }),
        );
  const emptyMessages =
    batch?.owner !== owner
      ? []
      : searchSources.flatMap((source) => batch.emptyMessages.get(source.id) ?? []);
  const pagePluginIds = new Set([
    ...visiblePages.map((page) => page.pluginId),
    ...screens.map(({ target }) => target.pluginId),
  ]);
  return { pageItems, pagePluginIds, searchItems, emptyMessages };
}
