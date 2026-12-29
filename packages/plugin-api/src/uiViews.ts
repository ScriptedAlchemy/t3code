import {
  Component,
  createContext,
  useContext,
  useMemo,
  Fragment,
  Suspense,
  createElement,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";

import type { UiViewKind, UiViewName } from "./uiMetadata.ts";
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
  /** Checkout-relative path for workspace files. Thread attachments supply their display name. */
  readonly path: string;
  /** Source text from the saved workspace file or the admitted thread attachment. */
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
      /** The item's short name on its host, such as #12 or ENG-42. */
      readonly displayKey?: string;
      readonly repository?: string;
      /** Absent until the host has read the pull request once. */
      readonly state?: "draft" | "open" | "merged" | "closed";
    }>;
  };
  readonly "settings.section": { readonly sectionId: string };
}

export interface UiViewProps<K extends UiViewName> {
  readonly surface: K;
  readonly scope: UiViewScope;
  readonly data: UiViewData[K];
  /** The app's language, as a BCP 47 tag. The host always sets it. */
  readonly locale?: string;
}

/**
 * How the built-in view shows the items it was given, by item id. Unknown ids are ignored, so an
 * arrangement can only hide or move rows. The host keeps related rows, such as a stack, together.
 */
export interface UiViewArrangement {
  readonly hiddenIds?: ReadonlyArray<string>;
  /** Replaces the view's own sort. Unmentioned rows follow in the view's order. */
  readonly orderedIds?: ReadonlyArray<string>;
  /** The view scrolls back to its start when this changes. */
  readonly revision?: string;
}

export interface UiViewOriginalProps<K extends UiViewName> {
  readonly arrangement?: UiViewData[K] extends { readonly items: unknown }
    ? UiViewArrangement
    : never;
}

export interface UiViewCompositionProps<K extends UiViewName> extends UiViewProps<K> {
  /** Renders the next admitted view, or the built-in view at the end of the chain. */
  readonly Original: ComponentType<UiViewOriginalProps<K>>;
}

export type UiViewContribution = {
  [K in UiViewName]: {
    [Kind in UiViewKind]: {
      readonly localId: string;
      readonly kind: Kind;
      readonly surface: K;
      readonly Component: ComponentType<
        Kind extends "view.contribution" ? UiViewProps<K> : UiViewCompositionProps<K>
      >;
    };
  }[UiViewKind];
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
  {
    readonly registry: ComposerUiRegistry;
    readonly view: RegisteredUiView;
    readonly fallback?: ReactNode;
    readonly children?: ReactNode;
  },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    const { registry, view } = this.props;
    if (
      registry
        .getSnapshot()
        .views.some((entry) => entry.id === view.id && entry.instanceId === view.instanceId)
    )
      registry.reportRenderFailure(view.id, error);
  }
  override render() {
    return this.state.failed
      ? this.props.fallback
      : createElement(Suspense, { fallback: this.props.fallback }, this.props.children);
  }
}

type RenderView = (view: UiViewIdentity, children: ReactNode) => ReactNode;

interface ViewFrame {
  readonly steps: ReadonlyArray<RegisteredUiView>;
  readonly index: number;
  readonly host: ReactNode;
  readonly registry: ComposerUiRegistry;
  readonly props: UiViewProps<UiViewName>;
  readonly renderView: RenderView | undefined;
}

const ViewFrameContext = createContext<ViewFrame | null>(null);
const ViewArrangementContext = createContext<UiViewArrangement | null>(null);

/** For the host: what the plugins around this built-in view ask of its rows, or null. */
export function useUiViewArrangement(): UiViewArrangement | null {
  return useContext(ViewArrangementContext);
}

/** Hidden rows add up. Only the outermost view that orders rows decides their order. */
function ArrangedView(props: {
  readonly arrangement: UiViewArrangement;
  readonly children?: ReactNode;
}) {
  const outer = useContext(ViewArrangementContext);
  const { arrangement } = props;
  const value = useMemo(() => {
    if (outer === null) return arrangement;
    const orderedIds = outer.orderedIds ?? arrangement.orderedIds;
    return {
      hiddenIds: [...(outer.hiddenIds ?? []), ...(arrangement.hiddenIds ?? [])],
      ...(orderedIds && { orderedIds }),
      revision: JSON.stringify([outer.revision, arrangement.revision]),
    };
  }, [outer, arrangement]);
  return createElement(ViewArrangementContext, { value }, props.children);
}

function ViewOriginal({ arrangement }: { readonly arrangement?: UiViewArrangement }) {
  const frame = useContext(ViewFrameContext);
  if (!frame) return null;
  const next = createElement(ViewStep, { frame: { ...frame, index: frame.index + 1 } });
  return arrangement ? createElement(ArrangedView, { arrangement }, next) : next;
}

function ViewStep({ frame }: { readonly frame: ViewFrame }): ReactNode {
  const view = frame.steps[frame.index];
  if (!view) return frame.host;
  // The registry selected this entry for the exact surface.
  const content = createElement(
    view.Component as ComponentType<UiViewCompositionProps<UiViewName>>,
    {
      ...frame.props,
      Original: ViewOriginal,
    },
  );
  return createElement(
    ViewFrameContext,
    { value: frame },
    createElement(
      ViewBoundary,
      {
        key: `${view.id}:${view.instanceId}`,
        registry: frame.registry,
        view,
        fallback: createElement(ViewOriginal),
      },
      frame.renderView ? frame.renderView(view, content) : content,
    ),
  );
}

/** The host admits identities before any surface data reaches a plugin. */
export function UiViewSurface<K extends UiViewName>(props: {
  readonly registry: ComposerUiRegistry;
  readonly surface: K;
  readonly scope: UiViewScope;
  readonly data: UiViewData[K];
  readonly locale?: string | undefined;
  readonly allowView: (view: UiViewIdentity) => boolean;
  readonly renderView?: RenderView;
  readonly contributionsOnly?: boolean | undefined;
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
      (!props.contributionsOnly || view.kind === "view.contribution") &&
      (view.kind !== "view.replacement" || view.selected) &&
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
  const viewProps = {
    surface: props.surface,
    scope: Object.freeze({ ...props.scope }),
    data: freezeViewData(props.data),
    locale: props.locale ?? "en",
  };
  const decorators = views.filter((view) => view.kind === "view.decorator");
  const replacement = views.find((view) => view.kind === "view.replacement");
  const steps = replacement ? [...decorators, replacement] : decorators;
  return createElement(
    Fragment,
    null,
    steps.length === 0
      ? props.children
      : createElement(ViewStep, {
          frame: {
            steps,
            index: 0,
            host: props.children,
            registry: props.registry,
            props: viewProps,
            renderView: props.renderView,
          },
        }),
    ...views.flatMap((view) => {
      if (view.kind !== "view.contribution") return [];
      const content = createElement(
        view.Component as ComponentType<UiViewProps<UiViewName>>,
        viewProps,
      );
      return createElement(
        ViewBoundary,
        { key: `${view.id}:${view.instanceId}`, registry: props.registry, view },
        props.renderView ? props.renderView(view, content) : content,
      );
    }),
  );
}
