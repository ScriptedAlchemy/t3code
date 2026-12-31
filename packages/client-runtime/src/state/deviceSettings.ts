import type {
  DeviceConfigureInput,
  DeviceServiceState,
  DeviceToolVersions,
} from "@t3tools/contracts/device";

/**
 * Web's Devices settings section, as rules every client draws with its own controls: when the
 * device hub and agent device access switches can change, what each change asks the server, and
 * what the local tool versions and host statuses show. The server checks every change again.
 */

/**
 * `hostStatus` only tracks this machine. A machine without simulator tooling never starts its own
 * hub, so setup and the panel must also count remote device hosts.
 */
export function deviceHubReadiness(state: Pick<DeviceServiceState, "hostStatus" | "hostStatuses">) {
  const statuses = Object.values(state.hostStatuses).map((host) => host.status);
  const ready = state.hostStatus === "ready" || statuses.includes("ready");
  const busy =
    !ready &&
    [state.hostStatus, ...statuses].some(
      (status) => status === "installing" || status === "starting",
    );
  return { ready, busy };
}

export type DeviceTool = keyof DeviceToolVersions;

/**
 * What one local tool's versions show: the running version, else the required one when installed,
 * else the newest installed; and whether the required version is missing.
 */
export function deviceToolStatus(tools: DeviceToolVersions | undefined, tool: DeviceTool) {
  const selected = tools?.[tool];
  if (selected === undefined) return { checked: false as const };
  const version =
    selected.runningVersion ??
    (selected.installedVersions.includes(selected.requiredVersion)
      ? selected.requiredVersion
      : ([...selected.installedVersions]
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
          .at(-1) ?? null));
  return {
    checked: true as const,
    version,
    running: selected.runningVersion ?? null,
    required: selected.requiredVersion,
    installed: selected.installedVersions,
    needsUpdate: !selected.installedVersions.includes(selected.requiredVersion),
  };
}

/** One environment the section edits, as the client knows it now. */
export interface DeviceSettingsTarget {
  readonly environmentId: string;
  readonly label: string;
  readonly connected: boolean;
  /** Whether this connection holds the settings write grant there. */
  readonly canWrite: boolean;
  /** That environment's `enableDeviceSupport`. */
  readonly hubEnabled: boolean;
}

/** A change in flight, which keeps both switches and the tool actions still. */
export type DeviceSettingsPending =
  | "hub"
  | "agent"
  | "check"
  | "update-hub"
  | "update-agent"
  | `retry:${string}`
  | null;

/**
 * Whether each switch and action can change now, by web's rules. `state` is the device state of the
 * environment the section shows (null while it loads); the hub switch never applies to a project.
 */
export function deviceSettingsControls(input: {
  readonly selected: DeviceSettingsTarget | null;
  readonly targets: ReadonlyArray<DeviceSettingsTarget>;
  readonly projectScope: boolean;
  readonly state: DeviceServiceState | null;
  readonly pending: DeviceSettingsPending;
  /** A managed policy sets the key, so no client may change it. */
  readonly managed: { readonly hub: boolean; readonly agent: boolean };
}) {
  const { selected, state } = input;
  const canConfigure = selected !== null && selected.connected && selected.canWrite;
  const loaded = state !== null;
  const busy = state === null ? false : deviceHubReadiness(state).busy;
  const connected = input.targets.filter((target) => target.connected);
  const anyHubEnabled = connected.some((target) => target.hubEnabled);
  const idle = input.pending === null;
  const tools = state?.hosts.find((host) => host.kind === "local")?.tools;
  const toolAction = (tool: DeviceTool) => {
    const status = deviceToolStatus(tools, tool);
    return {
      status,
      canUpdate:
        state?.supportsToolUpdate === true &&
        status.checked &&
        status.needsUpdate &&
        canConfigure &&
        idle &&
        !busy,
      canCheck: state?.supportsToolInspection === true && canConfigure && idle && !busy,
    };
  };
  return {
    hub: {
      disabled:
        !canConfigure || input.projectScope || !loaded || busy || !idle || input.managed.hub,
    },
    agent: {
      disabled:
        !canConfigure ||
        connected.length === 0 ||
        (!input.projectScope && (!loaded || !anyHubEnabled || busy)) ||
        !idle ||
        input.managed.agent,
    },
    tools: { hub: toolAction("hub"), agent: toolAction("agent") },
  };
}

/**
 * What a switch change asks each environment's device service, as web sends it: turning the hub on
 * completes onboarding, and turning it off also turns agent access off.
 */
export function deviceConfigureInput(
  change: { readonly hub: boolean } | { readonly agent: boolean },
): DeviceConfigureInput {
  if ("hub" in change)
    return change.hub
      ? { enabled: true, onboardingCompleted: true }
      : { enabled: false, agentAccessEnabled: false };
  return { agentAccessEnabled: change.agent };
}

/**
 * Sends one device change to every environment the section edits, each only while connected and
 * with the write grant read at send time. Resolves the labels of the environments it did not change.
 */
export async function configureDeviceSettings(
  targets: ReadonlyArray<DeviceSettingsTarget>,
  input: DeviceConfigureInput,
  io: {
    readonly canWrite: (environmentId: string) => boolean;
    readonly configure: (environmentId: string, input: DeviceConfigureInput) => Promise<boolean>;
  },
): Promise<ReadonlyArray<string>> {
  const results = await Promise.allSettled(
    targets.map(async (target) => {
      if (!target.connected || !io.canWrite(target.environmentId)) return false;
      return io.configure(target.environmentId, input);
    }),
  );
  return targets.flatMap((target, index) => {
    const result = results[index];
    return result?.status === "fulfilled" && result.value ? [] : [target.label];
  });
}

/** A local device host that is starting, installing or failed, as web lists it under the switches. */
export function deviceHostUpdates(state: DeviceServiceState | null) {
  if (state === null || state.hostStatus === "disabled") return [];
  return state.hosts.flatMap((host) => {
    if (host.kind !== "local") return [];
    const status = state.hostStatuses[host.id];
    if (!status || !["installing", "starting", "failed"].includes(status.status)) return [];
    return [
      {
        hostId: host.id,
        label: host.label,
        status: status.status as "installing" | "starting" | "failed",
        detail: status.detail ?? null,
        canRetry: status.status === "failed" && state.supportsHostRetry === true,
      },
    ];
  });
}
