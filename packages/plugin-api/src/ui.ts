import type { PullRequestCodeViewPlugin } from "@t3tools/pr-review-plugin-api";
export type {
  PullRequestCodePosition,
  PullRequestCodeRevealResult,
  PullRequestCodeViewProps,
  PullRequestRevisionFile,
} from "@t3tools/pr-review-plugin-api";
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

import type { BrowserSurfaceProps } from "./browser.ts";
import type { PluginSettingField } from "./uiMetadata.ts";
import type { WorkspacePanelProps } from "./workspace.ts";
export {
  WorkspacePanelSurface,
  useWorkspacePanels,
  type WorkspaceActionResult,
  type WorkspaceObservation,
  type WorkspaceResourceViewProps,
  type WorkspaceActionButtonProps,
  type WorkspaceLabels,
  type WorkspacePanelProps,
} from "./workspace.ts";
export {
  createActivityController,
  workspaceResourceKey,
  type ActivityController,
  type ActivityScope,
  type ActivityActor,
  type ActivityEntry,
  type ActivitySnapshot,
  type WorkspaceResource,
} from "./activity.ts";
export {
  BrowserExtensionSurface,
  BrowserParts,
  createBrowserController,
  observeBrowserTarget,
  type BrowserTargetObservation,
  useBrowserController,
  type BrowserActionButtonProps,
  type BrowserActionRefusal,
  type BrowserActionResult,
  type BrowserActions,
  type BrowserController,
  type BrowserSnapshot,
  type BrowserSurfaceProps,
  type BrowserTarget,
} from "./browser.ts";

import type { FeatureServiceImplementation } from "./featureServices.ts";
import type { FeatureOperation } from "./feature.ts";
import type { FeatureResult } from "./featureClient.ts";
import type {
  EnvironmentId,
  ExtensionSettingValue,
  ProjectId,
  ThreadId,
  ExtensionContextRecord,
} from "@t3tools/contracts";
import { freezeContextData } from "./composerContext.ts";
import type { ComposerContextCodec } from "./composerContext.ts";
export {
  defineComposerContextCodec,
  type ComposerContextCodec,
  type ComposerContextFailure,
  type ComposerContextPreparation,
  type ComposerContextValue,
} from "./composerContext.ts";
import type {
  ComposerUiRegistry,
  ComposerUiRegistrySnapshot,
  RegisteredUiComponent,
} from "./uiRegistry.ts";

export interface ComposerSnapshot {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
  readonly draftKey: string;
  readonly revision: number;
  readonly text: string;
  readonly attachmentCount: number;
  readonly canEdit: boolean;
  readonly canSubmit: boolean;
  readonly disabledReason: string | null;
  readonly isRunning: boolean;
  readonly extensionContexts?: ReadonlyArray<ExtensionContextRecord>;
}

export interface ComposerActions {
  readonly appendText: (text: string) => boolean | void;
  readonly replaceText: (text: string) => boolean | void;
  readonly requestSubmit: () => boolean | void;
  readonly addContext: (record: ExtensionContextRecord) => boolean | void;
  readonly removeContext: (contextId: string) => boolean | void;
}

export interface ComposerController {
  readonly getSnapshot: () => ComposerSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly actions: ComposerActions;
}

export interface ComposerIntent {
  readonly snapshot: ComposerSnapshot;
  readonly submissionTarget: "provider-turn" | "pending-user-input";
  readonly dispatchMode?: "auto" | "queue" | "steer" | "restart";
}

export type ComposerValidationResult =
  | { readonly decision: "allow" }
  | { readonly decision: "reject"; readonly message: string; readonly contributionId?: string };

export interface ComposerActionButtonProps {
  readonly children?: ReactNode;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly "aria-label"?: string;
  readonly "data-testid"?: string;
}

export interface ComposerSurfaceProps {
  readonly Original: ComponentType;
  readonly parts: typeof ComposerParts;
}

export interface PluginPageScope {
  readonly environmentId?: EnvironmentId;
  readonly projectId?: ProjectId;
  readonly threadId?: ThreadId;
}

export interface PluginPageSettings {
  readonly fields: ReadonlyArray<PluginSettingField>;
  readonly get: (fieldId: string) => {
    readonly value: ExtensionSettingValue | null;
    readonly source: "project" | "environment" | "default";
  } | null;
  readonly set: (fieldId: string, value: ExtensionSettingValue) => Promise<boolean>;
  readonly reset: (fieldId: string) => Promise<boolean>;
}

export interface PluginPageProps {
  readonly settings?: PluginPageSettings;
  readonly scope: PluginPageScope;
  readonly resultKey?: string;
  /** Opens another active view in this scope. Returns false after revocation or for unknown IDs. */
  readonly openPluginView: (qualifiedPageId: string) => Promise<boolean>;
}

export type PluginSearchResult = {
  readonly id: string;
  readonly title: string;
} & (
  | { readonly pageId: string; readonly destination?: never }
  | {
      readonly pageId?: never;
      readonly destination: { readonly pageId: string; readonly resultKey: string };
    }
);

export type PluginSearchQuery = <Input, Output, Error>(
  operation: FeatureOperation<Input, Output, Error>,
  input: Input,
) => Promise<FeatureResult<Output, Error>>;

export interface PluginSearchRequest {
  readonly query: string;
  readonly scope: PluginPageScope;
  readonly cursor?: string;
  readonly limit: number;
  readonly signal: AbortSignal;
  readonly invoke: PluginSearchQuery;
}

export interface PluginSearchPage {
  readonly results: ReadonlyArray<PluginSearchResult>;
  readonly nextCursor?: string;
}

export type PluginSearch = (request: PluginSearchRequest) => Promise<PluginSearchPage>;

export type UiContribution =
  | PullRequestCodeViewPlugin["contributions"][number]
  | {
      readonly localId: string;
      readonly kind: "search.source";
      readonly search: PluginSearch;
    }
  | {
      readonly localId: string;
      readonly kind: "navigation.page";
      readonly Component: ComponentType<PluginPageProps>;
    }
  | {
      readonly localId: string;
      readonly kind: "settings.page";
      readonly Component: ComponentType<PluginPageProps>;
    }
  | { readonly localId: string; readonly kind: "browser.navigation.deny" }
  | {
      readonly localId: string;
      readonly kind: "composer.context.codec";
      readonly codec: ComposerContextCodec;
    }
  | {
      readonly localId: string;
      readonly kind: "workspace.panel";
      readonly Component: ComponentType<WorkspacePanelProps>;
    }
  | {
      [K in "browser.toolbar" | "browser.menu" | "browser.panel"]: {
        readonly localId: string;
        readonly kind: K;
        readonly Component: ComponentType<BrowserSurfaceProps>;
      };
    }["browser.toolbar" | "browser.menu" | "browser.panel"]
  | {
      readonly localId: string;
      readonly kind: "toolbar" | "decorator" | "replacement" | "composer.editor";
      /** Export a function or class; wrap memo, lazy, or forwardRef exports in a function. */
      readonly Component: ComponentType<ComposerSurfaceProps>;
    }
  | {
      readonly localId: string;
      readonly kind: "composer.intent.validate";
      readonly validate: (intent: ComposerIntent) => ComposerValidationResult;
    };

export interface UiPlugin {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
  readonly target: "web";
  readonly contributions: ReadonlyArray<UiContribution>;
  readonly providedServices?: ReadonlyArray<FeatureServiceImplementation>;
  readonly activate?: (onCleanup: (cleanup: () => void) => void) => void;
}

export function createComposerController(
  initialSnapshot: ComposerSnapshot,
  actions: Pick<ComposerActions, "appendText" | "replaceText" | "requestSubmit"> &
    Partial<Pick<ComposerActions, "addContext" | "removeContext">>,
) {
  const freezeSnapshot = (value: ComposerSnapshot) =>
    Object.freeze({
      ...value,
      ...(value.extensionContexts
        ? { extensionContexts: freezeContextData(structuredClone(value.extensionContexts)) }
        : {}),
    });
  let sourceSnapshot = initialSnapshot;
  let snapshot = freezeSnapshot(initialSnapshot);
  let active = true;
  const listeners = new Set<() => void>();
  const controller: ComposerController = Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    actions: Object.freeze({
      appendText: (text: string) => active && actions.appendText(text),
      replaceText: (text: string) => active && actions.replaceText(text),
      requestSubmit: () => active && actions.requestSubmit(),
      addContext: (record: ExtensionContextRecord) =>
        active && (actions.addContext ? actions.addContext(record) : false),
      removeContext: (contextId: string) =>
        active && (actions.removeContext ? actions.removeContext(contextId) : false),
    }),
  });
  return Object.freeze({
    controller,
    publish: (next: ComposerSnapshot) => {
      if (next.environmentId !== snapshot.environmentId || next.draftKey !== snapshot.draftKey) {
        throw new Error("A composer controller cannot change its draft or environment.");
      }
      if (
        Object.keys(sourceSnapshot).length === Object.keys(next).length &&
        Object.keys(sourceSnapshot).every(
          (key) =>
            sourceSnapshot[key as keyof ComposerSnapshot] === next[key as keyof ComposerSnapshot],
        )
      )
        return;
      sourceSnapshot = next;
      snapshot = freezeSnapshot(next);
      for (const listener of listeners) listener();
    },
    resume: () => {
      active = true;
    },
    dispose: () => {
      active = false;
      listeners.clear();
    },
  });
}

const ComposerControllerContext = createContext<ComposerController | null>(null);

function ComposerControllerProvider(props: {
  readonly controller: ComposerController;
  readonly children?: ReactNode;
}) {
  return createElement(ComposerControllerContext, { value: props.controller }, props.children);
}

export function useComposerController() {
  const controller = useContext(ComposerControllerContext);
  if (controller === null)
    throw new Error("The composer controller is unavailable outside its host surface.");
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  return { controller, snapshot, actions: controller.actions };
}

interface ComposerFrame {
  readonly registry: ComposerUiRegistry;
  readonly snapshot: ComposerUiRegistrySnapshot;
  readonly steps: ReadonlyArray<RegisteredUiComponent>;
  readonly index: number;
  readonly controls: ReactNode;
  readonly editor: boolean;
  readonly ActionButton: ComponentType<ComposerActionButtonProps>;
  readonly onError: ((error: unknown, contributionId: string) => void) | undefined;
}

const ComposerFrameContext = createContext<ComposerFrame | null>(null);

function useComposerFrame() {
  const frame = useContext(ComposerFrameContext);
  if (frame === null) throw new Error("Composer parts require a host composition frame.");
  return frame;
}

function ComposerHostControls() {
  return useComposerFrame().controls;
}

function ComposerActionButton(props: ComposerActionButtonProps) {
  return createElement(useComposerFrame().ActionButton, props);
}

function EmptyOriginal() {
  return null;
}

function ComposerToolbar() {
  const frame = useComposerFrame();
  return createElement(
    Fragment,
    null,
    ...frame.snapshot.toolbar.map((entry) =>
      createElement(
        ComposerContributionBoundary,
        {
          key: entry.id,
          entry,
          frame,
          fallback: null,
        },
        createElement(entry.Component, { Original: EmptyOriginal, parts: ComposerParts }),
      ),
    ),
  );
}

export const ComposerParts = Object.freeze({
  Controls: ComposerHostControls,
  Toolbar: ComposerToolbar,
  ActionButton: ComposerActionButton,
});

function ComposerOriginal() {
  const frame = useComposerFrame();
  return createElement(ComposerStep, {
    frame: Object.freeze({ ...frame, index: frame.index + 1 }),
  });
}

interface ContributionBoundaryProps {
  readonly entry: RegisteredUiComponent;
  readonly frame: ComposerFrame;
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

class ComposerContributionBoundary extends Component<
  ContributionBoundaryProps,
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.frame.registry.reportRenderFailure(this.props.entry.id, error);
    this.props.frame.onError?.(error, this.props.entry.id);
  }
  override render() {
    return this.state.failed
      ? this.props.fallback
      : createElement(Suspense, { fallback: this.props.fallback }, this.props.children);
  }
}

function ComposerStep({ frame }: { readonly frame: ComposerFrame }): ReactNode {
  const entry = frame.steps[frame.index];
  const contents = entry
    ? createElement(
        ComposerContributionBoundary,
        {
          key: entry.id,
          entry,
          frame,
          fallback: createElement(ComposerOriginal),
        },
        createElement(entry.Component, { Original: ComposerOriginal, parts: ComposerParts }),
      )
    : createElement(
        Fragment,
        null,
        createElement(ComposerParts.Controls),
        frame.editor ? null : createElement(ComposerParts.Toolbar),
      );
  return createElement(ComposerFrameContext, { value: frame }, contents);
}

export function ComposerExtensionSurface(props: {
  readonly surface?: "footer" | "editor";
  readonly registry: ComposerUiRegistry;
  readonly controller: ComposerController;
  readonly children?: ReactNode;
  readonly ActionButton: ComponentType<ComposerActionButtonProps>;
  readonly onError?: (error: unknown, contributionId: string) => void;
}) {
  const snapshot = useSyncExternalStore(
    props.registry.subscribe,
    props.registry.getSnapshot,
    props.registry.getSnapshot,
  );
  const editor = props.surface === "editor";
  const steps = Object.freeze(
    editor
      ? snapshot.editor
        ? [snapshot.editor]
        : []
      : snapshot.replacement
        ? [...snapshot.decorators, snapshot.replacement]
        : [...snapshot.decorators],
  );
  if (steps.length === 0 && (editor || snapshot.toolbar.length === 0)) return props.children;
  const frame: ComposerFrame = Object.freeze({
    registry: props.registry,
    snapshot,
    steps,
    index: 0,
    controls: props.children,
    editor,
    ActionButton: props.ActionButton,
    onError: props.onError,
  });
  return createElement(
    ComposerControllerProvider,
    { controller: props.controller },
    createElement(ComposerStep, { frame }),
  );
}
