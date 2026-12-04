import { Component, Suspense, useSyncExternalStore, type ReactNode } from "react";
import { T } from "gt-react";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import { getUiComposition } from "../../federation/uiComposition";

export function usePluginPages() {
  const registry = getUiComposition();
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot).pages;
}

export function pluginPageLink(page: RegisteredPluginPage) {
  return {
    to:
      page.kind === "settings.page"
        ? ("/settings/extensions/$" as const)
        : ("/extensions/$" as const),
    params: { _splat: page.id },
  };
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
}: {
  id: string | undefined;
  kind: RegisteredPluginPage["kind"];
}) {
  const registry = getUiComposition();
  const page = usePluginPages().find((entry) => entry.id === id && entry.kind === kind);
  if (!page)
    return (
      <p role="status">
        <T>This extension page is unavailable.</T>
      </p>
    );
  return (
    <PageBoundary
      key={page.instanceId + ":" + page.id}
      onError={(error) => registry.reportRenderFailure(page.id, error)}
    >
      <Suspense>
        <page.Component />
      </Suspense>
    </PageBoundary>
  );
}
