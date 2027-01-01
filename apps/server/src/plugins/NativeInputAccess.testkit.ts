import { expect } from "effect-rstest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { FeatureInstallation } from "@t3tools/plugin-api/installation";

import { nativeInputRelease } from "../../testkit/FeatureTools.ts";
import * as NativeInputAccess from "./NativeInputAccess.ts";

/** Two plugins that declare native input, and one with the same tools that does not. */
export const nativePluginId = nativeInputRelease.pluginId;
export const secondNativePluginId = "example/other-windows";
export const ordinaryPluginId = "example/ordinary";
const { nativeInput: _declared, ...ordinaryRelease } = nativeInputRelease;
/** What the server runs in these tests. Nothing but a release's declaration marks a plugin. */
export const nativeInputInstallation: FeatureInstallation = {
  selection: {
    format: 1,
    plugins: [
      { enabled: true, release: nativeInputRelease },
      { enabled: true, release: { ...nativeInputRelease, pluginId: secondNativePluginId } },
      { enabled: true, release: { ...ordinaryRelease, pluginId: ordinaryPluginId } },
    ],
  },
  webFiles: new Map(),
  nodeFiles: new Map(),
  unavailable: [],
  resourceRoots: new Map(),
  companionUses: new Map(),
};
/** No saved selection, so only the running installation says what a plugin declares. */
export const noSavedSelection = { status: () => Effect.undefined };

const environmentId = EnvironmentId.make("environment:mac");
const ioreg = (uuid: string) =>
  `+-o J316sAP  <class IOPlatformExpertDevice>\n    "IOPlatformUUID" = "${uuid}"\n`;

interface Host {
  readonly environmentId?: EnvironmentId;
  readonly platform?: NodeJS.Platform;
  readonly userId?: number;
  readonly uuid?: string;
}

export const boot = (baseDir: string, host: Host = {}) =>
  Layer.build(
    NativeInputAccess.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(baseDir, baseDir),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(host.environmentId ?? environmentId),
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              expect(input.command).toBe("/usr/sbin/ioreg");
              return Effect.succeed({
                stdout: ioreg(host.uuid ?? "6F1B2C3D-0000-4000-8000-00000000A11E"),
                stderr: "",
                code: 0,
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              } as ProcessRunner.ProcessRunOutput);
            },
          }),
          Layer.succeed(HostProcess.Platform, host.platform ?? "darwin"),
          Layer.succeed(HostProcess.UserId, host.userId ?? 501),
          Layer.succeed(HostProcess.Hostname, "studio"),
        ),
      ),
    ),
  ).pipe(Effect.map((context) => Context.get(context, NativeInputAccess.NativeInputAccess)));
