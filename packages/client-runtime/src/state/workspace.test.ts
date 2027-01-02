import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@rstest/core";

import {
  leftOutEnvironmentIds,
  projectWorkspaceState,
  type WorkspaceEnvironment,
  workspaceConnectionStatusPresentation,
} from "./workspace.ts";

function machine(id: string, overrides: Partial<WorkspaceEnvironment>): WorkspaceEnvironment {
  return {
    environmentId: id as EnvironmentId,
    environmentLabel: id,
    displayUrl: id,
    isRelayManaged: false,
    isEnabled: true,
    isPinned: false,
    connectionState: "connecting",
    connectionError: null,
    connectionErrorTraceId: null,
    ...overrides,
  };
}

describe("leftOutEnvironmentIds", () => {
  const laptop = machine("laptop", { isExpectedOffline: true });

  it("leaves out an expected-offline machine next to one that can connect", () => {
    expect(
      leftOutEnvironmentIds([laptop, machine("server", { connectionState: "connected" })]),
    ).toEqual(new Set([laptop.environmentId]));
  });

  it("keeps an expected-offline machine when the other one awaits approval", () => {
    const pending = machine("server", { connectionState: "reconnecting", awaitingApproval: true });
    expect(leftOutEnvironmentIds([laptop, pending])).toEqual(new Set());
  });
});

describe("workspaceConnectionStatusPresentation", () => {
  it("reports a connected machine's sync only while the list waits for it", () => {
    const state = projectWorkspaceState({
      isReady: true,
      networkStatus: "online",
      environments: [machine("server", { connectionState: "connected" })],
      shellSummary: { hasSnapshot: true, hasSynchronizingShell: true, firstError: null },
      hasSyncingConnectedEnvironment: true,
    });
    const status = (quietSync: boolean) =>
      workspaceConnectionStatusPresentation(state, undefined, false, quietSync);
    expect(status(false)?.label).toBe("Syncing threads...");
    expect(status(true)).toBeNull();
  });

  it("does not call the device offline while a machine is connected", () => {
    const project = (environments: ReadonlyArray<WorkspaceEnvironment>) =>
      projectWorkspaceState({
        isReady: true,
        networkStatus: "offline",
        environments,
        shellSummary: { hasSnapshot: true, hasSynchronizingShell: false, firstError: null },
        hasSyncingConnectedEnvironment: false,
      });
    const answering = project([
      machine("server", { connectionState: "connected" }),
      machine("laptop", { connectionState: "offline" }),
    ]);
    expect(answering.hasReadyEnvironment).toBe(true);
    expect(workspaceConnectionStatusPresentation(answering)).toBeNull();
    // A machine that never connects does not hold a notice up beside one that is connected.
    const beside = projectWorkspaceState({
      isReady: true,
      networkStatus: "online",
      environments: [
        machine("server", { connectionState: "connected" }),
        machine("unreachable", { connectionState: "reconnecting", connectionError: "No route." }),
      ],
      shellSummary: { hasSnapshot: true, hasSynchronizingShell: false, firstError: null },
      hasSyncingConnectedEnvironment: false,
    });
    expect(workspaceConnectionStatusPresentation(beside)).toBeNull();
    const alone = project([machine("server", { connectionState: "offline" })]);
    expect(workspaceConnectionStatusPresentation(alone)?.label).toBe("You are offline");
  });
});
