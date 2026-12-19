import { Component, Suspense, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import { T } from "gt-react";

import { HostFeatureClientProvider } from "../../federation/featureClient";
import { getUiComposition } from "../../federation/uiComposition";
import { pluginPageLink } from "./pluginPageNavigation";
import { usePluginPageRequestActions } from "./usePluginPageRequestActions";
import { useProjectNavigation } from "./useProjectNavigation";
import { WorkspaceSourceDialog } from "./WorkspaceSourceDialog";

function usePluginPages() {
  const registry = getUiComposition();
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot).pages;
}

class PageBoundary extends Component<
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

function PageUnavailable() {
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
  scope,
}: {
  readonly id: string | undefined;
  readonly scope: PluginPageScope;
}) {
  const registry = getUiComposition();
  const navigate = useNavigate();
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const page = usePluginPages().find(
    (entry) => entry.id === id && entry.kind === "navigation.page",
  );
  const projectNavigation = useProjectNavigation({
    entry: page,
    scope,
    originIsCurrent: () => router.latestLocation.href === href,
  });
  const { actions, sourceHost } = usePluginPageRequestActions(page, scope, href);
  // Project travel remounts the page below, so keep only a presentation identity across it.
  const owner = page
    ? JSON.stringify([page.instanceId, page.id, scope.environmentId, scope.threadId])
    : undefined;
  const [presentation, setPresentation] = useState(() => ({ owner, identity: Object.freeze({}) }));
  if (presentation.owner !== owner) setPresentation({ owner, identity: Object.freeze({}) });
  if (!page) return <PageUnavailable />;

  const openPluginView = async (qualifiedPageId: string) => {
    const activePages = registry.getSnapshot().pages;
    if (
      router.latestLocation.href !== href ||
      getUiComposition() !== registry ||
      !activePages.some((entry) => entry.id === page.id && entry.instanceId === page.instanceId)
    )
      return false;
    const target = activePages.find(
      (entry) =>
        entry.id === qualifiedPageId &&
        entry.pluginId === page.pluginId &&
        entry.releaseId === page.releaseId,
    );
    if (!target) return false;
    return navigate(pluginPageLink(target, scope)).then(
      () => true,
      () => false,
    );
  };
  const content = (
    <page.Component
      scope={scope}
      openPluginView={openPluginView}
      pageInstance={presentation.identity}
      {...(projectNavigation && { projectNavigation })}
      {...(actions && { actions })}
    />
  );
  return (
    <PageBoundary
      key={pageKey(page, scope)}
      onError={(error) => registry.reportRenderFailure(page.id, error)}
    >
      <Suspense>
        {scope.environmentId ? (
          <HostFeatureClientProvider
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
    </PageBoundary>
  );
}

function pageKey(page: RegisteredPluginPage, scope: PluginPageScope) {
  return JSON.stringify([
    page.instanceId,
    page.id,
    scope.environmentId,
    scope.projectId,
    scope.threadId,
  ]);
}
