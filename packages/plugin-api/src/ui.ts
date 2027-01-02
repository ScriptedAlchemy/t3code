import { COMPOSER_LAYOUT_SLOTS, type ComposerLayoutSlot } from "./uiMetadata.ts";
import type { ComposerPrepareContribution } from "./uiIntent.ts";
export type { ComposerIntentPatch, ComposerPrepareContribution } from "./uiIntent.ts";
export type { ComposerIntentField, ComposerLayoutSlot } from "./uiMetadata.ts";
import type { PullRequestCodeViewPlugin } from "@t3tools/pr-review-plugin-api";
export type {
  PullRequestCodePathOptions,
  PullRequestCodePosition,
  PullRequestCodeRevealResult,
  PullRequestCodeViewProps,
  PullRequestRevisionFile,
  PullRequestFeatureContext,
  PullRequestRead,
} from "@t3tools/pr-review-plugin-api";
import {
  Component,
  Fragment,
  Suspense,
  createContext,
  createElement,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  useLayoutEffect as useComposerLayoutEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";

import type {
  ComposerUiRegistry,
  ComposerUiRegistrySnapshot,
  RegisteredUiComponent,
} from "./uiRegistry.ts";
import type { FeatureServiceImplementation } from "./featureServices.ts";
import type { WorkspaceResource } from "./activity.ts";
import type { FeatureOperation } from "./feature.ts";
import type { FeatureResult } from "./featureClient.ts";
import type { BrowserSurfaceProps } from "./browser.ts";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import type { ExtensionSettingValue } from "@t3tools/contracts/settings";
import type { ComposerDraftHistory } from "./uiDrafts.ts";
export type {
  ComposerDraftHistory,
  DraftStep,
  DraftVersion,
  RewindCopyKey,
  RewindCopyStore,
  ShownDraft,
} from "./uiDrafts.ts";
import type { ComposerContextCodec } from "./uiComposerContext.ts";
import {
  EMPTY_COMPOSER_THREAD,
  sameComposerThread,
  type ComposerThreadActions,
  type ComposerThreadSnapshot,
  type ComposerTurnRequest,
} from "./uiComposerThread.ts";
export type {
  ComposerContextWindow,
  ComposerProposedPlan,
  ComposerThreadActions,
  ComposerThreadHost,
  ComposerThreadSnapshot,
  ComposerTurnRequest,
} from "./uiComposerThread.ts";
import type { SidebarCollectionContribution } from "./uiCollections.ts";
import type { UiCommandContribution } from "./uiCommands.ts";
import type { PluginSettingField } from "./uiMetadata.ts";
import type { UiViewContribution } from "./uiViews.ts";
export {
  BrowserExtensionSurface,
  BrowserParts,
  createBrowserController,
  observeBrowserTarget,
  useBrowserController,
  type BrowserActionButtonProps,
  type BrowserActionRefusal,
  type BrowserActionResult,
  type BrowserActions,
  type BrowserContributionScope,
  type BrowserController,
  type BrowserSnapshot,
  type BrowserSurfaceProps,
  type BrowserTarget,
  type BrowserTargetObservation,
} from "./browser.ts";
export {
  isUiCommandAvailable,
  matchesUiCommandShortcut,
  runUiCommand,
  uiCommandSnapshot,
  type UiCommandContribution,
  type UiCommandDeclaration,
  type UiCommandInvocation,
  type UiCommandResult,
  type UiCommandSnapshot,
} from "./uiCommands.ts";
export {
  orderSidebarCollection,
  selectSidebarCollection,
  type SidebarCollectionContribution,
  type SidebarCollectionInput,
  type SidebarCollectionPatch,
  type SidebarCollectionPolicy,
  type SidebarCollectionResult,
  type SidebarCollectionThread,
} from "./uiCollections.ts";
export type { PluginSettingField, UiCommandShortcut } from "./uiMetadata.ts";
export {
  defineComposerContextCodec,
  type ComposerContextCodec,
  type ComposerContextScope,
  type ComposerContextValue,
} from "./uiComposerContext.ts";
export {
  UiViewPreferencesProvider,
  UiViewSurface,
  useUiViewArrangement,
  type UiViewArrangement,
  type UiViewPreferences,
  type UiViewPreferencesSource,
  type UiViewCompositionProps,
  type UiViewContribution,
  type UiViewData,
  type UiViewIdentity,
  type UiViewName,
  type UiViewOriginalProps,
  type UiViewProps,
  type UiViewScope,
} from "./uiViews.ts";
import type {
  OpenWorkspaceSource,
  PluginProjectNavigation,
  WorkspaceActionResult,
  WorkspacePanelProps,
} from "./workspace.ts";
export {
  WorkspacePanelSurface,
  useWorkspacePanels,
  type OpenWorkspaceSource,
  type PluginProjectDestination,
  type PluginProjectNavigation,
  type WorkspaceSourceLocation,
  type WorkspaceSourceResult,
  type WorkspaceActionResult,
  type StartWorkspaceTurn,
  type WorkspaceTurnResult,
  type WorkspaceObservation,
  type WorkspaceResourceViewProps,
  type WorkspaceActionButtonProps,
  type WorkspaceLabels,
  type WorkspacePanelProps,
} from "./workspace.ts";
import type { ScreenViewProps } from "./screenView.ts";
export type {
  ScreenViewHand,
  ScreenViewProps,
  ScreenViewStay,
  ScreenViewThread,
  ScreenViewThreadTools,
} from "./screenView.ts";
export {
  PluginHostProvider,
  PluginSwitch,
  PluginGenerationModelPicker,
  type PluginSwitchProps,
  type PluginGenerationModelPickerProps,
  type PluginHostControls,
  usePluginActions,
  usePluginPresentation,
  usePluginProjectNavigation,
  usePluginScope,
  type PluginActions,
  type PluginHostSurface,
} from "./uiHost.ts";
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

export interface ComposerModelChoice {
  readonly instanceId: string;
  readonly model: string;
}

export interface ComposerAvailableModel extends ComposerModelChoice {
  readonly label: string;
}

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
  readonly interactionMode: ProviderInteractionMode;
  /** Null without an available provider, or while the draft sends to several models. */
  readonly modelSelection: ComposerModelChoice | null;
  /** The models `requestModelSelection` can choose for this draft. */
  readonly availableModels: ReadonlyArray<ComposerAvailableModel>;
}

export interface ComposerActionOptions {
  /** Refuses the action unless this is still the current snapshot's `revision`. */
  readonly expectedRevision?: number;
}

export interface ComposerActions extends ComposerThreadActions {
  /** Older hosts ignore the expectedRevision option. */
  readonly supportsExpectedRevision?: boolean;
  readonly appendText: (text: string, options?: ComposerActionOptions) => boolean | void;
  readonly replaceText: (text: string, options?: ComposerActionOptions) => boolean | void;
  /** Refused until the snapshot shows every mode and model choice already accepted. */
  readonly requestSubmit: (options?: ComposerActionOptions) => boolean | void;
  /** Both choices are refused while a message waits to send or is being sent. */
  readonly requestInteractionMode: (
    mode: ProviderInteractionMode,
    options?: ComposerActionOptions,
  ) => boolean | void;
  readonly requestModelSelection: (
    choice: ComposerModelChoice,
    options?: ComposerActionOptions,
  ) => boolean | void;
}

export interface ComposerController {
  readonly getSnapshot: () => ComposerSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly thread: {
    readonly getSnapshot: () => ComposerThreadSnapshot;
    readonly subscribe: (listener: () => void) => () => void;
  };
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
  /** The language of the host's own text. */
  readonly locale: string;
}

export type UiContribution =
  | ComposerPrepareContribution
  | {
      readonly kind: "composer.layout";
      readonly localId: string;
      readonly Component: ComponentType<ComposerSurfaceProps>;
    }
  | PullRequestCodeViewPlugin["contributions"][number]
  | UiViewContribution
  | UiCommandContribution
  | SidebarCollectionContribution
  | {
      readonly localId: string;
      readonly kind: "settings.page";
      /** Receives `settings` for the fields its declaration names. */
      readonly Component: ComponentType<PluginPageProps>;
    }
  | {
      readonly localId: string;
      readonly kind: "search.source";
      readonly search: PluginSearch;
    }
  | {
      readonly localId: string;
      readonly kind: "composer.drafts";
      readonly history: ComposerDraftHistory;
    }
  | {
      readonly localId: string;
      readonly kind: "composer.context.codec";
      readonly codec: ComposerContextCodec;
    }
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
    }
  | {
      readonly localId: string;
      readonly kind: "navigation.page";
      /** Keep the page mounted when only its project changes. The host revokes the previous
       * project's client first, then passes the new scope, client and navigation in one update.
       * Drop everything read from the previous project when `scope.projectId` changes. */
      readonly retainAcrossProjects?: true;
      readonly Component: ComponentType<PluginPageProps>;
    }
  /** Rules are read from the release declaration; the remote only acknowledges the entry. */
  | { readonly localId: string; readonly kind: "browser.navigation.deny" }
  | {
      [K in "browser.toolbar" | "browser.menu" | "browser.panel"]: {
        readonly localId: string;
        readonly kind: K;
        readonly Component: ComponentType<BrowserSurfaceProps>;
      };
    }["browser.toolbar" | "browser.menu" | "browser.panel"]
  | {
      readonly localId: string;
      readonly kind: "workspace.panel";
      /** Keep the active panel visible across server threads in this environment. */
      readonly followActiveThread?: true;
      readonly Component: ComponentType<WorkspacePanelProps>;
    };

/** Every field is optional: a page without a project scope is environment-wide or global. */
export interface PluginPageScope {
  readonly environmentId?: string;
  readonly projectId?: string;
  readonly threadId?: string;
}

export interface PluginSettingState {
  readonly value: ExtensionSettingValue | null;
  readonly source: "project" | "environment" | "default";
}

/** Declared fields of a settings page, saved on the selected environment or project. */
export interface PluginPageSettings {
  readonly fields: ReadonlyArray<PluginSettingField>;
  /** Null when the field is undeclared or the page has no single writable target. */
  readonly get: (fieldId: string) => PluginSettingState | null;
  /** Resolves false when the value, target or permission was refused. */
  readonly set: (fieldId: string, value: ExtensionSettingValue) => Promise<boolean>;
  readonly reset: (fieldId: string) => Promise<boolean>;
}

export interface PluginPageProps {
  /** Present only on settings pages. */
  readonly settings?: PluginPageSettings;
  /** Opaque identity for presentation state across project remounts in one mounted page.
   * Never use it to retain scoped data, clients or permissions. */
  readonly pageInstance?: object;
  /** Opaque identity shared by this release's panels and pages in one window and environment, for
   * handing over a renderer already cleared of scoped data. Replaced when the session, permissions
   * or release change. Never use it to retain scoped data, clients or permissions. */
  readonly presentation?: object;
  readonly projectNavigation?: PluginProjectNavigation;
  readonly scope: PluginPageScope;
  /** Opaque key from a search result destination. Validate it before reading anything. */
  readonly resultKey?: string;
  /** Opens another active page of this release in this scope. False after revocation or for unknown IDs. */
  readonly openPluginView: (qualifiedPageId: string) => Promise<boolean>;
  /** Present for project pages with `orchestration:read` on a server running this release. */
  readonly actions?: {
    readonly openSource?: OpenWorkspaceSource;
    /** Opens the canonical pending request after current host scope and permission checks. */
    readonly openRuntimeRequest: (
      resource: Extract<WorkspaceResource, { kind: "runtime-request" }>,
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

/** Invokes a read operation of the searching release in the request scope. */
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
  /** Plain text of up to 200 characters, such as what a search needs before it can find anything.
   * Shown only when the whole palette has no matches. It is never a result, so Enter ignores it.
   * Hosts without support ignore this field. */
  readonly emptyMessage?: string;
}

export type PluginSearch = (request: PluginSearchRequest) => Promise<PluginSearchPage>;

export interface UiScreenView {
  /** Export a function or class; wrap memo, lazy, or forwardRef exports in a function. */
  readonly Component: ComponentType<ScreenViewProps>;
}

export interface UiPlugin {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
  readonly target: "web";
  readonly contributions: ReadonlyArray<UiContribution>;
  /** The live view of each screen declared with `view: true`, by the screen's local ID. */
  readonly views?: Readonly<Record<string, UiScreenView>>;
  /** Web services this release declares in `providedServices`. */
  readonly providedServices?: ReadonlyArray<FeatureServiceImplementation>;
  readonly activate?: (onCleanup: (cleanup: () => void) => void) => void;
}

/** A host without thread actions refuses them. */
type ComposerHostActions = Omit<ComposerActions, keyof ComposerThreadActions> &
  Partial<ComposerThreadActions>;

export function createComposerController(
  initialSnapshot: ComposerSnapshot,
  actions: ComposerHostActions,
  committedRevision?: () => number,
  initialThread: ComposerThreadSnapshot = EMPTY_COMPOSER_THREAD,
) {
  let snapshot = Object.freeze({ ...initialSnapshot });
  let thread = initialThread;
  const threadListeners = new Set<() => void>();
  let active = true;
  const listeners = new Set<() => void>();
  const isCurrent = (options?: ComposerActionOptions) =>
    active &&
    (!committedRevision || committedRevision() === snapshot.revision) &&
    (options?.expectedRevision === undefined || options.expectedRevision === snapshot.revision);
  const controller: ComposerController = Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    thread: Object.freeze({
      getSnapshot: () => thread,
      subscribe: (listener: () => void) => {
        threadListeners.add(listener);
        return () => {
          threadListeners.delete(listener);
        };
      },
    }),
    actions: Object.freeze({
      requestCompact: () => active && actions.requestCompact?.() === true,
      startTurn: async (request: ComposerTurnRequest) =>
        active && (await actions.startTurn?.(request)) === true,
      supportsExpectedRevision: true,
      appendText: (text: string, options?: ComposerActionOptions) =>
        isCurrent(options) && actions.appendText(text),
      replaceText: (text: string, options?: ComposerActionOptions) =>
        isCurrent(options) && actions.replaceText(text),
      requestSubmit: (options?: ComposerActionOptions) =>
        isCurrent(options) && actions.requestSubmit(),
      requestInteractionMode: (mode: ProviderInteractionMode, options?: ComposerActionOptions) =>
        isCurrent(options) && actions.requestInteractionMode(mode),
      requestModelSelection: (choice: ComposerModelChoice, options?: ComposerActionOptions) =>
        isCurrent(options) && actions.requestModelSelection(choice),
    }),
  });
  return Object.freeze({
    controller,
    publish: (next: ComposerSnapshot) => {
      if (next.environmentId !== snapshot.environmentId || next.draftKey !== snapshot.draftKey) {
        throw new Error("A composer controller cannot change its draft or environment.");
      }
      if (
        Object.keys(snapshot).every(
          (key) => snapshot[key as keyof ComposerSnapshot] === next[key as keyof ComposerSnapshot],
        )
      )
        return;
      snapshot = Object.freeze({ ...next });
      for (const listener of listeners) listener();
    },
    publishThread: (next: ComposerThreadSnapshot) => {
      if (sameComposerThread(thread, next)) return;
      thread = next;
      for (const listener of threadListeners) listener();
    },
    resume: () => {
      active = true;
    },
    dispose: () => {
      active = false;
      listeners.clear();
      threadListeners.clear();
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

/** Renders again only when the thread's facts change, not on each edit of the draft. */
export function useComposerThread(): ComposerThreadSnapshot {
  const controller = useContext(ComposerControllerContext);
  if (controller === null)
    throw new Error("The composer thread is unavailable outside its host surface.");
  const { subscribe, getSnapshot } = controller.thread;
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

type RenderComposerContribution = (entry: RegisteredUiComponent, children: ReactNode) => ReactNode;

interface ComposerFrame {
  readonly renderContribution: RenderComposerContribution | undefined;
  readonly registry: ComposerUiRegistry;
  readonly controller: ComposerController;
  readonly snapshot: ComposerUiRegistrySnapshot;
  readonly steps: ReadonlyArray<RegisteredUiComponent>;
  readonly index: number;
  readonly controls: ReactNode;
  readonly editor: boolean;
  readonly ActionButton: ComponentType<ComposerActionButtonProps>;
  readonly locale: string;
  readonly onError: ((error: unknown, contributionId: string) => void) | undefined;
}

const ComposerFrameContext = createContext<ComposerFrame | null>(null);

function useComposerFrame() {
  const frame = useContext(ComposerFrameContext);
  if (frame === null) throw new Error("Composer parts require a host composition frame.");
  return frame;
}

// Host controls can render inside a contribution's leased context through `Original` or
// `parts.Controls`. They are host-owned, so they get the host controller back.
function ComposerHostControls() {
  const { controller, controls } = useComposerFrame();
  return createElement(ComposerControllerProvider, { controller }, controls);
}

// The host button gets the host controller. Plugin subtrees keep their own lease, while
// primitive children stay available to the host for uses like deriving a tooltip.
function ComposerActionButton(props: ComposerActionButtonProps) {
  const { controller, ActionButton } = useComposerFrame();
  const contribution = useContext(ComposerControllerContext);
  const { children } = props;
  const button =
    typeof children === "object" && children !== null
      ? {
          ...props,
          children: createElement(ComposerControllerContext, { value: contribution }, children),
        }
      : props;
  return createElement(
    ComposerControllerProvider,
    { controller },
    createElement(ActionButton, button),
  );
}

function EmptyOriginal() {
  return null;
}

function ComposerToolbar() {
  const layout = useContext(ComposerLayoutContext);
  const frame = useComposerFrame();
  if (layout) return createElement(ComposerLayoutPart, { name: "toolbar" });
  if (frame.editor) return null;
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

function createLayoutTracker() {
  const counts = new Map<ComposerLayoutSlot, number>();
  const listeners = new Set<() => void>();
  let queued = false;
  function change(name: ComposerLayoutSlot, delta: number) {
    counts.set(name, (counts.get(name) ?? 0) + delta);
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      for (const listener of listeners) listener();
    });
  }
  return {
    mount(name: ComposerLayoutSlot) {
      change(name, 1);
      return () => change(name, -1);
    },
    invalid: () => COMPOSER_LAYOUT_SLOTS.filter((name) => counts.get(name) !== 1),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const ComposerLayoutContext = createContext<{
  readonly parts: ComposerHostParts;
  readonly tracker: ReturnType<typeof createLayoutTracker>;
} | null>(null);

function ComposerLayoutPart({ name }: { readonly name: ComposerLayoutSlot }) {
  const layout = useContext(ComposerLayoutContext);
  if (layout === null) throw new Error("This part requires a composer layout.");
  const { parts, tracker } = layout;
  useComposerLayoutEffect(() => tracker.mount(name), [tracker, name]);
  return createElement(ComposerLayoutContext, { value: null }, parts[name]);
}

export const ComposerParts = Object.freeze({
  Editor: () => createElement(ComposerLayoutPart, { name: "editor" }),
  Attachments: () => createElement(ComposerLayoutPart, { name: "attachments" }),
  ContextItems: () => createElement(ComposerLayoutPart, { name: "context-items" }),
  ModelControls: () => createElement(ComposerLayoutPart, { name: "model-controls" }),
  SubmitControls: () => createElement(ComposerLayoutPart, { name: "submit-controls" }),
  Footer: () => createElement(ComposerLayoutPart, { name: "footer" }),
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

/**
 * Each mounted contribution gets its own view of the host composer. Its actions stop working
 * once that registration is gone or the contribution unmounts, even if the plugin kept them,
 * while the host and other contributions keep theirs.
 */
function createComposerContributionLease(
  registry: ComposerUiRegistry,
  controller: ComposerController,
  id: string,
  instanceId: number,
) {
  // A suspended render can expose actions and be discarded without ever running cleanup.
  let active = false;
  const matches = (entry: RegisteredUiComponent | null) =>
    entry?.id === id && entry.instanceId === instanceId;
  const isCurrent = () => {
    if (!active) return false;
    const { toolbar, decorators, replacement, editor } = registry.getSnapshot();
    return (
      matches(replacement) || matches(editor) || toolbar.some(matches) || decorators.some(matches)
    );
  };
  const guard =
    <Args extends unknown[]>(action: (...args: Args) => boolean | void) =>
    (...args: Args) =>
      isCurrent() ? action(...args) : false;
  const { actions } = controller;
  return {
    controller: Object.freeze({
      getSnapshot: controller.getSnapshot,
      subscribe: controller.subscribe,
      thread: controller.thread,
      actions: Object.freeze({
        requestCompact: () => isCurrent() && actions.requestCompact(),
        startTurn: async (request: ComposerTurnRequest) =>
          isCurrent() && (await actions.startTurn(request)),
        supportsExpectedRevision: actions.supportsExpectedRevision === true,
        appendText: guard(actions.appendText),
        replaceText: guard(actions.replaceText),
        requestSubmit: guard(actions.requestSubmit),
        requestInteractionMode: guard(actions.requestInteractionMode),
        requestModelSelection: guard(actions.requestModelSelection),
      }),
    }) satisfies ComposerController,
    resume: () => {
      active = true;
    },
    revoke: () => {
      active = false;
    },
  };
}

function ComposerContribution({
  entry,
  frame: { registry, controller, renderContribution, locale },
  Original,
}: {
  readonly entry: RegisteredUiComponent;
  readonly frame: ComposerFrame;
  readonly Original: ComponentType;
}) {
  const { id, instanceId, Component } = entry;
  const lease = useMemo(
    () => createComposerContributionLease(registry, controller, id, instanceId),
    [registry, controller, id, instanceId],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes this contribution's composer actions when its mounted surface is removed
  useLayoutEffect(() => {
    lease.resume();
    return lease.revoke;
  }, [lease]);
  const child = createElement(Component, { Original, parts: ComposerParts, locale });
  return createElement(
    ComposerControllerProvider,
    { controller: lease.controller },
    renderContribution ? renderContribution(entry, child) : child,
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
        createElement(ComposerParts.Toolbar),
      );
  return createElement(ComposerFrameContext, { value: frame }, contents);
}

export function ComposerExtensionSurface(props: {
  readonly renderContribution?: RenderComposerContribution;
  readonly surface?: "footer" | "editor";
  readonly registry: ComposerUiRegistry;
  readonly controller: ComposerController;
  readonly children?: ReactNode;
  readonly ActionButton: ComponentType<ComposerActionButtonProps>;
  readonly locale?: string;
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
    renderContribution: props.renderContribution,
    controller: props.controller,
    snapshot,
    steps,
    index: 0,
    controls: props.children,
    editor,
    ActionButton: props.ActionButton,
    locale: props.locale ?? "en",
    onError: props.onError,
  });
  return createElement(
    ComposerControllerProvider,
    { controller: props.controller },
    createElement(ComposerStep, { frame }),
  );
}

function OriginalComposerLayout() {
  return createElement(
    Fragment,
    null,
    createElement(ComposerParts.ContextItems),
    createElement(ComposerParts.Attachments),
    createElement(ComposerParts.Editor),
    createElement(ComposerParts.ModelControls),
    createElement(ComposerParts.Toolbar),
    createElement(ComposerParts.SubmitControls),
    createElement(ComposerParts.Footer),
  );
}

function CheckComposerLayout(props: {
  readonly tracker: ReturnType<typeof createLayoutTracker>;
  readonly report: (error: Error) => void;
}) {
  const { tracker, report } = props;
  useComposerLayoutEffect(() => {
    const check = () => {
      const invalid = tracker.invalid();
      if (invalid.length > 0)
        report(new Error(`Composer layout must mount each host part once: ${invalid.join(", ")}.`));
    };
    const unsubscribe = tracker.subscribe(check);
    check();
    return unsubscribe;
  }, [tracker, report]);
  return null;
}

export function ComposerLayoutSurface(props: {
  readonly renderContribution?: RenderComposerContribution;
  readonly registry: ComposerUiRegistry;
  readonly controller: ComposerController;
  readonly parts: ComposerHostParts;
  readonly ActionButton: ComponentType<ComposerActionButtonProps>;
  readonly locale?: string;
  readonly children?: ReactNode;
  readonly onError?: (error: unknown, contributionId: string) => void;
}) {
  const snapshot = useSyncExternalStore(
    props.registry.subscribe,
    props.registry.getSnapshot,
    props.registry.getSnapshot,
  );
  const [tracker] = useState(createLayoutTracker);
  const entry = snapshot.layout;
  if (!entry) return props.children;
  const frame = {
    registry: props.registry,
    renderContribution: props.renderContribution,
    controller: props.controller,
    snapshot,
    steps: [],
    index: 0,
    controls: null,
    editor: false,
    ActionButton: props.ActionButton,
    locale: props.locale ?? "en",
    onError: props.onError,
  } satisfies ComposerFrame & { readonly controller: ComposerController };
  const report = (error: Error) => {
    if (props.registry.getSnapshot().layout?.instanceId !== entry.instanceId) return;
    props.registry.reportRenderFailure(entry.id, error);
    props.onError?.(error, entry.id);
  };
  const layout = createElement(entry.Component, {
    Original: OriginalComposerLayout,
    parts: ComposerParts,
    locale: frame.locale,
  });
  return createElement(
    ComposerContributionBoundary,
    { key: `${entry.id}:${entry.instanceId}`, entry, frame, fallback: props.children },
    createElement(
      ComposerControllerProvider,
      { controller: props.controller },
      createElement(
        ComposerFrameContext,
        { value: frame },
        createElement(
          ComposerLayoutContext,
          { value: { parts: props.parts, tracker } },
          props.renderContribution ? props.renderContribution(entry, layout) : layout,
          createElement(CheckComposerLayout, { tracker, report }),
        ),
      ),
    ),
  );
}
