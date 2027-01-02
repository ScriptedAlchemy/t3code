import {
  Component,
  Suspense,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { PluginHostProvider, type PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import { T } from "gt-react";

import { HostFeatureClientProvider } from "../../federation/featureClient";
import { useUiComposition } from "../../federation/uiComposition";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import {
  livePluginWorktree,
  pluginPageLink,
  validatePluginPageSearch,
} from "./pluginPageNavigation";
import { pluginControls } from "./PluginControls";
import { openSiblingPage, readPluginSettingsWorld } from "./openSiblingPage";
import { pluginSettingsPageLink, pluginSettingsSearch } from "./pluginPageSettings";
import { PluginRequestDialog } from "./PluginRequestDialog";
import { PluginStopped } from "./PluginStatus";
import { usePluginPresentation } from "./pluginPresentation";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";
import { usePluginPageRequestActions } from "./usePluginPageRequestActions";
import { useProjectNavigation } from "./useProjectNavigation";
import { WorkspaceSourceDialog } from "./WorkspaceSourceDialog";

const noSession = Atom.make(AsyncResult.success(Option.none<RpcSession>()));
const noThread = Atom.make(null);

/** Keeps what a plugin throws inside its own place. Without a name, its owner says what stopped. */
export class PluginPageBoundary extends Component<
  {
    children: ReactNode;
    onError: (error: unknown) => void;
    name?: string;
    /** The failure no longer stands: the user asked for it again, or left. */
    onRecover?: () => void;
  },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  override componentWillUnmount() {
    if (this.state.failed) this.props.onRecover?.();
  }
  readonly again = () => {
    this.props.onRecover?.();
    this.setState({ failed: false });
  };
  override render() {
    const { children, name } = this.props;
    if (!this.state.failed) return children;
    return name === undefined ? null : <PluginStopped name={name} onRetry={this.again} />;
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
  const retained =
    page?.retainAcrossProjects === true && projectId !== undefined && threadId === undefined;
  const incarnation = JSON.stringify([checkout, project?.createdAt]);
  // Only presentation crosses project travel. A replacement registry may reuse instance IDs.
  const [presentation, setPresentation] = useState(() => ({
    registry,
    owner,
    session,
    projectId,
    incarnation,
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
      projectId,
      incarnation,
      identity: Object.freeze({}),
      revision: presentation.revision + 1,
    });
  } else if (
    retained &&
    (presentation.projectId !== projectId || presentation.incarnation !== incarnation)
  ) {
    // Travel keeps the page, but a project replaced under the same ID remounts it.
    const replaced = presentation.projectId === projectId;
    setPresentation({
      ...presentation,
      projectId,
      incarnation,
      revision: presentation.revision + (replaced ? 1 : 0),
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
    // Around the host's part of the page too, so a page that stopped keeps nothing of its own open.
    <PluginPageBoundary
      key={pageKey(
        page,
        scope,
        resultKey,
        retained ? "retained" : [projectId, checkout, project?.createdAt],
        presentation.revision,
      )}
      onError={(error) => registry.reportRenderFailure(page.id, error)}
      onRecover={() => registry.retryRender(page.id)}
      name={page.title}
    >
      <RegisteredPage
        page={page}
        scope={Object.freeze(scope)}
        resultKey={resultKey}
        retained={retained}
        pageInstance={presentation.identity}
      />
    </PluginPageBoundary>
  );
}

function RegisteredPage({
  page,
  scope,
  resultKey,
  retained,
  pageInstance,
}: {
  readonly page: RegisteredPluginPage;
  readonly scope: PluginPageScope;
  readonly resultKey: string | undefined;
  readonly retained: boolean;
  readonly pageInstance: object;
}) {
  const registry = useUiComposition();
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const presentation = usePluginPresentation(page, scope.environmentId);
  const [visits] = useState(() => createProjectVisits(router));
  const [visit, setVisit] = useState(() => visits.open(scope.projectId));
  const away =
    useLocation({ select: (location) => validatePluginPageSearch(location.search).projectId }) !==
    scope.projectId;
  const [left, setLeft] = useState(away);
  if (left !== away) setLeft(away);
  // A visit the route left is over, even when the navigation was abandoned before React moved.
  if (visit.projectId !== scope.projectId || (retained && left && !away))
    setVisit(visits.open(scope.projectId));
  const { mounted } = visit;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A retained callback must stay revoked after returning to the same URL.
  useLayoutEffect(() => visit.mount(), [visit]);
  const { projectNavigation, admitProject } = useProjectNavigation({
    entry: page,
    scope,
    originIsCurrent: () => router.latestLocation.href === href,
  });
  const { actions, request } = usePluginPageRequestActions(page, scope, href, visit, admitProject);
  const openPluginView = (qualifiedPageId: string) =>
    openSiblingPage({
      registry,
      source: { kind: "pages", entry: page },
      qualifiedPageId,
      isOpen: () => mounted.current && router.latestLocation.href === href,
      currentHref: () => router.latestLocation.href,
      route: (target) => {
        if (target.kind === "pages") {
          const link = pluginPageLink(target.entry, scope);
          return { destination: router.buildLocation(link).href, go: () => router.navigate(link) };
        }
        const search = pluginSettingsSearch(scope, readPluginSettingsWorld());
        if (!search) return null;
        const link = pluginSettingsPageLink(target.entry, search);
        return { destination: router.buildLocation(link).href, go: () => router.navigate(link) };
      },
    });
  const content = (
    <PluginHostProvider
      surface={{ scope, projectNavigation, actions, presentation, controls: pluginControls }}
    >
      <page.Component
        scope={scope}
        openPluginView={openPluginView}
        pageInstance={pageInstance}
        {...(presentation && { presentation })}
        {...(resultKey !== undefined && { resultKey })}
        {...(projectNavigation && { projectNavigation })}
        {...(actions && { actions })}
      />
    </PluginHostProvider>
  );
  return (
    <>
      <Suspense>
        {scope.environmentId ? (
          <HostFeatureClientProvider
            pluginId={page.pluginId}
            isCurrent={retained ? visit.isCurrent : undefined}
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
      <WorkspaceSourceDialog host={visit} />
      {request && <PluginRequestDialog request={request} />}
    </>
  );
}

/** A visit is one stay in a project. Returning to the same project is a new visit. */
function createProjectVisits(router: ReturnType<typeof useRouter>) {
  let latest: object | undefined;
  return {
    open: (projectId: string | undefined) => {
      const mounted = { current: false };
      const before = latest;
      return {
        projectId,
        mounted,
        // The router moves before React renders, so the old client is refused before a new scope
        // shows. A client from a render that never mounted ends once another visit mounts.
        isCurrent: () =>
          (latest === mounted || latest === before) &&
          validatePluginPageSearch(router.latestLocation.search).projectId === projectId,
        mount: () => {
          latest = mounted;
          mounted.current = true;
          return () => {
            mounted.current = false;
          };
        },
      };
    },
  };
}

function pageKey(
  page: RegisteredPluginPage,
  scope: PluginPageScope,
  resultKey: string | undefined,
  project: unknown,
  revision: number,
) {
  return JSON.stringify([
    page.instanceId,
    page.id,
    scope.environmentId,
    scope.threadId,
    resultKey,
    project,
    revision,
  ]);
}
