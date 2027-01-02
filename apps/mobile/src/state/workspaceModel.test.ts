import { type EnvironmentShellSummary } from "@t3tools/client-runtime/state/shell";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "effect-rstest";
import * as Option from "effect/Option";

import { projectWorkspaceState } from "./workspaceModel";
import { projectEnvironmentConnectionSummary as projectWorkspaceEnvironment } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentPresentation } from "./environments";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function environment(
  phase: EnvironmentPresentation["connection"]["phase"],
): EnvironmentPresentation {
  const connectionId = `bearer:${ENVIRONMENT_ID}`;
  return {
    environmentId: ENVIRONMENT_ID,
    label: "Julius's MacBook Pro",
    displayUrl: "https://environment.example.test",
    relayManaged: false,
    pinned: false,
    entry: {
      target: new BearerConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Julius's MacBook Pro",
        connectionId,
      }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId: ENVIRONMENT_ID,
          label: "Julius's MacBook Pro",
          httpBaseUrl: "https://environment.example.test",
          wsBaseUrl: "wss://environment.example.test",
        }),
      ),
      enabled: true,
    },
    connection: {
      phase,
      error: phase === "error" ? "Connection failed." : null,
      traceId: phase === "error" ? "trace-1" : null,
    },
    serverConfig: null,
    refusedRouteIds: [],
  };
}

const EMPTY_SHELL_SUMMARY: EnvironmentShellSummary = {
  hasSnapshot: false,
  hasSynchronizingShell: false,
  firstError: null,
};

const CACHED_SHELL_SUMMARY: EnvironmentShellSummary = {
  ...EMPTY_SHELL_SUMMARY,
  hasSnapshot: true,
  hasSynchronizingShell: true,
};

describe("mobile workspace projection", () => {
  it("reports offline only while no environment is connected", () => {
    const project = (phase: EnvironmentPresentation["connection"]["phase"]) =>
      projectWorkspaceState({
        isReady: true,
        networkStatus: "offline",
        environments: [projectWorkspaceEnvironment(ENVIRONMENT_ID, environment(phase))],
        shellSummary: EMPTY_SHELL_SUMMARY,
        hasSyncingConnectedEnvironment: false,
      });

    // The device's report is often wrong, and a connected environment is the better witness.
    const connected = project("connected");
    expect(connected.connectionState).toBe("connected");
    expect(connected.hasReadyEnvironment).toBe(true);

    const offline = project("offline");
    expect(offline.connectionState).toBe("offline");
    expect(offline.networkStatus).toBe("offline");
    expect(offline.hasReadyEnvironment).toBe(false);
  });

  it("keeps retained snapshots visible while reconnecting without claiming readiness", () => {
    const environments = [projectWorkspaceEnvironment(ENVIRONMENT_ID, environment("reconnecting"))];
    const state = projectWorkspaceState({
      isReady: true,
      networkStatus: "online",
      environments,
      shellSummary: CACHED_SHELL_SUMMARY,
      hasSyncingConnectedEnvironment: false,
    });

    expect(state.hasLoadedShellSnapshot).toBe(true);
    expect(state.hasPendingShellSnapshot).toBe(true);
    expect(state.hasSyncingConnectedEnvironment).toBe(false);
    expect(state.hasReadyEnvironment).toBe(false);
    expect(state.connectionState).toBe("reconnecting");
  });
});
