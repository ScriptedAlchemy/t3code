import type { PluginRuntimeHandlers } from "./host.ts";
import type { PluginRuntimeMethod, PluginRuntimeMount } from "./protocol.ts";
import { workspacePanelCapability, type WorkspacePanelServices } from "./workspacePanel.ts";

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
}

type ServicesOf = { readonly [K in keyof PluginCapabilityServices]-?: PluginCapabilityServices[K] };

/** Every shared capability, keyed by the client service it is built from. */
const CAPABILITIES: { readonly [K in keyof ServicesOf]: PluginCapability<ServicesOf[K]> } = {
  workspace: workspacePanelCapability,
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
): boolean | undefined {
  return owner(method)?.admits(mount, method, params);
}

/** The handlers of every shared capability for this mount, from the client's services. */
export function capabilityHandlers(
  mount: PluginRuntimeMount,
  services: PluginCapabilityServices,
): PluginRuntimeHandlers {
  return Object.assign(
    {},
    ...(Object.keys(CAPABILITIES) as Array<keyof ServicesOf>).map((key) =>
      (CAPABILITIES[key] as PluginCapability<unknown>).handlers(mount, services[key]),
    ),
  ) as PluginRuntimeHandlers;
}
