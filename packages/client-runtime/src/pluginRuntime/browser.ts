import { BrowserFeatureSelection } from "@t3tools/plugin-api/browser-selection";
import {
  compileBrowserOriginPolicy,
  unavailableBrowserOriginPolicy,
  type BrowserOriginPolicy,
} from "@t3tools/plugin-api/browser-host-policy";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import {
  createPreviewExtensionActions,
  previewExtensionDisabledReason,
  type PreviewExtensionBinding,
  type PreviewExtensionState,
} from "../preview/extensionActions.ts";
import type { PreviewStreamControl } from "../preview/serverBrowserStream.ts";
import { admittedRuntimeReleases } from "./admission.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import type { PluginCapability } from "./capabilities.ts";
import type { BrowserMount, BrowserViewData, PluginRuntimeMethod } from "./protocol.ts";

const decodeSelection = Schema.decodeUnknownSync(BrowserFeatureSelection);

/**
 * The deny rules of the plugins a server serves, as web composes them. A selection that cannot be
 * read blocks every address rather than letting its rules lapse, as the server's own browser does.
 */
export function browserNavigationPolicy(selection: unknown): BrowserOriginPolicy {
  try {
    return compileBrowserOriginPolicy(decodeSelection(selection).plugins);
  } catch {
    return unavailableBrowserOriginPolicy;
  }
}

/**
 * What a typed or linked address does in a mobile browser: refused as unusable, refused by the
 * environment's deny rules before anything is sent or loaded, or opened at its normalized form.
 */
export function previewAddress(
  value: string,
  navigation: Pick<BrowserOriginPolicy, "denies">,
):
  | { readonly status: "invalid" }
  | { readonly status: "blocked"; readonly url: string }
  | { readonly status: "open"; readonly url: string } {
  let url: string;
  try {
    url = normalizePreviewUrl(value);
  } catch {
    return { status: "invalid" };
  }
  return navigation.denies(url) ? { status: "blocked", url } : { status: "open", url };
}

/**
 * Why a mobile browser refused an address. Until the environment's rules are read, or when they
 * cannot be, every address is refused, and blaming an extension would send the user the wrong way.
 */
export function blockedAddressDetail(navigation: Pick<BrowserOriginPolicy, "unavailable">) {
  return navigation.unavailable
    ? msg(
        "This environment's browser extension rules could not be read, so no address opens until they are.",
      )
    : msg("A browser extension blocked this address");
}

/** The rules a device's own webview enforces before every load, link, redirect and frame. */
export interface TunnelNavigationRules {
  readonly deniedOrigins: ReadonlyArray<string>;
  /** The rules could not be read: everything but `about:` pages is refused. */
  readonly blocksAll: boolean;
}

export function tunnelNavigationRules(
  navigation: Pick<BrowserOriginPolicy, "origins" | "unavailable">,
): TunnelNavigationRules {
  return { deniedOrigins: [...navigation.origins], blocksAll: navigation.unavailable };
}

/** A thread browser tab as a mobile client streams it. */
export interface MobileBrowserTab {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  /** Whether the tab shows a page, so a reload has something to reload. */
  readonly hasPage: boolean;
}

/** A session snapshot as a browser extension sees its tab, as web derives it. */
export function mobileBrowserTab(session: PreviewSessionSnapshot): MobileBrowserTab {
  const { navStatus } = session;
  return {
    tabId: session.tabId,
    url: navStatus._tag === "Idle" ? "" : navStatus.url,
    title: navStatus._tag === "Idle" ? "" : navStatus.title,
    loading: navStatus._tag === "Loading",
    hasPage: navStatus._tag !== "Idle",
  };
}

/** What a mobile client knows of its thread browser at one moment. */
export interface MobileBrowserState {
  readonly tab: MobileBrowserTab | null;
  /** The connection the stream runs on; a new one is a new binding. */
  readonly connection: object | null;
  readonly streaming: boolean;
  readonly control: PreviewStreamControl | null;
  /** This session may operate the environment's threads. */
  readonly canOperate: boolean;
  readonly visible: boolean;
}

const CONTROL: Record<PreviewStreamControl["controller"], BrowserViewData["control"]> = {
  you: "human",
  agent: "agent",
  "another-viewer": "other",
  unclaimed: "none",
};

function extensionState(
  state: MobileBrowserState,
  binding: PreviewExtensionBinding | null,
): PreviewExtensionState {
  return {
    binding,
    renderer: state.streaming ? "streamed" : "unavailable",
    visible: state.visible,
    canOperate: state.canOperate && state.control?.canOperate === true,
    control: state.control === null ? "none" : CONTROL[state.control.controller],
    hasPage: state.tab?.hasPage === true,
    ready: state.streaming,
  };
}

/** The tab binding: an action keeps to the tab, connection and stream it was mounted for. */
export function mobileBrowserBinding(
  environmentId: string,
  threadId: string,
  state: Pick<MobileBrowserState, "tab" | "connection" | "streaming">,
): PreviewExtensionBinding | null {
  if (state.tab === null) return null;
  return {
    key: JSON.stringify([environmentId, threadId, state.tab.tabId, state.streaming]),
    runtimeTabId: state.tab.tabId,
    connection: state.connection,
  };
}

/**
 * What a mounted extensions page lives for: the tab and the releases it may run. Unlike the
 * binding, it outlasts a stream stopping and starting, which only refuses the actions in flight.
 */
export function mobileBrowserLifetimeKey(
  environmentId: string,
  threadId: string,
  tabId: string | null,
  admitted: BrowserMount["admitted"],
): string | null {
  if (tabId === null) return null;
  const releases = admitted.map((release) => `${release.pluginId}@${release.releaseId}`).sort();
  return JSON.stringify([environmentId, threadId, tabId, releases]);
}

/** What the page's extensions see, with the reason any action is refused, as web reports it. */
export function mobileBrowserViewData(
  state: MobileBrowserState,
  binding: PreviewExtensionBinding | null,
): BrowserViewData {
  const extension = extensionState(state, binding);
  const reason = previewExtensionDisabledReason(extension);
  return {
    renderer: extension.renderer,
    displayUrl: state.tab?.url ?? "",
    title: state.tab?.title.slice(0, 1024) ?? "",
    loading: state.tab?.loading === true,
    control: extension.control,
    canNavigate: reason === null,
    canReload: reason === null && extension.hasPage,
    disabledReason: reason,
  };
}

/**
 * The releases whose browser extensions a tab mounts: running here exactly as listed, and serving
 * a toolbar, menu or panel. Empty means the host offers no extensions at all.
 */
export function browserAdmitted(
  config: Parameters<typeof admittedRuntimeReleases>[0],
  environmentId: string,
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): BrowserMount["admitted"] {
  const serving = new Set(
    contributions
      .filter((entry) => entry.surface === "browser")
      .map((entry) => `${entry.pluginId}@${entry.releaseId}`),
  );
  return admittedRuntimeReleases(config, environmentId).filter((release) =>
    serving.has(`${release.pluginId}@${release.releaseId}`),
  );
}

export function browserMount(input: {
  readonly scope: BrowserMount["scope"];
  readonly tabId: string;
  /** The host's lifetime of this binding; a new one mounts a new page. */
  readonly generation: string;
  readonly data: BrowserViewData;
  readonly admitted: BrowserMount["admitted"];
}): BrowserMount {
  return {
    surface: "browser",
    scope: input.scope,
    target: { tabId: input.tabId, generation: input.generation },
    data: input.data,
    admitted: input.admitted,
  };
}

/** What a browser mount's actions read when they run, set by the host after each commit. */
export interface BrowserHostLive {
  readonly state: MobileBrowserState;
  readonly binding: PreviewExtensionBinding | null;
  readonly navigation: BrowserOriginPolicy;
}

/** Holds the committed tab state for actions in flight, and tells them when it changes. */
export function createBrowserHostLive(initial: BrowserHostLive) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    set: (next: BrowserHostLive) => {
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/**
 * The tab's stream as a mobile client drives it: commands only while the user holds control. Keep
 * one object per stream; a new one is a new stream, and actions begun on the old one are refused.
 */
export interface MobileBrowserStream {
  readonly control: () => PreviewStreamControl | null;
  readonly navigate: (url: string) => void;
  readonly reload: () => void;
}

function streamRoute(stream: MobileBrowserStream) {
  const holds = () => {
    const control = stream.control();
    return control?.canOperate === true && control.controller === "you";
  };
  return {
    navigate: (url: string) => {
      if (!holds()) return false;
      stream.navigate(url);
      return true;
    },
    reload: () => {
      if (!holds()) return false;
      stream.reload();
      return true;
    },
    withControl: async (signal: AbortSignal, run: () => boolean) =>
      !signal.aborted && holds() && run(),
  };
}

/**
 * The bridge handlers of a browser mount, through web's own action gates: an absolute http(s)
 * address, the same tab binding, a visible streamed tab, operate permission, the deny rules and
 * control are checked when the action runs. Mobile streams cannot take control for a plugin, so an
 * action while the user does not hold control is refused as `not-controlling`.
 */
/** What a client supplies for its browser mount: the tab binding it mounted and its live state. */
export interface BrowserServices {
  readonly binding: PreviewExtensionBinding;
  readonly read: () => {
    readonly state: MobileBrowserState;
    readonly binding: PreviewExtensionBinding | null;
  };
  readonly stream: () => MobileBrowserStream | null;
  readonly denies: (url: string) => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly onNavigate?: (url: string) => void;
}

function browserHandlers(input: BrowserServices): PluginRuntimeHandlers {
  // Web's gates treat a different stream handle as a different tab, so each stream keeps one.
  const routes = new WeakMap<MobileBrowserStream, ReturnType<typeof streamRoute>>();
  const actions = createPreviewExtensionActions(
    input.binding,
    () => {
      const { state, binding } = input.read();
      return extensionState(state, binding);
    },
    {
      native: null,
      streamed: () => {
        const stream = input.stream();
        if (stream === null) return null;
        let route = routes.get(stream);
        if (route === undefined) {
          route = streamRoute(stream);
          routes.set(stream, route);
        }
        return route;
      },
      deniesNavigation: input.denies,
      subscribe: input.subscribe,
      onNavigate: input.onNavigate ?? (() => {}),
    },
  );
  return {
    "browser.navigate": ({ url }, signal) => actions.navigate(url, signal),
    "browser.reload": (_params, signal) => actions.reload(signal),
  };
}

const BROWSER_METHODS = [
  "browser.navigate",
  "browser.reload",
] as const satisfies ReadonlyArray<PluginRuntimeMethod>;

/**
 * A browser mount's own navigation. Only a browser mount may ask; every gate that depends on the
 * tab, the connection, permission, control and the deny rules runs in the handlers, per call.
 */
export const browserCapability: PluginCapability<BrowserServices> = {
  id: "browser",
  methods: BROWSER_METHODS,
  admits: (mount) => mount.surface === "browser",
  handlers: (mount, services) =>
    mount.surface === "browser" && services !== undefined ? browserHandlers(services) : {},
};
