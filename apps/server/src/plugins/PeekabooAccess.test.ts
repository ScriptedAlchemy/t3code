import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PeekabooAccess from "./PeekabooAccess.ts";

const environmentId = EnvironmentId.make("environment:mac");
const ioreg = (uuid: string) =>
  `+-o J316sAP  <class IOPlatformExpertDevice>\n    "IOPlatformUUID" = "${uuid}"\n`;

interface Host {
  readonly platform?: NodeJS.Platform;
  readonly userId?: number;
  readonly uuid?: string;
}

const boot = (baseDir: string, host: Host = {}) =>
  Layer.build(
    PeekabooAccess.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(baseDir, baseDir),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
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

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.layer(layer)("Peekaboo access", (it) => {
  it.effect(
    "keeps one explicit grant for this Mac and user across restarts and later restrictions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const access = yield* boot(baseDir);
        // Installing or starting never grants access.
        expect(access.current()).toBeUndefined();
        const host = yield* access.executionHost;
        expect(host).toMatchObject({ environmentId, name: "studio" });
        if (host === null) return;
        expect(host.id).not.toContain("6F1B2C3D");
        const stale = yield* Effect.flip(access.enable({ environmentId, id: "0".repeat(64) }));
        expect(stale.message).toContain("changed");
        expect(access.current()).toBeUndefined();

        const full = yield* access.enable(host);
        expect(full.level).toBe("full");
        const observe = yield* access.setLevel("observe");
        expect(observe.id).not.toBe(full.id);

        const restarted = yield* boot(baseDir);
        expect(restarted.current()).toEqual(observe);
        // Enabling again, as after an update, keeps the user's restriction.
        expect((yield* restarted.enable(host)).level).toBe("observe");

        expect(
          (yield* boot(baseDir, { uuid: "0A0A0A0A-0000-4000-8000-000000000B0B" })).current(),
        ).toBeUndefined();
        expect((yield* boot(baseDir, { userId: 502 })).current()).toBeUndefined();

        yield* restarted.revoke;
        expect(restarted.current()).toBeUndefined();
        expect((yield* boot(baseDir)).current()).toBeUndefined();
        const again = yield* restarted.enable(host);
        expect(again).toMatchObject({ level: "full" });
        expect(again.id).not.toBe(full.id);
      }).pipe(Effect.scoped),
  );

  it.effect("cannot grant where no Mac and OS user can be identified", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const access = yield* boot(baseDir, { platform: "linux" });
      expect(yield* access.executionHost).toBeNull();
      const denied = yield* Effect.flip(access.enable({ environmentId, id: "0".repeat(64) }));
      expect(denied.message).toContain("macOS");
      expect(access.current()).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});
