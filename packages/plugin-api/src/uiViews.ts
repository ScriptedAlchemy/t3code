import {
  Component,
  Fragment,
  Suspense,
  createElement,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";

import type { UiViewName } from "./uiMetadata.ts";
import type { ComposerUiRegistry, RegisteredUiView } from "./uiRegistry.ts";

export type { UiViewName } from "./uiMetadata.ts";

export interface UiViewScope {
  readonly environmentId?: string | null;
  readonly projectId?: string | null;
  readonly threadId?: string | null;
}

interface MessageViewData {
  readonly messageId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly streaming: boolean;
}

interface FilePreviewViewData {
  readonly path: string;
  /** Saved source bytes. Present only for views the host's `allowView` admitted. */
  readonly text: string;
  readonly initialLine: number | null;
}

export interface UiViewData {
  readonly "timeline.message": MessageViewData;
  readonly "timeline.actions": MessageViewData;
  readonly "sidebar.thread": { readonly title: string; readonly active: boolean };
  readonly "thread.details": {
    readonly projectName: string | null;
    readonly workingDirectory: string | null;
  };
  readonly "file.preview": FilePreviewViewData;
  readonly "file.preview.actions": FilePreviewViewData & {
    /** Opaque invalidation hint for reads that depend on files elsewhere in the workspace. */
    readonly workspaceRevision: string | null;
  };
  readonly "thread.linked-items": {
    readonly items: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly kind: "thread" | "pull-request" | "issue";
      readonly url?: string;
    }>;
  };
  readonly "settings.section": { readonly sectionId: string };
}

export interface UiViewProps<K extends UiViewName> {
  readonly surface: K;
  readonly scope: UiViewScope;
  readonly data: UiViewData[K];
}

export type UiViewContribution = {
  [K in UiViewName]: {
    readonly localId: string;
    readonly kind: "view.contribution";
    readonly surface: K;
    readonly Component: ComponentType<UiViewProps<K>>;
  };
}[UiViewName];

/** The registered identity a host permission check sees. It carries no surface data. */
export type UiViewIdentity = Pick<
  RegisteredUiView,
  "id" | "pluginId" | "releaseId" | "instanceId" | "surface"
>;

function freezeViewData(data: UiViewData[UiViewName]): UiViewData[UiViewName] {
  return "items" in data
    ? Object.freeze({ items: Object.freeze(data.items.map((item) => Object.freeze({ ...item }))) })
    : Object.freeze({ ...data });
}

class ViewBoundary extends Component<
  { readonly registry: ComposerUiRegistry; readonly id: string; readonly children?: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.registry.reportRenderFailure(this.props.id, error);
  }
  override render() {
    return this.state.failed
      ? null
      : createElement(Suspense, { fallback: null }, this.props.children);
  }
}

/**
 * Renders the host view, then each admitted plugin contribution for this surface. `allowView` is
 * required and runs before any data is copied, so a view without permission never receives it.
 */
export function UiViewSurface<K extends UiViewName>(props: {
  readonly registry: ComposerUiRegistry;
  readonly surface: K;
  readonly scope: UiViewScope;
  readonly data: UiViewData[K];
  readonly allowView: (view: UiViewIdentity) => boolean;
  readonly children?: ReactNode;
}): ReactNode {
  const snapshot = useSyncExternalStore(
    props.registry.subscribe,
    props.registry.getSnapshot,
    props.registry.getSnapshot,
  );
  const views = snapshot.views.filter(
    (view) =>
      view.surface === props.surface &&
      props.allowView(
        Object.freeze({
          id: view.id,
          pluginId: view.pluginId,
          releaseId: view.releaseId,
          instanceId: view.instanceId,
          surface: view.surface,
        }),
      ) === true,
  );
  if (views.length === 0) return props.children ?? null;
  const scope = Object.freeze({ ...props.scope });
  const data = freezeViewData(props.data);
  return createElement(
    Fragment,
    null,
    props.children,
    ...views.map((view) =>
      createElement(
        ViewBoundary,
        { key: `${view.id}:${view.instanceId}`, registry: props.registry, id: view.id },
        // The registry selected this entry for this exact surface.
        createElement(view.Component as ComponentType<UiViewProps<UiViewName>>, {
          surface: props.surface,
          scope,
          data,
        }),
      ),
    ),
  );
}
