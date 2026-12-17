import { Component, Suspense, useSyncExternalStore, type ReactNode } from "react";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import { PluginSettingsPage } from "./PluginSettingsPage";
import { pluginPageLink } from "./pluginPageNavigation";
import { T } from "gt-react";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import { getUiComposition } from "../../federation/uiComposition";
import { HostPluginScope } from "./HostPluginScope";
import { usePluginPageRequestActions } from "./usePluginPageRequestActions";

function NavigationPage({
  page,
  scope,
  resultKey,
  openPluginView,
  isCurrent,
}: {
  page: RegisteredPluginPage;
  scope: PluginPageScope;
  resultKey?: string;
  openPluginView: (id: string) => Promise<boolean>;
  isCurrent: () => boolean;
}) {
  const actions = usePluginPageRequestActions(page, scope, isCurrent);
  return (
    <HostPluginScope scope={scope}>
      <page.Component
        scope={scope}
        openPluginView={openPluginView}
        {...(actions && { actions })}
        {...(resultKey && { resultKey })}
      />
    </HostPluginScope>
  );
}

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
  const page = usePluginPages().find((entry) => entry.id === id && entry.kind === kind);
  if (!page)
    return (
      <p role="status">
        <T>This extension page is unavailable.</T>
      </p>
    );
  const isCurrent = () =>
    router.latestLocation.href === href &&
    getUiComposition() === registry &&
    registry
      .getSnapshot()
      .pages.some((entry) => entry.id === page.id && entry.instanceId === page.instanceId);
  const openPluginView = async (qualifiedPageId: string) => {
    if (!isCurrent()) return false;
    const activePages = registry.getSnapshot().pages;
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
          <NavigationPage
            key={href}
            page={page}
            scope={pageScope}
            openPluginView={openPluginView}
            isCurrent={isCurrent}
            {...(resultKey && { resultKey })}
          />
        )}
      </Suspense>
    </PageBoundary>
  );
}
