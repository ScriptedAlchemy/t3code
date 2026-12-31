import {
  Component,
  Fragment,
  Suspense,
  createContext,
  createElement,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";

import type { ComposerUiRegistry, RegisteredBrowserComponent } from "./uiRegistry.ts";

export type BrowserActionRefusal =
  | "inactive"
  | "stale-target"
  | "navigation-policy"
  | "permission-denied"
  | "not-controlling"
  | "unavailable"
  | "invalid-url";

export type BrowserActionResult =
  | { readonly status: "dispatched" }
  | { readonly status: "refused"; readonly reason: BrowserActionRefusal }
  | { readonly status: "failed" };

export interface BrowserTarget {
  readonly environmentId: string;
  readonly threadId: string;
  readonly tabId: string;
  /** A host surface lifetime, not a document identity or credential grant. */
  readonly generation: string;
}

export interface BrowserSnapshot {
  readonly target: BrowserTarget;
  readonly renderer: "native" | "streamed" | "unavailable";
  /** Observed address-bar content; never use it to authorize credential access. */
  readonly displayUrl: string;
  readonly title: string;
  readonly loading: boolean;
  readonly control: "human" | "agent" | "other" | "none";
  readonly canNavigate: boolean;
  readonly canReload: boolean;
  readonly disabledReason: BrowserActionRefusal | null;
}

export interface BrowserActions {
  readonly navigate: (absoluteHttpUrl: string) => Promise<BrowserActionResult>;
  readonly reload: () => Promise<BrowserActionResult>;
}

interface HostBrowserActions {
  readonly navigate: (
    absoluteHttpUrl: string,
    signal?: AbortSignal,
  ) => Promise<BrowserActionResult>;
  readonly reload: (signal?: AbortSignal) => Promise<BrowserActionResult>;
}

const hostBrowserActions = new WeakMap<BrowserController, HostBrowserActions>();

export interface BrowserController {
  readonly getSnapshot: () => BrowserSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly actions: BrowserActions;
}

export interface BrowserActionButtonProps {
  readonly children?: ReactNode;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly "aria-label"?: string;
  readonly "data-testid"?: string;
}

export interface BrowserSurfaceProps {
  readonly parts: typeof BrowserParts;
  readonly locale?: string;
}

const inactive = Object.freeze({ status: "refused", reason: "inactive" } as const);
const failed = Object.freeze({ status: "failed" } as const);
const freezeSnapshot = (snapshot: BrowserSnapshot): BrowserSnapshot =>
  Object.freeze({ ...snapshot, target: Object.freeze({ ...snapshot.target }) });
const inactiveSnapshot = (snapshot: BrowserSnapshot): BrowserSnapshot =>
  freezeSnapshot({ ...snapshot, canNavigate: false, canReload: false, disabledReason: "inactive" });

function sameTarget(a: BrowserTarget, b: BrowserTarget) {
  return (
    a.environmentId === b.environmentId &&
    a.threadId === b.threadId &&
    a.tabId === b.tabId &&
    a.generation === b.generation
  );
}

export function createBrowserController(
  initialSnapshot: BrowserSnapshot,
  actions: HostBrowserActions,
) {
  let published = freezeSnapshot(initialSnapshot);
  let snapshot = published;
  let active = true;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const invoke = async (
    enabled: boolean,
    action: () => Promise<BrowserActionResult>,
  ): Promise<BrowserActionResult> => {
    if (!active) return inactive;
    if (!enabled) return { status: "refused", reason: snapshot.disabledReason ?? "unavailable" };
    try {
      return await action();
    } catch {
      return failed;
    }
  };
  const dispatch: HostBrowserActions = Object.freeze({
    navigate: (url: string, signal?: AbortSignal) =>
      invoke(snapshot.canNavigate, () => actions.navigate(url, signal)),
    reload: (signal?: AbortSignal) => invoke(snapshot.canReload, () => actions.reload(signal)),
  });
  const controller: BrowserController = Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    actions: dispatch,
  });
  hostBrowserActions.set(controller, dispatch);
  return Object.freeze({
    controller,
    publish: (next: BrowserSnapshot) => {
      if (!sameTarget(published.target, next.target))
        throw new Error("A browser controller cannot change its target lifetime.");
      if (
        published.renderer === next.renderer &&
        published.displayUrl === next.displayUrl &&
        published.title === next.title &&
        published.loading === next.loading &&
        published.control === next.control &&
        published.canNavigate === next.canNavigate &&
        published.canReload === next.canReload &&
        published.disabledReason === next.disabledReason
      )
        return;
      published = freezeSnapshot(next);
      snapshot = active ? published : inactiveSnapshot(published);
      notify();
    },
    resume: () => {
      if (active) return;
      active = true;
      snapshot = published;
      notify();
    },
    dispose: () => {
      if (!active) return;
      active = false;
      snapshot = inactiveSnapshot(published);
      notify();
    },
  });
}

function isCurrentBrowserContribution(
  registry: ComposerUiRegistry,
  id: string,
  instanceId: number,
) {
  const snapshot = registry.getSnapshot();
  return [snapshot.browserToolbar, snapshot.browserMenu, snapshot.browserPanels].some((entries) =>
    entries.some((candidate) => candidate.id === id && candidate.instanceId === instanceId),
  );
}

/** A re-registration of the same release cannot revive controllers retained by its old instance. */
export function scopeBrowserController(
  controller: BrowserController,
  registry: ComposerUiRegistry,
  entry: RegisteredBrowserComponent,
): BrowserController {
  const current = () => isCurrentBrowserContribution(registry, entry.id, entry.instanceId);
  const dispatch: HostBrowserActions = hostBrowserActions.get(controller) ?? controller.actions;
  const invoke = async (action: (signal: AbortSignal) => Promise<BrowserActionResult>) => {
    if (!current()) return inactive;
    const lifetime = new AbortController();
    const unsubscribe = registry.subscribe(() => {
      if (!current()) lifetime.abort();
    });
    try {
      return await action(lifetime.signal);
    } finally {
      unsubscribe();
    }
  };
  let source = controller.getSnapshot();
  let enabled = current();
  let snapshot = enabled ? source : inactiveSnapshot(source);
  return Object.freeze({
    getSnapshot: () => {
      const nextEnabled = current();
      const next = nextEnabled ? controller.getSnapshot() : source;
      if (next !== source || nextEnabled !== enabled) {
        source = next;
        enabled = nextEnabled;
        snapshot = enabled ? next : inactiveSnapshot(next);
      }
      return snapshot;
    },
    subscribe: (listener: () => void) => {
      const unwatchController = controller.subscribe(listener);
      const unwatchRegistry = registry.subscribe(listener);
      return () => {
        unwatchController();
        unwatchRegistry();
      };
    },
    actions: Object.freeze({
      navigate: (url: string) => invoke((signal) => dispatch.navigate(url, signal)),
      reload: () => invoke((signal) => dispatch.reload(signal)),
    }),
  });
}

/** Latest committed preview state. Addresses, titles, and host identifiers are excluded. */
export type BrowserTargetObservation = Readonly<
  Pick<BrowserSnapshot, "renderer" | "control" | "loading" | "canNavigate" | "canReload">
>;

const observerCounts = new WeakMap<BrowserController, number>();
const maxObservers = 8;

/** Coalesces same-turn updates and stops delivery when the contribution loses its target. */
export function observeBrowserTarget(
  controller: BrowserController,
  listener: (event: BrowserTargetObservation) => void | Promise<void>,
): () => void {
  let previous = controller.getSnapshot();
  if (previous.disabledReason === "inactive") return () => {};
  const count = observerCounts.get(controller) ?? 0;
  if (count >= maxObservers) throw new RangeError("Browser target observer limit exceeded.");
  observerCounts.set(controller, count + 1);
  let active = true;
  let scheduled = false;
  let delivering = false;
  const stop = () => {
    if (!active) return;
    active = false;
    unwatch();
    observerCounts.set(controller, (observerCounts.get(controller) ?? 1) - 1);
  };
  const settle = () => {
    delivering = false;
    if (active && controller.getSnapshot() !== previous) schedule();
  };
  const deliver = () => {
    scheduled = false;
    if (!active) return;
    const next = controller.getSnapshot();
    if (next.disabledReason === "inactive") return stop();
    const { renderer, control, loading, canNavigate, canReload } = next;
    if (
      renderer === previous.renderer &&
      control === previous.control &&
      loading === previous.loading &&
      canNavigate === previous.canNavigate &&
      canReload === previous.canReload
    )
      return;
    previous = next;
    // Set before the call so a change the listener itself causes waits for this delivery.
    delivering = true;
    try {
      const result = listener(
        Object.freeze({ renderer, control, loading, canNavigate, canReload }),
      );
      if (result === undefined) settle();
      else void result.then(settle, stop);
    } catch {
      stop();
    }
  };
  const schedule = () => {
    if (controller.getSnapshot().disabledReason === "inactive") return stop();
    if (scheduled || delivering) return;
    scheduled = true;
    queueMicrotask(deliver);
  };
  const unwatch = controller.subscribe(schedule);
  return stop;
}

function matchesRequestedAddress(displayUrl: string, navigationUrl: string) {
  try {
    const requested = new URL(navigationUrl);
    return (
      (requested.protocol === "http:" || requested.protocol === "https:") &&
      displayUrl === requested.href
    );
  } catch {
    return false;
  }
}

function describesCurrentPreview(
  previous: BrowserSnapshot,
  next: BrowserSnapshot,
  navigationUrl: string | undefined,
) {
  const startsNativeLoad =
    navigationUrl !== undefined && next.renderer === "native" && !previous.loading && next.loading;
  const startsRequestedLoad =
    startsNativeLoad && matchesRequestedAddress(next.displayUrl, navigationUrl);
  return (
    next.disabledReason !== "inactive" &&
    next.renderer === previous.renderer &&
    next.disabledReason === previous.disabledReason &&
    next.canNavigate === previous.canNavigate &&
    (next.canReload === previous.canReload || (next.canReload && startsRequestedLoad)) &&
    (!startsNativeLoad || next.displayUrl === previous.displayUrl || startsRequestedLoad) &&
    (next.control === previous.control || (next.control !== "agent" && next.control !== "other"))
  );
}

/**
 * Lets the host show the result of every toolbar action itself, so no plugin has to.
 * The plugin still receives its exact result; a thrown action is reported as a failure
 * and still rejects for the plugin. The host hears a result only if the contribution's
 * preview kept describing the action from dispatch to settlement.
 */
export function reportBrowserActions(
  controller: BrowserController,
  onResult: (result: BrowserActionResult, contributionId: string) => void,
  contributionId: string,
): BrowserActions {
  const report = async <A extends BrowserActionResult>(
    run: () => Promise<A>,
    navigationUrl?: string,
  ) => {
    let previous: BrowserSnapshot | null = controller.getSnapshot();
    let streamLoadingChanged = false;
    const check = () => {
      if (previous === null) return;
      const next = controller.getSnapshot();
      if (previous.renderer === "streamed" && previous.loading !== next.loading) {
        streamLoadingChanged = true;
      }
      previous = describesCurrentPreview(previous, next, navigationUrl) ? next : null;
    };
    const unwatch = controller.subscribe(check);
    const publish = (result: BrowserActionResult) => {
      unwatch();
      check();
      // A streamed action that refused control never sent its operation, so the load was independent.
      if (
        previous !== null &&
        !(
          streamLoadingChanged &&
          result.status === "refused" &&
          result.reason === "not-controlling"
        )
      ) {
        onResult(result, contributionId);
      }
    };
    let result: A;
    try {
      result = await run();
    } catch (error) {
      publish(failed);
      throw error;
    }
    publish(result);
    return result;
  };
  return Object.freeze({
    navigate: (url: string) => report(() => controller.actions.navigate(url), url),
    reload: () => report(() => controller.actions.reload()),
  });
}

const BrowserControllerContext = createContext<BrowserController | null>(null);
const BrowserButtonContext = createContext<ComponentType<BrowserActionButtonProps> | null>(null);

export function useBrowserController() {
  const controller = useContext(BrowserControllerContext);
  if (controller === null)
    throw new Error("The browser controller is unavailable outside its host surface.");
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  return { controller, snapshot, actions: controller.actions };
}

function BrowserActionButton(props: BrowserActionButtonProps) {
  const Button = useContext(BrowserButtonContext);
  if (Button === null) throw new Error("Browser parts require a host browser surface.");
  return createElement(Button, props);
}

export const BrowserParts = Object.freeze({ ActionButton: BrowserActionButton });

interface BrowserBoundaryProps {
  readonly registry: ComposerUiRegistry;
  readonly entry: RegisteredBrowserComponent;
  readonly children?: ReactNode;
  readonly onError: ((error: unknown, contributionId: string) => void) | undefined;
}

class BrowserContributionBoundary extends Component<BrowserBoundaryProps, { failed: boolean }> {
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
      ? null
      : createElement(Suspense, { fallback: null }, this.props.children);
  }
}

/** The thread that owns the preview, for hosts that give contributions a feature client. */
export interface BrowserContributionScope {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly threadId: string;
}

interface BrowserContributionProviderProps {
  readonly pluginId: string;
  readonly scope: BrowserContributionScope;
  /** False once this registration is withdrawn, before React unmounts the contribution. */
  readonly isCurrent: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly children?: ReactNode;
}

function BrowserContribution(props: {
  readonly registry: ComposerUiRegistry;
  readonly entry: RegisteredBrowserComponent;
  readonly controller: BrowserController;
  readonly locale: string;
  readonly onResult: ((result: BrowserActionResult, contributionId: string) => void) | undefined;
  readonly clientScope: BrowserContributionScope | undefined;
  readonly Provider: ComponentType<BrowserContributionProviderProps> | undefined;
}) {
  const { registry, entry, onResult } = props;
  const controller = useMemo(
    () => scopeBrowserController(props.controller, registry, entry),
    [props.controller, registry, entry],
  );
  const reported = useMemo(
    () =>
      onResult === undefined
        ? controller
        : Object.freeze({
            ...controller,
            actions: reportBrowserActions(controller, onResult, entry.id),
          }),
    [controller, onResult, entry.id],
  );
  const isCurrent = useMemo(
    () => () => isCurrentBrowserContribution(registry, entry.id, entry.instanceId),
    [registry, entry.id, entry.instanceId],
  );
  const contents = createElement(
    BrowserControllerContext,
    { value: reported },
    createElement(entry.Component, { parts: BrowserParts, locale: props.locale }),
  );
  return props.Provider && props.clientScope
    ? createElement(
        props.Provider,
        {
          scope: props.clientScope,
          pluginId: entry.pluginId,
          isCurrent,
          subscribe: registry.subscribe,
        },
        contents,
      )
    : contents;
}

export function BrowserExtensionSurface(props: {
  readonly surface?: "browserToolbar" | "browserMenu" | "browserPanels";
  readonly registry: ComposerUiRegistry;
  readonly controller: BrowserController;
  readonly ActionButton: ComponentType<BrowserActionButtonProps>;
  readonly locale?: string;
  readonly clientScope?: BrowserContributionScope;
  readonly Provider?: ComponentType<BrowserContributionProviderProps>;
  readonly onError?: (error: unknown, contributionId: string) => void;
  /** The host shows every action's result itself; plugins need not report one. */
  readonly onResult?: (result: BrowserActionResult, contributionId: string) => void;
  /** Renders only the entries a host admits, such as a sessionless page's admitted releases. */
  readonly allowEntry?: (entry: RegisteredBrowserComponent) => boolean;
}) {
  const snapshot = useSyncExternalStore(
    props.registry.subscribe,
    props.registry.getSnapshot,
    props.registry.getSnapshot,
  );
  return createElement(
    BrowserButtonContext,
    { value: props.ActionButton },
    createElement(
      Fragment,
      null,
      ...snapshot[props.surface ?? "browserToolbar"]
        .filter((entry) => props.allowEntry?.(entry) ?? true)
        .map((entry) =>
          createElement(
            BrowserContributionBoundary,
            {
              key: entry.id + ":" + entry.instanceId,
              entry,
              registry: props.registry,
              onError: props.onError,
            },
            createElement(BrowserContribution, {
              entry,
              registry: props.registry,
              controller: props.controller,
              locale: props.locale ?? "en",
              onResult: props.onResult,
              clientScope: props.clientScope,
              Provider: props.Provider,
            }),
          ),
        ),
    ),
  );
}
