import {
  Component,
  Suspense,
  createElement,
  useMemo,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { jsx } from "react/jsx-runtime";

import type {
  ActivityController,
  ActivityScope,
  ActivitySnapshot,
  WorkspaceResource,
} from "./activity.ts";
import type { FeatureClient } from "./featureClient.ts";
import type { ComposerUiRegistry, RegisteredWorkspacePanel } from "./uiRegistry.ts";

export type WorkspaceSourceLocation = ActivityScope &
  (
    | {
        readonly kind: "workspace";
        /** SHA-256 of the canonical checkout root, as returned by readCheckoutIdentity. */
        readonly checkoutDigest: string;
        readonly path: string;
        readonly line?: number;
        readonly sha256?: string;
      }
    | {
        /** A changed path on a linked PR. Base is the patch's merge base, with its original path. */
        readonly kind: "review";
        readonly host: string;
        readonly repository: string;
        readonly number: number;
        readonly side: "base" | "head";
        /** Full commit ID for the requested side. */
        readonly commit: string;
        readonly path: string;
        readonly line?: number;
        /** SHA-256 of the original UTF-8 blob bytes. */
        readonly sha256: string;
      }
  );

export type WorkspaceSourceResult =
  | WorkspaceActionResult
  | { readonly status: "refused"; readonly reason: "source-changed" };

export type OpenWorkspaceSource = (
  source: WorkspaceSourceLocation,
) => Promise<WorkspaceSourceResult>;

export type WorkspaceActionResult =
  | {
      readonly status: "completed";
      /** False when a request opened in another window and the caller stayed mounted. */
      readonly returnFocus?: false;
    }
  | {
      readonly status: "refused";
      readonly reason:
        | "inactive"
        | "stale-observation"
        | "scope-mismatch"
        | "unavailable"
        | "permission-denied";
    }
  | { readonly status: "failed" };

export interface PluginProjectDestination {
  readonly projectId: string;
  readonly label: string;
  /** Opaque. Changes only when the host replaces the project's root or recreates it under this ID. */
  readonly generation?: string;
}

export interface PluginProjectNavigation {
  /** Only admitted projects in the owning environment; never checkout paths or thread data. */
  readonly getSnapshot: () => ReadonlyArray<PluginProjectDestination>;
  readonly subscribe: (listener: () => void) => () => void;
  /** Read this release's project operations without changing the active page or thread. */
  readonly readProject?: FeatureClient["invoke"];
  /** Opens a project page from this release with a fresh project scope. */
  readonly openProject: (
    projectId: string,
    qualifiedPageId: string,
  ) => Promise<WorkspaceActionResult>;
}

const noProjectDestinations: ReadonlyArray<PluginProjectDestination> = Object.freeze([]);

/** The host retains the captured content; this reference alone cannot manufacture an attachment. */
export interface WorkspaceObservation {
  readonly id: string;
  readonly label: string;
  readonly resource: WorkspaceResource;
  readonly selectionText?: string;
}

export interface WorkspaceResourceViewProps {
  readonly resource: WorkspaceResource;
  /** A paused viewer retains the bytes it displayed until the resource changes. */
  readonly live?: boolean;
  readonly onUserInteraction?: () => void;
  readonly onObservationChange?: (observation: WorkspaceObservation | null) => void;
}

export interface WorkspaceActionButtonProps {
  readonly children?: ReactNode;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly "aria-label"?: string;
  readonly "aria-pressed"?: boolean;
  readonly "data-testid"?: string;
}

export interface WorkspaceLabels {
  readonly agents: string;
  readonly activity: string;
  readonly follow: string;
  readonly following: string;
  readonly pause: string;
  readonly paused: string;
  readonly resume: string;
  readonly pin: string;
  readonly pinned: string;
  readonly unpin: string;
  readonly attach: string;
  readonly attached: string;
  readonly attachUnavailable: string;
  readonly open: string;
  readonly loading: string;
  readonly unavailable: string;
  readonly disconnected: string;
  readonly waiting: string;
  readonly noTarget: string;
  readonly truncated: string;
  readonly newActivity: string;
}

export interface WorkspacePanelProps {
  readonly projectNavigation?: PluginProjectNavigation;
  /** Opaque identity for visual continuity within one chat view. Grants no access to another scope. */
  readonly followSession?: object;
  /** Visible destination file displaced by the following panel, when authorized. */
  readonly followFile?: string | undefined;
  /** Local focus in this thread. Composing means recent editor input. Absent when inactive or unavailable. */
  readonly operatorPresence?: "focused" | "composing" | undefined;
  /** Local activity in this workspace. Action kinds expire after a successful user action. */
  readonly operatorActivity?: {
    readonly kind:
      | "focused"
      | "composing"
      | "sent"
      | "subagent"
      | "pr"
      | "issue"
      | "file"
      | "diff"
      | "terminal"
      | "preview"
      | "history"
      | "request"
      | "approved"
      | "repository"
      | "plan"
      | "device";
    readonly targetThreadId?: string;
    readonly number?: number;
    readonly path?: string;
  };
  readonly scope: ActivityScope;
  readonly activity: ActivityController;
  readonly parts: {
    readonly ResourceView: ComponentType<WorkspaceResourceViewProps>;
    readonly ActionButton: ComponentType<WorkspaceActionButtonProps>;
  };
  readonly actions: {
    readonly attachObservation: (observation: WorkspaceObservation) => WorkspaceActionResult;
    readonly canOpenResource?: (resource: WorkspaceResource) => boolean;
    readonly openSource?: OpenWorkspaceSource;
    readonly openResource: (
      resource: WorkspaceResource,
    ) =>
      | WorkspaceActionResult
      | { readonly status: "pending"; readonly result: Promise<WorkspaceSourceResult> };
  };
  readonly labels: WorkspaceLabels;
}

const inactive = Object.freeze({ status: "refused", reason: "inactive" } as const);

const scopedNavigations = new WeakMap<
  PluginProjectNavigation,
  WeakMap<ComposerUiRegistry, WeakMap<RegisteredWorkspacePanel, PluginProjectNavigation>>
>();

function scopeProjectNavigation(
  projectNavigation: PluginProjectNavigation,
  registry: ComposerUiRegistry,
  entry: RegisteredWorkspacePanel,
  current: () => boolean,
): PluginProjectNavigation {
  let registries = scopedNavigations.get(projectNavigation);
  if (!registries) {
    registries = new WeakMap();
    scopedNavigations.set(projectNavigation, registries);
  }
  let entries = registries.get(registry);
  if (!entries) {
    entries = new WeakMap();
    registries.set(registry, entries);
  }
  const existing = entries.get(entry);
  if (existing) return existing;
  const read = projectNavigation.readProject;
  const readProject: FeatureClient["invoke"] = async (identity, operation, input, options) => {
    const cancelled = { ok: false, code: "cancelled", retryable: false } as const;
    if (!read || !current()) return cancelled;
    const result = await read(identity, operation, input, options);
    return current() ? result : cancelled;
  };
  const scoped = Object.freeze({
    getSnapshot: () => (current() ? projectNavigation.getSnapshot() : noProjectDestinations),
    subscribe: (listener: () => void) => {
      if (!current()) return () => {};
      let listening = true;
      const stopProjects = projectNavigation.subscribe(listener);
      const stopRegistry = registry.subscribe(() => {
        if (!current()) unsubscribe();
        listener();
      });
      function unsubscribe() {
        if (!listening) return;
        listening = false;
        stopProjects();
        stopRegistry();
      }
      return unsubscribe;
    },
    ...(read && { readProject }),
    openProject: (projectId: string, qualifiedPageId: string) =>
      current()
        ? projectNavigation.openProject(projectId, qualifiedPageId)
        : Promise.resolve(inactive),
  });
  entries.set(entry, scoped);
  return scoped;
}

export function scopeWorkspacePanelProps(
  props: WorkspacePanelProps,
  registry: ComposerUiRegistry,
  entry: RegisteredWorkspacePanel,
): WorkspacePanelProps {
  const current = () =>
    registry
      .getSnapshot()
      .workspacePanels.some(
        (candidate) => candidate.id === entry.id && candidate.instanceId === entry.instanceId,
      );
  const openSource = props.actions.openSource;
  const projectNavigation =
    props.projectNavigation &&
    scopeProjectNavigation(props.projectNavigation, registry, entry, current);
  let source = props.activity.getSnapshot();
  let enabled = current();
  const unavailable = (value: ActivitySnapshot): ActivitySnapshot =>
    Object.freeze({
      ...value,
      status: "deleted",
      actors: Object.freeze([]),
      entries: Object.freeze([]),
    });
  let snapshot = enabled ? source : unavailable(source);
  const scoped: WorkspacePanelProps = {
    ...(entry.followActiveThread && props.followSession && { followSession: props.followSession }),
    scope: props.scope,
    parts: props.parts,
    labels: props.labels,
    ...(projectNavigation && { projectNavigation }),
    activity: Object.freeze({
      getSnapshot: () => {
        const next = props.activity.getSnapshot();
        const nextEnabled = current();
        if (next !== source || nextEnabled !== enabled) {
          source = next;
          enabled = nextEnabled;
          snapshot = enabled ? source : unavailable(source);
        }
        return snapshot;
      },
      subscribe: (listener: () => void) => {
        if (!current()) return () => {};
        const stopActivity = props.activity.subscribe(listener);
        const stopRegistry = registry.subscribe(() => {
          if (!current()) unsubscribe();
          listener();
        });
        function unsubscribe() {
          stopActivity();
          stopRegistry();
        }
        return unsubscribe;
      },
    }),
    actions: Object.freeze({
      attachObservation: (observation: WorkspaceObservation) =>
        current() ? props.actions.attachObservation(observation) : inactive,
      canOpenResource: (resource: WorkspaceResource) =>
        current() && (props.actions.canOpenResource?.(resource) ?? true),
      ...(openSource && {
        openSource: (location: WorkspaceSourceLocation) =>
          current() ? openSource(location) : Promise.resolve(inactive),
      }),
      openResource: (resource: WorkspaceResource) =>
        current() ? props.actions.openResource(resource) : inactive,
    }),
  };
  if (entry.followActiveThread && "followFile" in props) {
    Object.defineProperty(scoped, "followFile", {
      enumerable: true,
      get: () => (current() ? props.followFile : undefined),
    });
  }
  if ("operatorPresence" in props) {
    Object.defineProperty(scoped, "operatorPresence", {
      enumerable: true,
      get: () => (current() ? props.operatorPresence : undefined),
    });
  }
  if ("operatorActivity" in props) {
    Object.defineProperty(scoped, "operatorActivity", {
      enumerable: true,
      get: () => (current() ? props.operatorActivity : undefined),
    });
  }
  return Object.freeze(scoped);
}

export function useWorkspacePanels(registry: ComposerUiRegistry) {
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot)
    .workspacePanels;
}

interface PanelBoundaryProps {
  readonly registry: ComposerUiRegistry;
  readonly entry: RegisteredWorkspacePanel;
  readonly children?: ReactNode;
  readonly fallback?: ReactNode;
  readonly onError?: (error: unknown, contributionId: string) => void;
}

class PanelBoundary extends Component<PanelBoundaryProps, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.registry.reportRenderFailure(this.props.entry.id, error);
    this.props.onError?.(error, this.props.entry.id);
  }
  override render() {
    return this.state.failed
      ? this.props.fallback
      : createElement(Suspense, { fallback: this.props.fallback }, this.props.children);
  }
}

function WorkspacePanelInstance(props: {
  readonly registry: ComposerUiRegistry;
  readonly entry: RegisteredWorkspacePanel;
  readonly panelProps: WorkspacePanelProps;
}) {
  const scoped = useMemo(
    () => scopeWorkspacePanelProps(props.panelProps, props.registry, props.entry),
    [props.panelProps, props.registry, props.entry],
  );
  // createElement copies the presence getter into an irrevocable value.
  return jsx(props.entry.Component, scoped);
}

export function WorkspacePanelSurface(props: {
  readonly registry: ComposerUiRegistry;
  readonly contributionId: string;
  readonly panelProps: WorkspacePanelProps;
  readonly fallback?: ReactNode;
  readonly onError?: (error: unknown, contributionId: string) => void;
}) {
  const panels = useWorkspacePanels(props.registry);
  const entry = panels.find((candidate) => candidate.id === props.contributionId);
  if (!entry) return props.fallback ?? null;
  return createElement(
    PanelBoundary,
    {
      key: JSON.stringify([entry.id, entry.instanceId]),
      registry: props.registry,
      entry,
      fallback: props.fallback,
      ...(props.onError ? { onError: props.onError } : {}),
    },
    createElement(WorkspacePanelInstance, {
      registry: props.registry,
      entry,
      panelProps: props.panelProps,
    }),
  );
}
