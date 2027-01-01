import { browserCapability, type BrowserServices } from "./browser.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import type { PluginRuntimeMethod, PluginRuntimeMount } from "./protocol.ts";
import { composerCapability, type ComposerServices } from "./composerCapability.ts";
import { screenViewCapability, type ScreenViewServices } from "./screenViewHost.ts";
import { viewsCapability, type ViewServices } from "./viewPreferences.ts";
import { workspacePanelCapability, type WorkspacePanelServices } from "./workspacePanel.ts";

/**
 * What the host knows of a mount beyond the form it mounted with: its latest state, as the host
 * sent the page since, and whether a command mount already reported its result. Read per call.
 */
export interface CapabilityHostState {
  readonly latest: PluginRuntimeMount;
  readonly commandSettled: boolean;
}

/**
 * One capability a plugin page may use, shared by every client: the methods it answers, the one
 * rule that admits each call, and its handlers built from a client's platform services. The host
 * asks the capability whether a call is admitted, so no client and no host branch repeats the rule.
 */
export interface PluginCapability<Services> {
  readonly id: string;
  readonly methods: ReadonlyArray<PluginRuntimeMethod>;
  /** Pure: whether this mount may make this call, before any client service runs. */
  readonly admits: (
    mount: PluginRuntimeMount,
    method: PluginRuntimeMethod,
    params: unknown,
    host: CapabilityHostState,
  ) => boolean;
  /** The handlers for this mount from the client's services, or none when it gave none. */
  readonly handlers: (
    mount: PluginRuntimeMount,
    services: Services | undefined,
  ) => PluginRuntimeHandlers;
}

/**
 * What a client supplies, by capability. A client that lacks a service leaves it out, and the
 * capability's methods then answer unavailable; it never fakes one.
 */
export interface PluginCapabilityServices {
  readonly workspace?: WorkspacePanelServices;
  readonly screenView?: ScreenViewServices;
  readonly browser?: BrowserServices;
  readonly composer?: ComposerServices;
  readonly views?: ViewServices;
}

type ServicesOf = { readonly [K in keyof PluginCapabilityServices]-?: PluginCapabilityServices[K] };

/** Every shared capability, keyed by the client service it is built from. */
const CAPABILITIES: { readonly [K in keyof ServicesOf]: PluginCapability<ServicesOf[K]> } = {
  workspace: workspacePanelCapability,
  screenView: screenViewCapability,
  browser: browserCapability,
  composer: composerCapability,
  views: viewsCapability,
};

const owner = (method: PluginRuntimeMethod) =>
  Object.values(CAPABILITIES).find((capability) => capability.methods.includes(method));

/**
 * The admission of a call a shared capability owns, or undefined for a method no capability owns
 * yet, which the host still admits by its own rules.
 */
export function capabilityAdmission(
  mount: PluginRuntimeMount,
  method: PluginRuntimeMethod,
  params: unknown,
  host: CapabilityHostState,
): boolean | undefined {
  return owner(method)?.admits(mount, method, params, host);
}

/**
 * The handlers of every shared capability for this mount, from the client's services. Each
 * capability answers only the methods it owns, so none can replace another's handler.
 */
export function capabilityHandlers(
  mount: PluginRuntimeMount,
  services: PluginCapabilityServices,
): PluginRuntimeHandlers {
  const handlers: Record<string, unknown> = {};
  for (const key of Object.keys(CAPABILITIES) as Array<keyof ServicesOf>) {
    const capability = CAPABILITIES[key] as PluginCapability<unknown>;
    const built: Partial<Record<PluginRuntimeMethod, unknown>> = capability.handlers(
      mount,
      services[key],
    );
    for (const method of capability.methods) {
      if (built[method] !== undefined) handlers[method] = built[method];
    }
  }
  return handlers as PluginRuntimeHandlers;
}
