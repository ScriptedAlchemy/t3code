import {
  Component,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import { T } from "gt-react";

import { HostFeatureClientProvider } from "../../federation/featureClient";
import { getUiComposition, useUiComposition } from "../../federation/uiComposition";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import {
  livePluginWorktree,
  pluginPageLink,
  validatePluginPageSearch,
} from "./pluginPageNavigation";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";
import { usePluginPageRequestActions } from "./usePluginPageRequestActions";
import { useProjectNavigation } from "./useProjectNavigation";
import { WorkspaceSourceDialog } from "./WorkspaceSourceDialog";

const noSession = Atom.make(AsyncResult.success(Option.none<RpcSession>()));
const noThread = Atom.make(null);

export class PluginPageBoundary extends Component<
  { children: ReactNode; onError: (error: unknown) => void },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  override render() {
    return this.state.failed ? <PageUnavailable /> : this.props.children;
  }
}

export function PageUnavailable() {
  return (
    <p role="status" className="p-6 text-sm text-muted-foreground">
      <T>This extension page is unavailable.</T>
    </p>
  );
}

/**
 * Renders a registered navigation page in its scope. A project page is complete without a
 * thread: it must never wait for, choose or create one.
 */
export function PluginPageSurface({
  id,
  scope: search,
}: {
  readonly id: string | undefined;
  readonly scope: PluginPageScope & { readonly resultKey?: string };
}) {
  const registry = useUiComposition();
  const { pages, searchSources } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const page = pages.find((entry) => entry.id === id && entry.kind === "navigation.page");
  const { resultKey, ...scope } = validatePluginPageSearch({ ...search });
  const { environmentId, projectId, threadId } = scope;
  const project = useProject(environmentId && projectId ? { environmentId, projectId } : null);
  const canRead = useEnvironmentScope(environmentId ?? null, AuthOrchestrationReadScope);
  const session = useAtomValue(
    environmentId ? environmentSession.transportSessionAtom(environmentId) : noSession,
    (value) => Option.getOrNull(AsyncResult.getOrElse(value, () => Option.none())),
  );
  const generation = useAtomValue(
    serverEnvironment.configValueAtom(environmentId ?? null),
    (config) =>
      page && environmentId
        ? workspaceRuntimeRequestGeneration(config, { environmentId }, page)
        : null,
  );
  const ref = environmentId && projectId && threadId ? { environmentId, threadId } : null;
  const shell = useQuietThreadShell(ref);
  // Keep the checkout owner live when the page replaces its chat.
  const worktree = useAtomValue(
    ref && session && canRead && page ? environmentThreadDetails.stateAtom(ref) : noThread,
    (state) => livePluginWorktree(state, scope, shell),
  );
  const checkout = worktree ?? project?.workspaceRoot;
  const scopedResult =
    resultKey !== undefined &&
    searchSources.some((source) => source.instanceId === page?.instanceId);
  const owner = JSON.stringify([
    page?.instanceId,
    id,
    environmentId,
    threadId,
    resultKey,
    generation,
    canRead,
  ]);
  // Only presentation crosses project travel. A replacement registry may reuse instance IDs.
  const [presentation, setPresentation] = useState(() => ({
    registry,
    owner,
    session,
    identity: Object.freeze({}),
    revision: 0,
  }));
  if (
    presentation.registry !== registry ||
    presentation.owner !== owner ||
    presentation.session !== session
  ) {
    setPresentation({
      registry,
      owner,
      session,
      identity: Object.freeze({}),
      revision: presentation.revision + 1,
    });
  }
  if (
    !page ||
    search.environmentId !== environmentId ||
    search.projectId !== projectId ||
    search.threadId !== threadId ||
    search.resultKey !== resultKey ||
    (scopedResult && (!session || !generation)) ||
    (projectId &&
      session &&
      (!canRead ||
        !project ||
        project.archivedAt != null ||
        project.isScratch ||
        (ref && worktree === undefined)))
  )
    return <PageUnavailable />;

  return (
    <RegisteredPage
      key={pageKey(page, scope, resultKey, checkout, project?.createdAt, presentation.revision)}
      page={page}
      scope={Object.freeze(scope)}
      resultKey={resultKey}
      checkout={checkout}
      pageInstance={presentation.identity}
    />
  );
}

function RegisteredPage({
  page,
  scope,
  resultKey,
  checkout,
  pageInstance,
}: {
  readonly page: RegisteredPluginPage;
  readonly scope: PluginPageScope;
  readonly resultKey: string | undefined;
  readonly checkout: string | undefined;
  readonly pageInstance: object;
}) {
  const registry = useUiComposition();
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A retained callback must stay revoked after returning to the same URL.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const projectNavigation = useProjectNavigation({
    entry: page,
    scope,
    originIsCurrent: () => router.latestLocation.href === href,
  });
  const { actions, sourceHost } = usePluginPageRequestActions(page, scope, href);
  const openPluginView = async (qualifiedPageId: string) => {
    const activePages = registry.getSnapshot().pages;
    if (
      !mounted.current ||
      router.latestLocation.href !== href ||
      getUiComposition() !== registry ||
      !activePages.some((entry) => entry.id === page.id && entry.instanceId === page.instanceId)
    )
      return false;
    const target = activePages.find(
      (entry) =>
        entry.id === qualifiedPageId &&
        entry.pluginId === page.pluginId &&
        entry.releaseId === page.releaseId &&
        entry.instanceId === page.instanceId,
    );
    if (!target) return false;
    const link = pluginPageLink(target, scope);
    const destination = router.buildLocation(link).href;
    return router.navigate(link).then(
      () =>
        router.latestLocation.href === destination &&
        getUiComposition() === registry &&
        registry
          .getSnapshot()
          .pages.some((entry) => entry.id === target.id && entry.instanceId === target.instanceId),
      () => false,
    );
  };
  const content = (
    <page.Component
      scope={scope}
      openPluginView={openPluginView}
      pageInstance={pageInstance}
      {...(resultKey !== undefined && { resultKey })}
      {...(projectNavigation && { projectNavigation })}
      {...(actions && { actions })}
    />
  );
  return (
    <PluginPageBoundary onError={(error) => registry.reportRenderFailure(page.id, error)}>
      <Suspense>
        {scope.environmentId ? (
          <HostFeatureClientProvider
            key={checkout}
            scope={{
              environmentId: scope.environmentId,
              projectId: scope.projectId ?? null,
              threadId: scope.threadId ?? null,
            }}
          >
            {content}
          </HostFeatureClientProvider>
        ) : (
          content
        )}
      </Suspense>
      <WorkspaceSourceDialog host={sourceHost} />
    </PluginPageBoundary>
  );
}

function pageKey(
  page: RegisteredPluginPage,
  scope: PluginPageScope,
  resultKey: string | undefined,
  checkout: string | undefined,
  createdAt: string | undefined,
  revision: number,
) {
  return JSON.stringify([
    page.instanceId,
    page.id,
    scope.environmentId,
    scope.projectId,
    scope.threadId,
    resultKey,
    checkout,
    createdAt,
    revision,
  ]);
}
