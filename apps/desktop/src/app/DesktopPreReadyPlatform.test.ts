import { assert, describe, it } from "effect-rstest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, rs } from "@rstest/core";

const {
  appendSwitchMock,
  getSwitchValueMock,
  hasSwitchMock,
  registerSchemesMock,
  setDesktopNameMock,
  mkdirSyncMock,
  writeFileSyncMock,
  renameSyncMock,
  copyFileSyncMock,
  execFileSyncMock,
  readFileSyncMock,
  symlinkSyncMock,
  readlinkSyncMock,
} = rs.hoisted(() => ({
  appendSwitchMock: rs.fn(),
  getSwitchValueMock: rs.fn(),
  hasSwitchMock: rs.fn(),
  registerSchemesMock: rs.fn(),
  setDesktopNameMock: rs.fn(),
  mkdirSyncMock: rs.fn(),
  writeFileSyncMock: rs.fn(),
  renameSyncMock: rs.fn(),
  copyFileSyncMock: rs.fn(),
  execFileSyncMock: rs.fn(),
  readFileSyncMock: rs.fn(),
  symlinkSyncMock: rs.fn(),
  readlinkSyncMock: rs.fn(),
}));

rs.mock("electron", () => ({
  app: {
    on: rs.fn(),
    once: rs.fn(),
    setDesktopName: setDesktopNameMock,
    getVersion: () => "0.0.37",
    isPackaged: true,
    getAppPath: () => "/tmp/.mount_T3/resources/app.asar",
    commandLine: {
      appendSwitch: appendSwitchMock,
      getSwitchValue: getSwitchValueMock,
      hasSwitch: hasSwitchMock,
    },
  },
  protocol: {
    registerSchemesAsPrivileged: registerSchemesMock,
  },
}));

rs.mock("node:fs", () => ({
  readFileSync: readFileSyncMock,
  existsSync: () => false,
  mkdirSync: mkdirSyncMock,
  writeFileSync: writeFileSyncMock,
  renameSync: renameSyncMock,
  copyFileSync: copyFileSyncMock,
  symlinkSync: symlinkSyncMock,
  readlinkSync: readlinkSyncMock,
}));

rs.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
}));

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

const layerPrimaryLinuxStartup = (config: Record<string, string>) =>
  Layer.effectDiscard(DesktopPreReadyPlatform.configureAfterSingleInstanceLock()).pipe(
    Layer.provide(DesktopPreReadyPlatform.layer),
    Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
    Layer.provide(DesktopConfig.layerTest(config)),
  );

describe("DesktopPreReadyPlatform", () => {
  beforeEach(() => {
    appendSwitchMock.mockReset();
    getSwitchValueMock.mockReset();
    hasSwitchMock.mockReset();
    registerSchemesMock.mockReset();
    setDesktopNameMock.mockReset();
    mkdirSyncMock.mockReset();
    writeFileSyncMock.mockReset();
    renameSyncMock.mockReset();
    copyFileSyncMock.mockReset();
    execFileSyncMock.mockReset();
    readFileSyncMock.mockReset().mockReturnValue("{}");
    symlinkSyncMock.mockReset();
    readlinkSyncMock.mockReset();
  });

  it.effect(
    "does not write the Linux desktop entry, icon, URL handler, or scale factor before acquiring the single-instance lock",
    () => {
      rs.stubEnv("VITE_DEV_SERVER_URL", "");
      rs.stubEnv("T3CODE_HOME", "/home/alice/.t3-desktop");
      hasSwitchMock.mockImplementation((name: string) => name === "force-device-scale-factor");
      getSwitchValueMock.mockImplementation((name: string) =>
        name === "force-device-scale-factor" ? "2.5" : "",
      );

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: "/Applications/T3-Code-Nightly.AppImage",
                  APPIMAGE_SILENT_INSTALL: "true",
                  T3CODE_HOME: "/home/alice/.t3-desktop",
                }),
              ),
            ),
          );
          assert.equal(mkdirSyncMock.mock.calls.length, 0);
          assert.equal(writeFileSyncMock.mock.calls.length, 0);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => rs.unstubAllEnvs())));
    },
  );

  it.effect.each([
    { previousEntry: undefined, label: "missing" },
    { previousEntry: 'Exec="/Applications/deleted-previous.AppImage" %U', label: "stale" },
  ])("prepares a $label Linux desktop entry before startup yields", ({ previousEntry }) => {
    rs.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    let desktopName = "t3code.desktop";
    let desktopEntry = previousEntry;
    let stagedEntry: string | undefined;
    let iconInstalled = false;
    let handler: string | undefined;
    const iconSource = "/tmp/.mount_T3/resources/app.asar/apps/desktop/prod-resources/icon.png";
    const iconPath = "/xdg/icons/com.t3tools.T3Code.desktop.png";
    const iconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    readFileSyncMock.mockImplementation((path: string) => {
      if (path === iconSource) return iconBytes;
      return "{}";
    });
    setDesktopNameMock.mockImplementation((name: string) => {
      desktopName = name;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      if (path.endsWith(".tmp")) stagedEntry = String(contents);
      if (path === "/xdg/com.t3tools.T3Code/open-url") handler = String(contents);
      if (path === iconPath) iconInstalled = Buffer.compare(Buffer.from(contents), iconBytes) === 0;
    });
    renameSyncMock.mockImplementation((_from: string, to: string) => {
      if (to === "/xdg/applications/com.t3tools.T3Code.desktop") desktopEntry = stagedEntry;
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const portalIdentity = Promise.resolve().then(() => ({
          desktopName,
          desktopEntry,
          iconInstalled,
          handler,
        }));
        yield* Layer.build(
          layerPrimaryLinuxStartup({
            XDG_DATA_HOME: "/xdg",
            APPIMAGE: "/Applications/current.AppImage",
            T3CODE_HOME: " ~/.t3-desktop ",
          }),
        );
        const identity = yield* Effect.promise(() => portalIdentity);
        assert.equal(identity.desktopName, "com.t3tools.T3Code.desktop");
        assert.include(identity.desktopEntry ?? "", "Exec=/xdg/com.t3tools.T3Code/open-url %U");
        assert.include(identity.handler ?? "", "app='/Applications/current.AppImage'");
        assert.include(identity.handler ?? "", "T3CODE_HOME='/home/alice/.t3-desktop'");
        assert.include(identity.desktopEntry ?? "", "Name=T3 Code (Beta)");
        assert.include(identity.desktopEntry ?? "", "StartupNotify=true");
        assert.include(identity.desktopEntry ?? "", "MimeType=x-scheme-handler/t3code;");
        assert.include(
          identity.desktopEntry ?? "",
          "Icon=/xdg/icons/com.t3tools.T3Code.desktop.png",
        );
        assert.equal(
          copyFileSyncMock.mock.calls.length,
          0,
          "icon must not be copied out of the app bundle",
        );
        assert.isTrue(identity.iconInstalled, "icon must be written from the bundled bytes");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => rs.unstubAllEnvs())));
  });

  it.effect.each([{ relaunchedByUpdater: "true", restored: true }])(
    "restores the versioned AppImage path an update removed (updater relaunch: $relaunchedByUpdater)",
    ({ relaunchedByUpdater, restored }) => {
      rs.stubEnv("VITE_DEV_SERVER_URL", "");
      getSwitchValueMock.mockReturnValue("");
      const entryPath = "/xdg/applications/com.t3tools.T3Code.desktop";
      const files = new Map([[entryPath, "Exec=/Applications/T3-Code-0.1.8-x86_64.AppImage %U\n"]]);
      readFileSyncMock.mockImplementation((path: string) => files.get(path) ?? "{}");
      writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
        files.set(path, String(contents));
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            layerPrimaryLinuxStartup({
              XDG_DATA_HOME: "/xdg",
              APPIMAGE: "/Applications/T3-Code-x86_64.AppImage",
              APPIMAGE_SILENT_INSTALL: relaunchedByUpdater,
            }),
          );
          assert.deepEqual(
            symlinkSyncMock.mock.calls,
            restored
              ? [["T3-Code-x86_64.AppImage", "/Applications/T3-Code-0.1.8-x86_64.AppImage"]]
              : [],
          );
          assert.include(
            files.get("/xdg/com.t3tools.T3Code/open-url"),
            "app='/Applications/T3-Code-x86_64.AppImage'",
          );
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => rs.unstubAllEnvs())));
    },
  );

  it.effect("keeps the .deb entry on the link a running instance registered", () => {
    rs.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    const execPath = process.execPath;
    process.execPath = "/opt/T3 Code (Beta)/t3code";
    readlinkSyncMock.mockReturnValue(process.execPath);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(layerPrimaryLinuxStartup({ XDG_DATA_HOME: "/xdg" }));
        const entry = writeFileSyncMock.mock.calls.find(([path]) => path.endsWith(".tmp"))?.[1];
        assert.include(String(entry), "Exec=/xdg/com.t3tools.T3Code/t3code %U");
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.execPath = execPath;
          rs.unstubAllEnvs();
        }),
      ),
    );
  });

  it.effect("ignores a relative XDG_DATA_HOME for the Linux desktop entry", () => {
    rs.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(layerPrimaryLinuxStartup({ XDG_DATA_HOME: "data" }));
        assert.equal(
          renameSyncMock.mock.calls[0]?.[1],
          "/home/alice/.local/share/applications/com.t3tools.T3Code.desktop",
        );
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => rs.unstubAllEnvs())));
  });
});
