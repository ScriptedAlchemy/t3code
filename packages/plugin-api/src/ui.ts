import { UiCommandLease, type UiCommandContribution } from "./uiCommands.ts";
import type { ComposerPrepareContribution } from "./uiIntent.ts";
import type { SidebarCollectionContribution } from "./uiCollections.ts";
export {
  orderSidebarCollection,
  selectSidebarCollection,
  type SidebarCollectionContribution,
  type SidebarCollectionField,
  type SidebarCollectionInput,
  type SidebarCollectionPatch,
  type SidebarCollectionPolicy,
  type SidebarCollectionResult,
  type SidebarCollectionThread,
} from "./uiCollections.ts";
export type {
  ComposerIntentField,
  ComposerIntentPatch,
  ComposerPrepareContribution,
  ComposerPreparationResult,
} from "./uiIntent.ts";
export {
  createUiCommandRuntime,
  UiCommandProvider,
  useUiCommand,
  type UiCommandContribution,
  type UiCommandContext,
  type UiCommandSnapshot,
  type UiCommandInvocation,
  type UiCommandSource,
  type UiCommandRuntime,
  type UiCommandResult,
  type RegisteredUiCommand,
} from "./uiCommands.ts";
export { matchesUiCommandShortcut } from "./uiCommandMetadata.ts";
import type { PullRequestCodeViewPlugin } from "@t3tools/pr-review-plugin-api";
export type {
  PullRequestCodePathOptions,
  PullRequestCodePosition,
  PullRequestCodeRevealResult,
  PullRequestCodeViewProps,
  PullRequestRevisionFile,
  PullRequestFeatureContext,
} from "@t3tools/pr-review-plugin-api";
import {
  Component,
  Fragment,
  Suspense,
  createContext,
  createElement,
  useContext,
  useMemo,
  useSyncExternalStore,
  useLayoutEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";

import type { BrowserSurfaceProps } from "./browser.ts";
import {
  COMPOSER_LAYOUT_SLOTS,
  type ComposerLayoutSlot,
  type PluginSettingField,
} from "./uiMetadata.ts";
import type {
  OpenWorkspaceSource,
  PluginProjectNavigation,
  WorkspaceActionResult,
  WorkspacePanelProps,
} from "./workspace.ts";
import type { WorkspaceResource } from "./activity.ts";
import type { UiViewContribution } from "./uiViews.ts";
export {
  UiViewSurface,
  type UiViewData,
  type UiViewName,
  type UiViewProps,
  type UiViewScope,
  type UiViewProviderProps,
} from "./uiViews.ts";
export {
  WorkspacePanelSurface,
  useWorkspacePanels,
  type OpenWorkspaceSource,
  type WorkspaceSourceLocation,
  type WorkspaceSourceResult,
  type WorkspaceActionResult,
  type WorkspaceObservation,
  type WorkspaceResourceViewProps,
  type WorkspaceActionButtonProps,
  type WorkspaceLabels,
  type WorkspacePanelProps,
  type PluginProjectDestination,
  type PluginProjectNavigation,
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
  RuntimeMode,
  ModelSelection,
  ProviderInteractionMode,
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
  readonly canCancel?: boolean;
  readonly runId?: string | null;
  readonly runtimeMode?: RuntimeMode;
  readonly availableRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly interactionMode?: ProviderInteractionMode;
  readonly availableInteractionModes?: ReadonlyArray<ProviderInteractionMode>;
  readonly modelSelection?: ModelSelection;
  readonly availableModels?: ReadonlyArray<ComposerModelChoice>;
  readonly extensionContexts?: ReadonlyArray<ExtensionContextRecord>;
}

/** A model picker choice. The host resolves the selected model's provider options. */
export interface ComposerModelChoice {
  readonly instanceId: string;
  readonly model: string;
  readonly label?: string;
}

export interface ComposerActionOptions {
  /** Reject the action if the retained draft or active run has changed since this revision. */
  readonly expectedRevision?: number;
}

export interface ComposerSubmitOptions extends ComposerActionOptions {
  /** The host validates this choice and keeps ownership of the actual send operation. */
  readonly dispatchMode?: "auto" | "queue" | "steer" | "restart";
}

export interface ComposerActions {
  readonly appendText: (text: string, options?: ComposerActionOptions) => boolean | void;
  readonly replaceText: (text: string, options?: ComposerActionOptions) => boolean | void;
  readonly requestSubmit: (options?: ComposerSubmitOptions) => boolean | void;
  readonly requestCancel: (options?: ComposerActionOptions) => boolean | void;
  readonly requestRuntimeMode: (
    mode: RuntimeMode,
    options?: ComposerActionOptions,
  ) => boolean | void;
  readonly requestInteractionMode: (
    mode: ProviderInteractionMode,
    options?: ComposerActionOptions,
  ) => boolean | void;
  readonly requestModelSelection: (
    choice: ComposerModelChoice,
    options?: ComposerActionOptions,
  ) => boolean | void;
  readonly addContext: (
    record: ExtensionContextRecord,
    options?: ComposerActionOptions,
  ) => boolean | void;
  readonly removeContext: (contextId: string, options?: ComposerActionOptions) => boolean | void;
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
  /** Opaque identity for public presentation state across project remounts in one
   * mounted page. Never use it to retain scoped data, clients or permissions. */
  readonly pageInstance?: object;
  readonly projectNavigation?: PluginProjectNavigation;
  readonly settings?: PluginPageSettings;
  readonly scope: PluginPageScope;
  readonly resultKey?: string;
  /** Opens another active view in this scope. Returns false after revocation or for unknown IDs. */
  readonly openPluginView: (qualifiedPageId: string) => Promise<boolean>;
  /** Present for project pages whose active release can read project execution evidence. */
  readonly actions?: {
    readonly openSource?: OpenWorkspaceSource;
    /** Opens the canonical pending request after current host scope and permission checks. */
    readonly openRuntimeRequest: (
      resource: Extract<WorkspaceResource, { kind: "runtime-request" }> & {
        readonly projectId?: string;
      },
    ) => Promise<WorkspaceActionResult>;
  };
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
  | UiViewContribution
  | UiCommandContribution
  | ComposerPrepareContribution
  | SidebarCollectionContribution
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
      /** Keep the active panel visible across server threads in this environment. */
      readonly followActiveThread?: true;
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
      readonly kind:
        | "toolbar"
        | "decorator"
        | "replacement"
        | "composer.editor"
        | "composer.layout";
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
    Partial<
      Pick<
        ComposerActions,
        | "addContext"
        | "removeContext"
        | "requestCancel"
        | "requestRuntimeMode"
        | "requestInteractionMode"
        | "requestModelSelection"
      >
    >,
) {
  const freezeSnapshot = (value: ComposerSnapshot) =>
    Object.freeze({
      ...value,
      ...(value.availableRuntimeModes
        ? { availableRuntimeModes: Object.freeze([...value.availableRuntimeModes]) }
        : {}),
      ...(value.availableInteractionModes
        ? { availableInteractionModes: Object.freeze([...value.availableInteractionModes]) }
        : {}),
      ...(value.modelSelection
        ? { modelSelection: freezeContextData(structuredClone(value.modelSelection)) }
        : {}),
      ...(value.availableModels
        ? { availableModels: freezeContextData(structuredClone(value.availableModels)) }
        : {}),
      ...(value.extensionContexts
        ? { extensionContexts: freezeContextData(structuredClone(value.extensionContexts)) }
        : {}),
    });
  let sourceSnapshot = initialSnapshot;
  let snapshot = freezeSnapshot(initialSnapshot);
  let active = true;
  const listeners = new Set<() => void>();
  const isCurrent = (options?: ComposerActionOptions) =>
    active &&
    (options?.expectedRevision === undefined || options.expectedRevision === snapshot.revision);
  const controller: ComposerController = Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    actions: Object.freeze({
      appendText: (text: string, options?: ComposerActionOptions) =>
        isCurrent(options) && actions.appendText(text, options),
      replaceText: (text: string, options?: ComposerActionOptions) =>
        isCurrent(options) && actions.replaceText(text, options),
      requestSubmit: (options?: ComposerSubmitOptions) =>
        isCurrent(options) && actions.requestSubmit(options),
      requestCancel: (options?: ComposerActionOptions) =>
        isCurrent(options) && (actions.requestCancel ? actions.requestCancel(options) : false),
      requestRuntimeMode: (mode: RuntimeMode, options?: ComposerActionOptions) =>
        isCurrent(options) &&
        (actions.requestRuntimeMode ? actions.requestRuntimeMode(mode, options) : false),
      requestInteractionMode: (mode: ProviderInteractionMode, options?: ComposerActionOptions) =>
        isCurrent(options) &&
        (actions.requestInteractionMode ? actions.requestInteractionMode(mode, options) : false),
      requestModelSelection: (choice: ComposerModelChoice, options?: ComposerActionOptions) =>
        isCurrent(options) &&
        (actions.requestModelSelection ? actions.requestModelSelection(choice, options) : false),
      addContext: (record: ExtensionContextRecord, options?: ComposerActionOptions) =>
        isCurrent(options) && (actions.addContext ? actions.addContext(record, options) : false),
      removeContext: (contextId: string, options?: ComposerActionOptions) =>
        isCurrent(options) &&
        (actions.removeContext ? actions.removeContext(contextId, options) : false),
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

export function ComposerControllerProvider(props: {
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
  readonly controller: ComposerController | null;
  readonly snapshot: ComposerUiRegistrySnapshot;
  readonly steps: ReadonlyArray<RegisteredUiComponent>;
  readonly index: number;
  readonly controls: ReactNode;
  readonly editor: boolean;
  readonly layout?: boolean;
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
  const frame = useComposerFrame();
  if (frame.layout) throw new Error("A full composer layout must use its named host parts.");
  return frame.controls;
}

function ComposerActionButton(props: ComposerActionButtonProps) {
  return createElement(useComposerFrame().ActionButton, props);
}

function EmptyOriginal() {
  return null;
}

function ComposerToolbar() {
  const frame = useComposerFrame();
  if (frame.layout) return createElement(ComposerLayoutPart, { name: "toolbar" });
  return createElement(
    Fragment,
    null,
    ...frame.snapshot.toolbar.map((entry) =>
      createElement(
        ComposerContributionBoundary,
        {
          key: `${entry.id}:${entry.instanceId}`,
          entry,
          frame,
          fallback: null,
        },
        createElement(ComposerContribution, { entry, frame, Original: EmptyOriginal }),
      ),
    ),
  );
}

export type ComposerHostParts = Readonly<Record<ComposerLayoutSlot, ReactNode>>;

function createComposerLayoutTracker() {
  const mounted = new Map<ComposerLayoutSlot, Set<symbol>>();
  const listeners = new Set<() => void>();
  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      for (const listener of listeners) listener();
    });
  };
  return {
    acquire: (name: ComposerLayoutSlot, identity: symbol) => {
      const instances = mounted.get(name) ?? new Set<symbol>();
      mounted.set(name, instances);
      instances.add(identity);
      schedule();
      return () => {
        instances.delete(identity);
        schedule();
      };
    },
    invalid: () => COMPOSER_LAYOUT_SLOTS.filter((name) => mounted.get(name)?.size !== 1),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

interface ComposerLayoutFrame {
  readonly parts: ComposerHostParts;
  readonly tracker: ReturnType<typeof createComposerLayoutTracker>;
}
const ComposerLayoutContext = createContext<ComposerLayoutFrame | null>(null);

function ComposerLayoutPart({ name }: { readonly name: ComposerLayoutSlot }) {
  const frame = useContext(ComposerLayoutContext);
  if (frame === null) throw new Error("This composer part requires a host layout.");
  const [identity] = useState(() => Symbol(name));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each committed host part owns a registry lease until it unmounts
  useLayoutEffect(() => frame.tracker.acquire(name, identity), [frame.tracker, name, identity]);
  return frame.parts[name];
}
function ComposerHostEditor() {
  return createElement(ComposerLayoutPart, { name: "editor" });
}
function ComposerHostAttachments() {
  return createElement(ComposerLayoutPart, { name: "attachments" });
}
function ComposerHostContextItems() {
  return createElement(ComposerLayoutPart, { name: "context-items" });
}
function ComposerHostModelControls() {
  return createElement(ComposerLayoutPart, { name: "model-controls" });
}
function ComposerHostSubmitControls() {
  return createElement(ComposerLayoutPart, { name: "submit-controls" });
}
function ComposerHostFooter() {
  return createElement(ComposerLayoutPart, { name: "footer" });
}

export const ComposerParts = Object.freeze({
  Editor: ComposerHostEditor,
  Attachments: ComposerHostAttachments,
  ContextItems: ComposerHostContextItems,
  ModelControls: ComposerHostModelControls,
  SubmitControls: ComposerHostSubmitControls,
  Footer: ComposerHostFooter,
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

function createComposerContributionLease(
  registry: ComposerUiRegistry,
  controller: ComposerController | null,
  id: string,
  instanceId: number,
) {
  let abort = new AbortController();
  const isCurrent = () => {
    if (abort.signal.aborted) return false;
    const { toolbar, decorators, replacement, editor, layout } = registry.getSnapshot();
    const matches = (entry: RegisteredUiComponent | null) =>
      entry?.id === id && entry.instanceId === instanceId;
    return (
      matches(replacement) ||
      matches(editor) ||
      matches(layout) ||
      toolbar.some(matches) ||
      decorators.some(matches)
    );
  };
  const guard =
    <Args extends unknown[]>(action: (...args: Args) => boolean | void) =>
    (...args: Args) =>
      isCurrent() && action(...args);
  const actions = controller?.actions;
  const scoped: ComposerController | null =
    controller && actions
      ? Object.freeze({
          getSnapshot: controller.getSnapshot,
          subscribe: controller.subscribe,
          actions: Object.freeze({
            appendText: guard(actions.appendText),
            replaceText: guard(actions.replaceText),
            requestSubmit: guard(actions.requestSubmit),
            requestCancel: guard(actions.requestCancel),
            requestRuntimeMode: guard(actions.requestRuntimeMode),
            requestInteractionMode: guard(actions.requestInteractionMode),
            requestModelSelection: guard(actions.requestModelSelection),
            addContext: guard(actions.addContext),
            removeContext: guard(actions.removeContext),
          }),
        })
      : null;
  return {
    controller: scoped,
    commandLease: { isCurrent, getSignal: () => abort.signal },
    resume: () => {
      if (abort.signal.aborted) abort = new AbortController();
    },
    dispose: () => {
      abort.abort();
    },
  };
}

function ComposerContribution({
  entry: { id, instanceId, Component },
  frame: { registry, controller },
  Original,
}: {
  readonly entry: RegisteredUiComponent;
  readonly frame: ComposerFrame;
  readonly Original: ComponentType;
}) {
  const lease = useMemo(
    () => createComposerContributionLease(registry, controller, id, instanceId),
    [registry, controller, id, instanceId],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes this contribution's actions when its mounted surface is removed
  useLayoutEffect(() => {
    lease.resume();
    return lease.dispose;
  }, [lease]);
  const content = createElement(Component, { Original, parts: ComposerParts });
  return createElement(
    UiCommandLease,
    { value: lease.commandLease },
    lease.controller
      ? createElement(ComposerControllerProvider, { controller: lease.controller }, content)
      : content,
  );
}

function ComposerStep({ frame }: { readonly frame: ComposerFrame }): ReactNode {
  const entry = frame.steps[frame.index];
  const contents = entry
    ? createElement(
        ComposerContributionBoundary,
        {
          key: `${entry.id}:${entry.instanceId}`,
          entry,
          frame,
          fallback: createElement(ComposerOriginal),
        },
        createElement(ComposerContribution, { entry, frame, Original: ComposerOriginal }),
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
    controller: props.controller,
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

function ComposerLayoutConformance({
  frame,
  entry,
  registry,
  onError,
}: {
  readonly frame: ComposerLayoutFrame;
  readonly entry: RegisteredUiComponent;
  readonly registry: ComposerUiRegistry;
  readonly onError: ((error: unknown, contributionId: string) => void) | undefined;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- monitors committed part leases, including local conditional changes and Suspense cleanup
  useLayoutEffect(() => {
    const validate = () => {
      const invalid = frame.tracker.invalid();
      if (invalid.length === 0) return;
      const error = new Error(
        `Composer layout must mount each host part once: ${invalid.join(", ")}.`,
      );
      registry.reportRenderFailure(entry.id, error);
      onError?.(error, entry.id);
    };
    validate();
    return frame.tracker.subscribe(validate);
  }, [frame.tracker, entry, registry, onError]);
  return null;
}

export function ComposerLayoutSurface(props: {
  readonly registry: ComposerUiRegistry;
  readonly parts: ComposerHostParts;
  readonly ActionButton: ComponentType<ComposerActionButtonProps>;
  readonly disabled?: boolean;
  readonly children?: ReactNode;
  readonly onError?: (error: unknown, contributionId: string) => void;
}) {
  const controller = useContext(ComposerControllerContext);
  const snapshot = useSyncExternalStore(
    props.registry.subscribe,
    props.registry.getSnapshot,
    props.registry.getSnapshot,
  );
  const [tracker] = useState(createComposerLayoutTracker);
  const entry = props.disabled ? null : snapshot.layout;
  if (!entry) return props.children;
  const layoutFrame = { parts: props.parts, tracker };
  const frame: ComposerFrame = {
    registry: props.registry,
    controller,
    snapshot,
    steps: [],
    index: 0,
    controls: props.children,
    editor: false,
    layout: true,
    ActionButton: props.ActionButton,
    onError: props.onError,
  };
  return createElement(
    ComposerContributionBoundary,
    { key: `${entry.id}:${entry.instanceId}`, entry, frame, fallback: props.children },
    createElement(
      ComposerFrameContext,
      { value: frame },
      createElement(
        ComposerLayoutContext,
        { value: layoutFrame },
        createElement(ComposerContribution, { entry, frame, Original: ComposerLayoutOriginal }),
        createElement(ComposerLayoutConformance, {
          frame: layoutFrame,
          entry,
          registry: props.registry,
          onError: props.onError,
        }),
      ),
    ),
  );
}

function ComposerLayoutOriginal() {
  return createElement(
    Fragment,
    null,
    createElement(ComposerParts.ContextItems),
    createElement(ComposerParts.Attachments),
    createElement(ComposerParts.Editor),
    createElement(ComposerParts.Toolbar),
    createElement(ComposerParts.ModelControls),
    createElement(ComposerParts.SubmitControls),
    createElement(ComposerParts.Footer),
  );
}
