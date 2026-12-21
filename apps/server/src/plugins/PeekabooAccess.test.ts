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
import { PEEKABOO_PLUGIN_ID } from "./Peekaboo.ts";
import * as PeekabooAccess from "./PeekabooAccess.ts";

const observeOnly = { action: "set-level", level: "observe" } as const;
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
        const observe = yield* access.setLevel(observeOnly);
        expect(observe.id).not.toBe(full.id);

        const restarted = yield* boot(baseDir);
        expect(restarted.current()).toEqual(observe);
        // Enabling again, as after an update, keeps the user's restriction.
        expect((yield* restarted.enable(host)).level).toBe("observe");

        expect(
          (yield* boot(baseDir, { uuid: "0A0A0A0A-0000-4000-8000-000000000B0B" })).current(),
        ).toBeUndefined();
        expect((yield* boot(baseDir, { userId: 502 })).current()).toBeUndefined();

        const raise = {
          action: "set-level",
          level: "full",
          environmentId,
          executionHost: host.id,
          grantId: observe.id,
        } as const;
        yield* Effect.flip(restarted.setLevel({ ...raise, executionHost: "0".repeat(64) }));
        yield* Effect.flip(restarted.setLevel({ ...raise, grantId: full.id }));
        expect(restarted.current()).toEqual(observe);
        expect((yield* restarted.setLevel(raise)).level).toBe("full");
        yield* restarted.setLevel(observeOnly);
        yield* Effect.flip(restarted.setLevel(raise));
        expect(restarted.current()?.level).toBe("observe");
        yield* restarted.revoke;
        expect(restarted.current()).toBeUndefined();
        expect((yield* boot(baseDir)).current()).toBeUndefined();
        const again = yield* restarted.enable(host);
        expect(again).toMatchObject({ level: "full" });
        expect(again.id).not.toBe(full.id);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps failed restrictions across retries and restarts until the save succeeds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      let fault: "observe" | "revoke" | undefined;
      const start = boot(baseDir).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            fault === "observe" && to.endsWith("peekaboo-access.json")
              ? fs.rename(from, to + "/missing")
              : fs.rename(from, to),
          remove: (path, options) =>
            fault === "revoke" && path.endsWith("peekaboo-access.json")
              ? fs.remove(path + ".missing")
              : fs.remove(path, options),
        }),
      );
      const first = yield* start;
      const host = (yield* first.executionHost)!;
      yield* first.enable(host);
      fault = "observe";
      yield* Effect.flip(first.setLevel(observeOnly));
      expect(first.current()?.level).toBe("observe");
      yield* Effect.flip(first.setLevel(observeOnly));
      expect(first.pendingRestriction()).toBe("observe");
      const second = yield* start;
      expect(second.current()?.level).toBe("observe");
      expect(second.pendingRestriction()).toBe("observe");
      yield* Effect.flip(second.enable(host));
      fault = undefined;
      yield* second.setLevel(observeOnly);
      const third = yield* start;
      expect(third.current()?.level).toBe("observe");
      expect(third.pendingRestriction()).toBeUndefined();
      fault = "revoke";
      yield* Effect.flip(third.revoke);
      expect(third.current()).toBeUndefined();
      yield* Effect.flip(third.revoke);
      expect(third.pendingRestriction()).toBe("revoke");
      const fourth = yield* start;
      expect(fourth.current()).toBeUndefined();
      expect(fourth.pendingRestriction()).toBe("revoke");
      yield* Effect.flip(fourth.enable(host));
      fault = undefined;
      yield* fourth.revoke;
      const clean = yield* start;
      expect(clean.pendingRestriction()).toBeUndefined();
      expect(clean.current()).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("revokes only when companion selection disables or rolls away from Peekaboo", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const action of ["disable", "rollback"] as const) {
        const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const access = yield* boot(baseDir);
        const host = (yield* access.executionHost)!;
        yield* access.enable(host);
        const restricted = yield* access.setLevel(observeOnly);
        const companion = {
          pluginId: PEEKABOO_PLUGIN_ID,
          enabled: true,
          releaseId: "r1",
          manifestSha256: "a".repeat(64),
        };
        const enabled = {
          companions: [companion],
          releases: [],
          canRollback: true,
          overridden: false,
        };
        const stopped: string[] = [];
        const services = {
          access,
          previews: {
            endPlugin: (id: string) =>
              Effect.sync(() => {
                stopped.push(id);
              }),
          },
          installer: { manageCompanions: () => Effect.succeed(enabled) },
        };
        yield* PeekabooAccess.manageCompanions(
          { action: "disable", pluginId: "t3/other" },
          services,
        );
        yield* PeekabooAccess.manageCompanions(
          { action: "enable", manifestSha256: companion.manifestSha256 },
          services,
        );
        yield* PeekabooAccess.manageCompanions({ action: "rollback" }, services);
        expect(access.current()).toEqual(restricted);
        expect(stopped).toEqual([]);
        yield* PeekabooAccess.manageCompanions(
          action === "disable" ? { action, pluginId: PEEKABOO_PLUGIN_ID } : { action },
          {
            ...services,
            installer: {
              manageCompanions: (input) =>
                Effect.succeed(
                  input.action === "status" ? enabled : { ...enabled, companions: [] },
                ),
            },
          },
        );
        expect(stopped).toEqual([PEEKABOO_PLUGIN_ID]);
        expect(access.current()).toBeUndefined();
        yield* Effect.flip(access.enable(host));
        expect((yield* boot(baseDir)).current()).toBeUndefined();
      }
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
