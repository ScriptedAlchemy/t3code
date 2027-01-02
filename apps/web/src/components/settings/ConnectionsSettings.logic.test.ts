import { type DesktopUpdateState, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";

import { describe, expect, it } from "@rstest/core";
import {
  hasExternallyManagedPrimary,
  isServerNetworkAccessible,
  parseManualDesktopSshTarget,
  resolveLocalVersionStatusLabel,
  formatDesktopSshConnectionError,
} from "./ConnectionsSettings.logic";

describe("formatDesktopSshConnectionError", () => {
  it("explains the macOS permission check when SSH cannot reach the LAN", () => {
    expect(
      formatDesktopSshConnectionError(
        new Error("ssh: connect to host 192.168.0.164 port 22: No route to host"),
      ),
    ).toContain("Privacy & Security > Local Network");
    expect(formatDesktopSshConnectionError(new Error("Permission denied (publickey)."))).toBe(
      "Permission denied (publickey).",
    );
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

it("exposes desktop network controls only for the primary backend it started", () => {
  const primary = {
    id: PRIMARY_LOCAL_ENVIRONMENT_ID,
    label: "Local",
    httpBaseUrl: null,
    wsBaseUrl: null,
  };
  const wsl = { ...primary, id: "wsl:Ubuntu" };
  expect(hasExternallyManagedPrimary([{ ...wsl, externallyManaged: true }])).toBe(false);
  expect(hasExternallyManagedPrimary([primary, wsl])).toBe(false);
  expect(hasExternallyManagedPrimary([{ ...primary, externallyManaged: true }, wsl])).toBe(true);
});

describe("parseManualDesktopSshTarget", () => {
  it.each(["22", "۲۲", "٢٢"])("reads port %s as 22", (port) => {
    expect(parseManualDesktopSshTarget({ host: "example.com", username: "", port }).port).toBe(22);
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
