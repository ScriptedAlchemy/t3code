import type { DeviceHostSummary } from "@t3tools/contracts";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import { resolveHostId, resolveOpenedDevice } from "./handlers.ts";

const device = {
  hostId: "local",
  id: "ABCD-1234",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};

const hosts = [
  { id: "local", label: "This machine" },
  { id: "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d", label: "oliverMac" },
  { id: "mini-1", label: "Mac mini" },
  { id: "mini-2", label: "Mac mini" },
].map((host): DeviceHostSummary => ({
  ...host,
  kind: host.id === "local" ? "local" : "ssh",
  platforms: [],
  hubInstalled: true,
  agentDeviceInstalled: true,
}));

describe("device tool helpers", () => {
  it("retains the opened session identity when the device listing still has a preboot id", () => {
    const session = { hostId: device.hostId, deviceId: "booted-device" };
    const opened = resolveOpenedDevice(session, [device], device);
    expect(opened).toMatchObject({ hostId: session.hostId, id: session.deviceId });
    expect(compactT3McpToolOutput("device_open", { device: opened })).toEqual({
      activityTargets: [
        {
          kind: "device",
          hostId: session.hostId,
          deviceId: session.deviceId,
          platform: device.platform,
          name: device.name,
        },
      ],
    });
    const refreshed = { ...opened, name: "Current device name" };
    expect(
      resolveOpenedDevice(session, [{ ...opened, hostId: "other" }, refreshed], device),
    ).toEqual(refreshed);
  });

  it.effect("resolves a host by exact id or case-insensitive label", () =>
    Effect.gen(function* () {
      const mac = "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d";
      expect(yield* resolveHostId(hosts, undefined)).toBeUndefined();
      expect(yield* resolveHostId([...hosts, { ...hosts[1]!, label: "local" }], "local")).toBe(
        "local",
      );
      expect(yield* resolveHostId(hosts, mac)).toBe(mac);
      expect(yield* resolveHostId(hosts, "olivermac")).toBe(mac);
    }),
  );
});
