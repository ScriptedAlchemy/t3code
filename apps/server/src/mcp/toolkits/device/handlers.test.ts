import type { DeviceHostSummary } from "@t3tools/contracts/device";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "effect-rstest";
import { openedDeviceSummary, resolveHostId } from "./handlers.ts";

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
    const result = { device: openedDeviceSummary(device, [device], session) };
    expect(result.device.id).toBe(session.deviceId);
    expect(
      compactT3McpToolOutput("device_open", result, { hostId: device.hostId, deviceId: device.id }),
    ).toEqual({
      activityTargets: [
        { kind: "device", ...session, platform: device.platform, name: device.name },
      ],
    });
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
