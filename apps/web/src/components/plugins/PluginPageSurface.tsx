import { Component, Suspense, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import { PluginSettingsPage } from "./PluginSettingsPage";
import { pluginPageLink } from "./pluginPageNavigation";
import { T } from "gt-react";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import { getUiComposition } from "../../federation/uiComposition";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { usePageActions } from "./usePluginPageRequestActions";
import { HostPluginScope } from "./HostPluginScope";
import { useProjectNavigation } from "./useProjectNavigation";

export function usePluginPages() {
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
    return this.state.failed ? null : this.props.children;
  }
}

export function PluginPageSurface({
  id,
  kind,
  scope,
}: {
  id: string | undefined;
  scope: PluginPageScope & { readonly resultKey?: string };
  kind: RegisteredPluginPage["kind"];
}) {
  const registry = getUiComposition();
  const navigate = useNavigate();
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const { resultKey, ...pageScope } = scope;
  const { environmentId, projectId, threadId } = pageScope;
  const project = useProject(
    kind === "navigation.page" && environmentId && projectId
      ? scopeProjectRef(environmentId, projectId)
      : null,
  );
  const thread = useQuietThreadShell(
    kind === "navigation.page" && environmentId && projectId && threadId
      ? scopeThreadRef(environmentId, threadId)
      : null,
  );
  const checkout =
    (thread && thread.projectId === projectId ? thread.worktreePath : null) ??
    project?.workspaceRoot;
  const page = usePluginPages().find((entry) => entry.id === id && entry.kind === kind);
  const actions = usePageActions(page, pageScope, href);
  const projectNavigation = useProjectNavigation({
    entry: page,
    scope: pageScope,
    originIsCurrent: () => router.latestLocation.href === href,
  });
  // The feature client remounts its children on every owner change. Keep only
  // a presentation identity above it while this page can navigate projects.
  const owner =
    projectNavigation && page
      ? JSON.stringify([page.instanceId, page.id, scope.environmentId, scope.threadId, resultKey])
      : undefined;
  const [presentation, setPresentation] = useState(() => ({ owner, identity: Object.freeze({}) }));
  if (presentation.owner !== owner) setPresentation({ owner, identity: Object.freeze({}) });
  if (!page)
    return (
      <p role="status">
        <T>This extension page is unavailable.</T>
      </p>
    );
  const openPluginView = async (qualifiedPageId: string) => {
    const activePages = registry.getSnapshot().pages;
    if (
      router.latestLocation.href !== href ||
      getUiComposition() !== registry ||
      !activePages.some((entry) => entry.id === page.id && entry.instanceId === page.instanceId)
    )
      return false;
    const target = activePages.find((entry) => entry.id === qualifiedPageId);
    if (!target) return false;
    await navigate(pluginPageLink(target, pageScope));
    return true;
  };
  return (
    <PageBoundary
      key={page.instanceId + ":" + page.id}
      onError={(error) => registry.reportRenderFailure(page.id, error)}
    >
      <Suspense>
        {page.kind === "settings.page" ? (
          <PluginSettingsPage
            page={page}
            scope={pageScope}
            openPluginView={openPluginView}
            {...(resultKey && { resultKey })}
          />
        ) : (
          <HostPluginScope key={checkout} scope={pageScope}>
            <page.Component
              scope={pageScope}
              openPluginView={openPluginView}
              {...(actions && { actions })}
              {...(owner && { pageInstance: presentation.identity })}
              {...(projectNavigation && { projectNavigation })}
              {...(resultKey && { resultKey })}
            />
          </HostPluginScope>
        )}
      </Suspense>
    </PageBoundary>
  );
}
