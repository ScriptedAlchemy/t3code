import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { installer, writeCompanion } from "./featureCompanionFixture.ts";
import { NATIVE_INPUT_ACCESS_FILE } from "./NativeInput.ts";
import * as NativeInputAccess from "./NativeInputAccess.ts";
import {
  boot,
  nativeInputInstallation,
  nativePluginId,
  noSavedSelection,
  ordinaryPluginId,
  secondNativePluginId,
} from "./NativeInputAccess.testkit.ts";
import { holdFeatureSelectionLock } from "./pluginChangeLock.ts";

const observeOnly = { action: "set-level", level: "observe" } as const;
const environmentId = EnvironmentId.make("environment:mac");
const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeCrypto.layerDigest);

it.layer(layer)("native input access", (it) => {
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
        const stale = yield* Effect.flip(
          access.enable({ environmentId, id: "0".repeat(64) }, Effect.void),
        );
        expect(stale.message).toContain("changed");
        expect(access.current()).toBeUndefined();

        const full = yield* access.enable(host, Effect.void);
        expect(full.level).toBe("full");
        const observe = yield* access.setLevel(observeOnly, Effect.void);
        expect(observe.id).not.toBe(full.id);

        const restarted = yield* boot(baseDir);
        expect(restarted.current()).toEqual(observe);
        // Enabling again, as after an update, keeps the user's restriction.
        expect((yield* restarted.enable(host, Effect.void)).level).toBe("observe");

        expect(
          (yield* boot(baseDir, { uuid: "0A0A0A0A-0000-4000-8000-000000000B0B" })).current(),
        ).toBeUndefined();
        expect((yield* boot(baseDir, { userId: 502 })).current()).toBeUndefined();
        expect(
          (yield* boot(baseDir, {
            environmentId: EnvironmentId.make("environment:other"),
          })).current(),
        ).toBeUndefined();

        const raise = {
          action: "set-level",
          level: "full",
          environmentId,
          executionHost: host.id,
          grantId: observe.id,
        } as const;
        yield* Effect.flip(
          restarted.setLevel({ ...raise, executionHost: "0".repeat(64) }, Effect.void),
        );
        yield* Effect.flip(restarted.setLevel({ ...raise, grantId: full.id }, Effect.void));
        expect(restarted.current()).toEqual(observe);
        expect((yield* restarted.setLevel(raise, Effect.void)).level).toBe("full");
        yield* restarted.setLevel(observeOnly, Effect.void);
        yield* Effect.flip(restarted.setLevel(raise, Effect.void));
        expect(restarted.current()?.level).toBe("observe");
        yield* restarted.revoke(Effect.void);
        expect(restarted.current()).toBeUndefined();
        expect((yield* boot(baseDir)).current()).toBeUndefined();
        const again = yield* restarted.enable(host, Effect.void);
        expect(again).toMatchObject({ level: "full" });
        expect(again.id).not.toBe(full.id);
      }).pipe(Effect.scoped),
  );

  it.effect("binds the saved grant to the persisted environment on the same Mac", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const start = (baseDir: string) =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
          const id = yield* identity.getEnvironmentId;
          const access = yield* boot(baseDir, { environmentId: id });
          return { access, id, config };
        }).pipe(
          Effect.provide(
            ServerEnvironment.layerIdentity.pipe(
              Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
            ),
          ),
        );

      const base = yield* fs.makeTempDirectoryScoped();
      const first = yield* start(base);
      const full = yield* first.access.enable((yield* first.access.executionHost)!, Effect.void);
      const restarted = yield* start(base);
      expect(restarted.id).toBe(first.id);
      expect(restarted.access.current()).toEqual(full);

      const other = yield* fs.makeTempDirectoryScoped();
      const initialized = yield* start(other);
      expect(initialized.id).not.toBe(first.id);
      yield* fs.copyFile(
        first.config.stateDir + "/" + NATIVE_INPUT_ACCESS_FILE,
        initialized.config.stateDir + "/" + NATIVE_INPUT_ACCESS_FILE,
      );
      const separate = yield* start(other);
      expect(separate.id).toBe(initialized.id);
      expect(separate.access.current()).toBeUndefined();

      // Copying the complete state also preserves the environment's identity.
      const copy = yield* fs.makeTempDirectoryScoped();
      const target = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(copy, copy)),
      );
      yield* fs.copy(first.config.stateDir, target.stateDir, { overwrite: true });
      const restored = yield* start(copy);
      expect(restored.id).toBe(first.id);
      expect(restored.access.current()).toEqual(full);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { action: "enable", restrict: "revoke" },
    { action: "enable", restrict: "observe" },
    { action: "raise", restrict: "observe" },
    { action: "observe", restrict: "revoke" },
  ] as const)(
    "supersedes a stalled write and queued enable even if the caller disconnects (%j)",
    ({ action, restrict }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const saving = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        let stall = false;
        const access = yield* boot(baseDir).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              stall
                ? Deferred.succeed(saving, undefined).pipe(
                    Effect.andThen(Deferred.await(finish)),
                    Effect.andThen(fs.rename(from, to)),
                  )
                : fs.rename(from, to),
          }),
        );
        const host = (yield* access.executionHost)!;
        const enable = access.enable(host, Effect.void);
        if (action !== "enable") yield* enable;
        const observe = access.setLevel(observeOnly, Effect.void);
        if (action === "raise") yield* observe;
        const change =
          action === "enable"
            ? enable
            : action === "observe"
              ? observe
              : access.setLevel(
                  {
                    action: "set-level",
                    level: "full",
                    environmentId,
                    executionHost: host.id,
                    grantId: access.current()!.id,
                  },
                  Effect.void,
                );
        stall = true;
        const savingGrant = yield* Effect.forkChild(Effect.result(change));
        yield* Deferred.await(saving);
        const queued = yield* Effect.forkChild(Effect.result(enable), { startImmediately: true });
        const retired = yield* Deferred.make<void>();
        const retire = Deferred.succeed(retired, undefined).pipe(Effect.asVoid);
        const restriction =
          restrict === "observe"
            ? access.setLevel(observeOnly, retire).pipe(Effect.asVoid)
            : access.revoke(retire);
        const restricting = yield* Effect.forkChild(restriction, { startImmediately: true });
        const cancelling = yield* Effect.forkChild(Fiber.interrupt(restricting), {
          startImmediately: true,
        });
        const during = {
          level: access.current()?.level,
          pending: access.pendingRestriction(),
          retired: yield* Deferred.isDone(retired),
        };
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(cancelling);
        const level = action === "raise" ? "observe" : undefined;
        expect(during).toEqual({ level, pending: level ?? "revoke", retired: true });
        expect(Exit.hasInterrupts(yield* Fiber.await(restricting))).toBe(true);
        expect((yield* Fiber.join(savingGrant))._tag).toBe("Failure");
        expect((yield* Fiber.join(queued))._tag).toBe("Failure");
        expect(access.current()?.level).toBe(level);
        expect(access.pendingRestriction()).toBeUndefined();
        const restarted = yield* boot(baseDir);
        expect(restarted.current()).toEqual(access.current());
        expect(restarted.pendingRestriction()).toBeUndefined();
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
            fault === "observe" && to.endsWith("native-input-access.json")
              ? fs.rename(from, to + "/missing")
              : fs.rename(from, to),
          remove: (path, options) =>
            fault === "revoke" && path.endsWith("native-input-access.json")
              ? fs.remove(path + ".missing")
              : fs.remove(path, options),
        }),
      );
      const first = yield* start;
      const host = (yield* first.executionHost)!;
      yield* first.enable(host, Effect.void);
      fault = "observe";
      yield* Effect.flip(first.setLevel(observeOnly, Effect.void));
      expect(first.current()?.level).toBe("observe");
      yield* Effect.flip(first.setLevel(observeOnly, Effect.void));
      expect(first.pendingRestriction()).toBe("observe");
      const second = yield* start;
      expect(second.current()?.level).toBe("observe");
      expect(second.pendingRestriction()).toBe("observe");
      yield* Effect.flip(second.enable(host, Effect.void));
      fault = undefined;
      yield* second.setLevel(observeOnly, Effect.void);
      const third = yield* start;
      expect(third.current()?.level).toBe("observe");
      expect(third.pendingRestriction()).toBeUndefined();
      fault = "revoke";
      yield* Effect.flip(third.revoke(Effect.void));
      expect(third.current()).toBeUndefined();
      yield* Effect.flip(third.revoke(Effect.void));
      expect(third.pendingRestriction()).toBe("revoke");
      const fourth = yield* start;
      expect(fourth.current()).toBeUndefined();
      expect(fourth.pendingRestriction()).toBe("revoke");
      yield* Effect.flip(fourth.enable(host, Effect.void));
      fault = undefined;
      yield* fourth.revoke(Effect.void);
      const clean = yield* start;
      expect(clean.pendingRestriction()).toBeUndefined();
      expect(clean.current()).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "revokes only when companion selection disables, uninstalls or rolls away from a plugin that declares native input",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const action of ["disable", "uninstall", "rollback"] as const) {
          // A second plugin that declares it is treated exactly as the first.
          for (const pluginId of [nativePluginId, secondNativePluginId]) {
            const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
            const access = yield* boot(baseDir);
            const host = (yield* access.executionHost)!;
            yield* access.enable(host, Effect.void);
            const restricted = yield* access.setLevel(observeOnly, Effect.void);
            const companion = {
              pluginId,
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
            let stopped = 0;
            const services = {
              access,
              installed: nativeInputInstallation,
              previews: {
                endNativeInput: Effect.sync(() => {
                  stopped++;
                }),
              },
              installer: {
                ...noSavedSelection,
                overridden: false,
                manageCompanions: () => Effect.succeed(enabled),
              },
            };
            // A plugin that does not declare it changes like any other plugin.
            for (const ordinary of ["disable", "uninstall"] as const)
              yield* NativeInputAccess.manageCompanions(
                { action: ordinary, pluginId: ordinaryPluginId },
                services,
              );
            yield* NativeInputAccess.manageCompanions(
              { action: "enable", manifestSha256: companion.manifestSha256 },
              services,
            );
            yield* NativeInputAccess.manageCompanions({ action: "rollback" }, services);
            yield* NativeInputAccess.manageCompanions(
              { action: "uninstall", pluginId },
              { ...services, installer: { ...services.installer, overridden: true } },
            );
            expect(access.current()).toEqual(restricted);
            expect(stopped).toBe(0);
            yield* NativeInputAccess.manageCompanions(
              action === "rollback" ? { action } : { action, pluginId },
              {
                ...services,
                installer: {
                  ...noSavedSelection,
                  overridden: false,
                  // The installer revokes before it saves a selection without the plugin.
                  manageCompanions: (_input, revoke) =>
                    (revoke ?? Effect.void).pipe(Effect.as({ ...enabled, companions: [] })),
                },
              },
            );
            expect(stopped).toBe(1);
            expect(access.current()).toBeUndefined();
            yield* Effect.flip(access.enable(host, Effect.void));
            expect((yield* boot(baseDir)).current()).toBeUndefined();
          }
        }
      }).pipe(Effect.scoped),
  );

  it.effect("reads what a plugin declares from the saved selection when it is not running", () =>
    Effect.gen(function* () {
      const saved = {
        status: () =>
          Effect.succeed({ plugins: nativeInputInstallation.selection.plugins } as never),
      };
      const declares = (pluginId: string, installer: typeof saved = saved) =>
        NativeInputAccess.declaresNativeInput(pluginId, { installed: undefined, installer });
      expect(yield* declares(nativePluginId)).toBe(true);
      expect(yield* declares(secondNativePluginId)).toBe(true);
      expect(yield* declares(ordinaryPluginId)).toBe(false);
      expect(yield* declares("example/absent")).toBe(false);
      // A selection that cannot be read must not leave access on.
      const unreadable = {
        status: () => Effect.fail(new ProviderInstallationError({ problem: "unreadable" })),
      };
      expect(yield* declares(ordinaryPluginId, unreadable as never)).toBe(true);
    }),
  );

  it.effect.each(["uninstall", "revoke"] as const)(
    "%s deletes a grant that this start did not recognise",
    (action) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const first = yield* boot(baseDir);
        yield* first.enable((yield* first.executionHost)!, Effect.void);
        const access = yield* boot(baseDir, { uuid: "00000000-0000-4000-8000-000000000000" });
        expect(access.current()).toBeUndefined();
        const result = { companions: [], releases: [], canRollback: false, overridden: false };
        yield* action === "revoke"
          ? access.revoke(Effect.void)
          : NativeInputAccess.manageCompanions(
              { action, pluginId: nativePluginId },
              {
                access,
                installed: nativeInputInstallation,
                previews: { endNativeInput: Effect.void },
                installer: {
                  ...noSavedSelection,
                  overridden: false,
                  manageCompanions: () => Effect.succeed(result),
                },
              },
            );
        expect((yield* boot(baseDir)).current()).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.effect("drops access the command line removed before the plugin starts again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const access = yield* boot(baseDir);
      const { stateDir } = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
      );
      yield* access.enable((yield* access.executionHost)!, Effect.void);
      yield* access.revokeIfForgotten(Effect.void);
      expect(access.current()?.level).toBe("full");
      yield* fs.remove(stateDir + "/" + NATIVE_INPUT_ACCESS_FILE);
      yield* access.revokeIfForgotten(Effect.void);
      expect(access.current()).toBeUndefined();
      expect((yield* boot(baseDir)).current()).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect.each(["observe", "full"] as const)(
    "a running host does not save %s access again after the command line removed it",
    (level) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const access = yield* boot(baseDir);
        const { stateDir } = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
        );
        const host = (yield* access.executionHost)!;
        let grant = yield* access.enable(host, Effect.void);
        if (level === "full") grant = yield* access.setLevel(observeOnly, Effect.void);
        yield* fs.remove(stateDir + "/" + NATIVE_INPUT_ACCESS_FILE);
        const change =
          level === "observe"
            ? observeOnly
            : ({
                action: "set-level",
                level,
                environmentId,
                executionHost: host.id,
                grantId: grant.id,
              } as const);
        const denied = yield* Effect.flip(access.setLevel(change, Effect.void));
        expect(denied.message).toBe("Computer Use access is off.");
        expect(access.current()).toBeUndefined();
        const restarted = yield* boot(baseDir);
        expect(restarted.current()).toBeUndefined();
        expect(restarted.pendingRestriction()).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.effect.each(["enable", "raise", "observe"] as const)(
    "a delayed %s cannot save access from before a command-line disable and re-enable",
    (action) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const random = yield* SecureRandom.SecureRandom;
        const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const { stateDir } = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
        );
        const file = stateDir + "/" + NATIVE_INPUT_ACCESS_FILE;
        const source = yield* fs.makeTempDirectoryScoped();
        const { pin } = yield* writeCompanion(source, {
          nativeInput: true,
          pluginId: nativePluginId,
        });
        // Its own file system: the command line is another process.
        const cli = yield* installer(stateDir);
        yield* cli.enable(source, pin);

        const reached = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let stall: "id" | "marker" | undefined;
        const hold = (at: typeof stall) =>
          Effect.suspend(() => {
            if (stall !== at) return Effect.void;
            stall = undefined;
            return Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
            );
          });
        let lockedOut = false;
        const access = yield* boot(baseDir).pipe(
          Effect.provideService(SecureRandom.SecureRandom, {
            ...random,
            uuidV4: (() =>
              hold("id").pipe(Effect.andThen(random.uuidV4()))) as typeof random.uuidV4,
          }),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (path, text, options) =>
              (path === file + ".pending" ? hold("marker") : Effect.void).pipe(
                Effect.andThen(fs.writeFileString(path, text, options)),
              ),
            rename: (from, to) =>
              Effect.gen(function* () {
                if (to === file)
                  lockedOut = yield* holdFeatureSelectionLock(stateDir, 0, () => false).pipe(
                    Effect.scoped,
                    Effect.provide(NodeServices.layer),
                    Effect.isFailure,
                  );
                yield* fs.rename(from, to);
              }),
          }),
        );
        const host = (yield* access.executionHost)!;
        const enable = access.enable(host, Effect.void);
        if (action !== "enable") yield* enable;
        if (action === "raise") yield* access.setLevel(observeOnly, Effect.void);
        const change =
          action === "enable"
            ? enable
            : access.setLevel(
                action === "observe"
                  ? observeOnly
                  : {
                      action: "set-level",
                      level: "full",
                      environmentId,
                      executionHost: host.id,
                      grantId: access.current()!.id,
                    },
                Effect.void,
              );
        stall = action === "observe" ? "marker" : "id";
        const delayed = yield* Effect.forkChild(Effect.result(change));
        yield* Deferred.await(reached);
        yield* cli.disable(nativePluginId);
        yield* cli.enable(source, pin);
        yield* Deferred.succeed(resume, undefined);

        expect((yield* Fiber.join(delayed))._tag).toBe("Failure");
        expect(access.current()).toBeUndefined();
        const restarted = yield* boot(baseDir);
        expect(restarted.current()).toBeUndefined();
        expect(restarted.pendingRestriction()).toBeUndefined();

        // A new choice saves, and no selection change can run between its check and its write.
        const fresh = yield* enable;
        expect(lockedOut).toBe(true);
        expect((yield* boot(baseDir)).current()).toEqual(fresh);
        // So does one made while this server still remembers access the command line removed.
        yield* cli.disable(nativePluginId);
        yield* cli.enable(source, pin);
        const again = yield* enable;
        expect(again.id).not.toBe(fresh.id);
        expect((yield* boot(baseDir)).current()).toEqual(again);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps Disable effective through a failed save, installer error and retry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      let failRemove = true;
      const access = yield* boot(baseDir).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (path, options) =>
            failRemove && path.endsWith("native-input-access.json")
              ? fs.remove(path + ".missing")
              : fs.remove(path, options),
        }),
      );
      const host = (yield* access.executionHost)!;
      yield* access.enable(host, Effect.void);
      const error = new ProviderInstallationError({ problem: "Cannot read companion catalog." });
      const result = { companions: [], releases: [], canRollback: true, overridden: false };
      let attempts = 0;
      const disable = NativeInputAccess.manageCompanions(
        { action: "disable", pluginId: nativePluginId },
        {
          access,
          installed: nativeInputInstallation,
          previews: { endNativeInput: Effect.void },
          installer: {
            ...noSavedSelection,
            overridden: false,
            manageCompanions: () =>
              ++attempts === 1 ? Effect.fail(error) : Effect.succeed(result),
          },
        },
      );
      expect((yield* Effect.flip(disable)).message).toContain("could not be saved");
      expect(attempts).toBe(0);
      expect(access.companionDisabled()).toBe(true);
      expect(access.current()).toBeUndefined();
      const pending = yield* boot(baseDir);
      expect(pending.current()).toBeUndefined();
      expect(pending.pendingRestriction()).toBe("revoke");

      failRemove = false;
      expect(yield* Effect.flip(disable)).toBe(error);
      expect(access.pendingRestriction()).toBeUndefined();
      expect(access.current()).toBeUndefined();
      yield* Effect.flip(access.enable(host, Effect.void));
      expect((yield* boot(baseDir)).current()).toBeUndefined();
      expect(yield* disable).toEqual(result);
      expect(access.current()).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("cannot grant where no Mac and OS user can be identified", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const access = yield* boot(baseDir, { platform: "linux" });
      expect(yield* access.executionHost).toBeNull();
      const denied = yield* Effect.flip(
        access.enable({ environmentId, id: "0".repeat(64) }, Effect.void),
      );
      expect(denied.message).toContain("macOS");
      expect(access.current()).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});
