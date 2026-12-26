import { expect } from "effect-rstest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PeekabooAccess from "./PeekabooAccess.ts";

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
    PeekabooAccess.layer.pipe(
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
  ).pipe(Effect.map((context) => Context.get(context, PeekabooAccess.PeekabooAccess)));
