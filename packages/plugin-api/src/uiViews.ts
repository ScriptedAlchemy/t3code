import {
  Component,
  Fragment,
  Suspense,
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";

import type { ComposerUiRegistry } from "./uiRegistry.ts";
import type { UiViewKind, UiViewName } from "./uiViewMetadata.ts";

export type { UiViewName } from "./uiViewMetadata.ts";

export interface UiViewScope {
  readonly environmentId?: string | null;
  readonly projectId?: string | null;
  readonly threadId?: string | null;
}

export interface UiViewProviderProps {
  readonly scope: UiViewScope;
  readonly children?: ReactNode;
}

interface MessageViewData {
  readonly messageId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly streaming: boolean;
}

interface FilePreviewViewData {
  readonly path: string;
  readonly text: string;
  readonly initialLine: number | null;
}

export interface UiViewData {
  readonly "timeline.message": MessageViewData;
  readonly "timeline.actions": MessageViewData;
  readonly "sidebar.thread": {
    readonly title: string;
    readonly active: boolean;
  };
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
  readonly "settings.section": {
    readonly sectionId: string;
  };
}

export interface UiViewProps<K extends UiViewName> {
  readonly surface: K;
  readonly scope: UiViewScope;
  readonly data: UiViewData[K];
  /** The captured next view, or the host view after the last selected decorator. */
  readonly Original: ComponentType;
}

export type UiViewContribution = {
  [K in UiViewName]: {
    [M in UiViewKind]: {
      readonly kind: M;
      readonly surface: K;
      readonly localId: string;
      readonly Component: ComponentType<UiViewProps<K>>;
    };
  }[UiViewKind];
}[UiViewName];

export type RegisteredUiView = UiViewContribution & {
  readonly id: string;
  readonly instanceId: number;
  readonly selected: boolean;
};

interface ViewFrame {
  readonly registry: ComposerUiRegistry;
  readonly surface: UiViewName;
  readonly scope: UiViewScope;
  readonly data: UiViewData[UiViewName];
  readonly steps: ReadonlyArray<RegisteredUiView>;
  readonly index: number;
  readonly host: ReactNode;
  readonly Provider: ComponentType<UiViewProviderProps> | undefined;
}

const ViewFrameContext = createContext<ViewFrame | null>(null);

function ViewOriginal() {
  const frame = useContext(ViewFrameContext);
  if (frame === null) throw new Error("An original view requires its host composition frame.");
  return createElement(ViewStep, { frame: { ...frame, index: frame.index + 1 } });
}

function EmptyOriginal() {
  return null;
}

function snapshotViewData(data: UiViewData[UiViewName]): UiViewData[UiViewName] {
  return "items" in data
    ? Object.freeze({
        items: Object.freeze(data.items.map((item) => Object.freeze({ ...item }))),
      })
    : Object.freeze({ ...data });
}

class ViewBoundary extends Component<
  {
    readonly registry: ComposerUiRegistry;
    readonly id: string;
    readonly fallback: ReactNode;
    readonly children?: ReactNode;
  },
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
      ? this.props.fallback
      : createElement(Suspense, { fallback: this.props.fallback }, this.props.children);
  }
}

function ViewStep({ frame }: { readonly frame: ViewFrame }): ReactNode {
  const entry = frame.steps[frame.index];
  if (!entry) return frame.host;
  // Entries are selected for this exact surface before constructing the frame.
  const View = entry.Component as ComponentType<UiViewProps<UiViewName>>;
  const contents = createElement(View, {
    surface: frame.surface,
    scope: frame.scope,
    data: frame.data,
    Original: ViewOriginal,
  });
  return createElement(
    ViewFrameContext,
    { value: frame },
    createElement(
      ViewBoundary,
      {
        key: `${entry.id}:${entry.instanceId}`,
        registry: frame.registry,
        id: entry.id,
        fallback: createElement(ViewOriginal),
      },
      frame.Provider ? createElement(frame.Provider, { scope: frame.scope }, contents) : contents,
    ),
  );
}

export function UiViewSurface<K extends UiViewName>(props: {
  readonly registry: ComposerUiRegistry;
  readonly surface: K;
  readonly scope: UiViewScope;
  readonly data: UiViewData[K];
  readonly children?: ReactNode;
  readonly Provider?: ComponentType<UiViewProviderProps>;
}) {
  const snapshot = useSyncExternalStore(
    props.registry.subscribe,
    props.registry.getSnapshot,
    props.registry.getSnapshot,
  );
  const views = snapshot.views.filter((entry) => entry.surface === props.surface);
  const decorators = views.filter((entry) => entry.kind === "view.decorator");
  const replacement = views.find((entry) => entry.kind === "view.replacement" && entry.selected);
  const contributions = views.filter((entry) => entry.kind === "view.contribution");
  if (decorators.length === 0 && !replacement && contributions.length === 0) return props.children;
  const scope = Object.freeze({ ...props.scope });
  const data = snapshotViewData(props.data);
  const frame: ViewFrame = {
    registry: props.registry,
    surface: props.surface,
    scope,
    data,
    steps: replacement ? [...decorators, replacement] : decorators,
    index: 0,
    host: props.children,
    Provider: props.Provider,
  };
  return createElement(
    Fragment,
    null,
    createElement(ViewStep, { frame }),
    ...contributions.map((entry) => {
      const View = entry.Component as ComponentType<UiViewProps<UiViewName>>;
      const contents = createElement(View, {
        surface: props.surface,
        scope,
        data,
        Original: EmptyOriginal,
      });
      return createElement(
        ViewBoundary,
        {
          key: `${entry.id}:${entry.instanceId}`,
          registry: props.registry,
          id: entry.id,
          fallback: null,
        },
        props.Provider ? createElement(props.Provider, { scope }, contents) : contents,
      );
    }),
  );
}
