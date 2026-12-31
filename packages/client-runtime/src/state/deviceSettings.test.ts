import type { DeviceServiceState } from "@t3tools/contracts/device";
import { describe, expect, it } from "@rstest/core";

import {
  configureDeviceSettings,
  deviceConfigureInput,
  deviceHostUpdates,
  deviceHubReadiness,
  deviceSettingsControls,
  deviceToolStatus,
  type DeviceSettingsTarget,
} from "./deviceSettings.ts";

const target = (id: string, patch: Partial<DeviceSettingsTarget> = {}): DeviceSettingsTarget => ({
  environmentId: id,
  label: id.toUpperCase(),
  connected: true,
  canWrite: true,
  hubEnabled: true,
  ...patch,
});

const state = (patch: Partial<DeviceServiceState> = {}) =>
  ({
    hostStatus: "ready",
    hostStatuses: {},
    hosts: [
      {
        id: "local",
        kind: "local",
        label: "This Mac",
        tools: {
          hub: {
            runningVersion: null,
            requiredVersion: "2.0.0",
            installedVersions: ["1.9.0", "1.10.0"],
          },
          agent: {
            runningVersion: "0.5.0",
            requiredVersion: "0.5.0",
            installedVersions: ["0.5.0"],
          },
        },
      },
    ],
    supportsToolUpdate: true,
    supportsToolInspection: true,
    supportsHostRetry: true,
    ...patch,
  }) as unknown as DeviceServiceState;

const controls = (input: Partial<Parameters<typeof deviceSettingsControls>[0]> = {}) =>
  deviceSettingsControls({
    selected: target("a"),
    targets: [target("a"), target("b", { hubEnabled: false })],
    projectScope: false,
    state: state(),
    pending: null,
    managed: { hub: false, agent: false },
    ...input,
  });

describe("devices settings", () => {
  it("lets both switches change only with the write grant, a loaded idle state and no policy lock", () => {
    expect(controls()).toMatchObject({ hub: { disabled: false }, agent: { disabled: false } });
    expect(controls({ selected: target("a", { canWrite: false }) })).toMatchObject({
      hub: { disabled: true },
      agent: { disabled: true },
    });
    expect(controls({ state: null })).toMatchObject({
      hub: { disabled: true },
      agent: { disabled: true },
    });
    expect(controls({ pending: "check" })).toMatchObject({
      hub: { disabled: true },
      agent: { disabled: true },
    });
    expect(controls({ managed: { hub: true, agent: false } })).toMatchObject({
      hub: { disabled: true },
      agent: { disabled: false },
    });
    // A hub that is still starting holds both while it is busy.
    expect(controls({ state: state({ hostStatus: "starting" }) })).toMatchObject({
      hub: { disabled: true },
      agent: { disabled: true },
    });
  });

  it("keeps the hub environment-wide and needs some hub on for agent access, except in a project", () => {
    expect(controls({ projectScope: true })).toMatchObject({
      hub: { disabled: true },
      agent: { disabled: false },
    });
    const noHub = [target("a", { hubEnabled: false })];
    expect(controls({ targets: noHub, selected: noHub[0]! }).agent.disabled).toBe(true);
    // A project's own agent access does not wait for the device state.
    expect(
      controls({ targets: noHub, selected: noHub[0]!, projectScope: true, state: null }).agent
        .disabled,
    ).toBe(false);
  });

  it("asks the device service what web asks it", () => {
    expect(deviceConfigureInput({ hub: true })).toEqual({
      enabled: true,
      onboardingCompleted: true,
    });
    expect(deviceConfigureInput({ hub: false })).toEqual({
      enabled: false,
      agentAccessEnabled: false,
    });
    expect(deviceConfigureInput({ agent: true })).toEqual({ agentAccessEnabled: true });
  });

  it("changes every environment it may and names the ones it did not", async () => {
    const asked: string[] = [];
    const failed = await configureDeviceSettings(
      [target("a"), target("b"), target("c", { connected: false }), target("d")],
      { agentAccessEnabled: true },
      {
        // The grant is read at send time: b lost it after the screen rendered.
        canWrite: (id) => id !== "b",
        configure: async (id) => {
          asked.push(id);
          if (id === "d") throw new Error("offline");
          return true;
        },
      },
    );
    expect(asked).toEqual(["a", "d"]);
    expect(failed).toEqual(["B", "C", "D"]);
  });

  it("shows each tool's version and whether its required one is missing", () => {
    const tools = state().hosts[0]!.tools;
    expect(deviceToolStatus(tools, "hub")).toMatchObject({
      checked: true,
      version: "1.10.0",
      needsUpdate: true,
    });
    expect(deviceToolStatus(tools, "agent")).toMatchObject({
      checked: true,
      version: "0.5.0",
      needsUpdate: false,
    });
    expect(deviceToolStatus(undefined, "hub")).toEqual({ checked: false });
    expect(controls().tools.hub).toMatchObject({ canUpdate: true, canCheck: true });
    expect(controls().tools.agent.canUpdate).toBe(false);
    expect(controls({ state: state({ supportsToolUpdate: false }) }).tools.hub.canUpdate).toBe(
      false,
    );
    expect(controls({ selected: target("a", { canWrite: false }) }).tools.hub).toMatchObject({
      canUpdate: false,
      canCheck: false,
    });
  });

  it("lists local hosts that are starting or failed, with retry only where the host offers it", () => {
    const failing = state({
      hostStatus: "failed",
      hostStatuses: {
        local: { status: "failed", detail: "No Xcode" },
      } as unknown as DeviceServiceState["hostStatuses"],
    });
    expect(deviceHostUpdates(failing)).toEqual([
      { hostId: "local", label: "This Mac", status: "failed", detail: "No Xcode", canRetry: true },
    ]);
    expect(deviceHostUpdates({ ...failing, supportsHostRetry: false })[0]!.canRetry).toBe(false);
    expect(deviceHostUpdates(state({ hostStatus: "disabled" }))).toEqual([]);
    expect(deviceHostUpdates(null)).toEqual([]);
    expect(deviceHubReadiness(failing)).toEqual({ ready: false, busy: false });
  });
});
