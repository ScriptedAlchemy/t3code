import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type DeviceHostSummary,
  type DeviceServiceState,
} from "@t3tools/contracts";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../../../config.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import { layerStandard, resolveHostId } from "./handlers.ts";
import { DeviceStandardToolkit } from "./tools.ts";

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
  it.effect(
    "retains the opened session identity when the device listing still has a preboot id",
    () => {
      const threadId = ThreadId.make("device-follow");
      const session = {
        threadId,
        hostId: device.hostId,
        deviceId: "booted-device",
        platform: device.platform,
        openedAt: "2026-10-23T00:00:00Z",
      };
      const unusedReadinessOperation = Effect.die(
        "device_open checks readiness and opens through DeviceService",
      );
      const stale: DeviceServiceState = {
        hostStatus: "ready",
        hostStatuses: { local: { status: "ready" } },
        hosts,
        devices: [device],
        sessions: [],
        onboardingCompleted: true,
        agentAccessEnabled: true,
        hubBasePath: "/devices",
        revision: 1,
      };
      return Effect.gen(function* () {
        const toolkit = yield* DeviceStandardToolkit.pipe(
          Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
        );
        const results = yield* toolkit
          .handle("device_open", { platform: "ios" })
          .pipe(Stream.unwrap, Stream.runCollect);
        const result = results.at(-1)?.result;
        expect(result).toMatchObject({ device: { hostId: session.hostId, id: session.deviceId } });
        expect(compactT3McpToolOutput("device_open", result)).toEqual({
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
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment-1"),
          requestNamespace: "provider-session-1",
          thread: {
            threadId,
            providerSessionId: "provider-session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["device"] as const),
          issuedAt: 1,
        }),
        Effect.provide(
          Layer.mergeAll(
            liveThreadsLayer,
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(DeviceService.DeviceService)({
              agentClaims: () => Effect.succeed([]),
              list: Effect.succeed(stale),
              state: Effect.succeed(stale),
              agentReadinessIfSupported: () =>
                Effect.succeed({
                  hostId: device.hostId,
                  nodePath: process.execPath,
                  hub: { origin: "http://127.0.0.1:1" },
                  agentDevice: null,
                  helpers: { serveSimAxSettings: null, serveSimCli: null },
                  devices: {
                    list: unusedReadinessOperation,
                    boot: () => unusedReadinessOperation,
                    attach: () => unusedReadinessOperation,
                    shutdown: () => unusedReadinessOperation,
                    screenshot: () => unusedReadinessOperation,
                  },
                  run: () => unusedReadinessOperation,
                }),
              open: () => Effect.succeed(session),
              agentTarget: () =>
                Effect.succeed({ agentDeviceId: null, session: "session", args: [] }),
              agentLauncher: () => Effect.succeedSome("/devices/agent-device"),
            }),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-target-" }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
      );
    },
  );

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
