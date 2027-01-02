// oxlint-disable effecttsgo/node-builtin-import -- Answers a login challenge from a real local server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeProcess from "node:process";
import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import {
  SERVER_EXIT_CODE_PORT_IN_USE,
  SERVER_EXIT_CODE_RESTART_REQUESTED,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
} from "@t3tools/contracts/desktopBootstrap";
import { lanDiscoveryProofMessage } from "@t3tools/contracts/lanDiscovery";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "effect-rstest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { rs } from "@rstest/core";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../app/DesktopLifecycle.ts";
import * as DesktopShutdown from "../app/DesktopShutdown.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import {
  DEFAULT_BACKEND_READINESS_TIMEOUT,
  type DesktopBackendStartConfig,
} from "./DesktopBackendManager.ts";

// These backends use synthetic PIDs; never spawn the native recovery worker against them.
rs.mock("./DesktopBackendRecoveryProcess.ts", () => ({
  make: () => ({ track: async () => undefined }),
}));

// Models the spawner's release for a backend that ignores SIGTERM, without OS signals.
const makeFakeBackendProcess = Effect.fn("test.makeFakeBackendProcess")(function* () {
  const started = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const signals = yield* Queue.unbounded<"SIGTERM" | "SIGKILL">();
  let running = false;
  const killWait = Duration.seconds(1);
  const exit = Effect.sync(() => {
    running = false;
  }).pipe(Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))), Effect.asVoid);
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") {
          return yield* Effect.die("Expected a standard backend command");
        }
        const terminateGrace = Duration.fromInputUnsafe(command.options.forceKillAfter ?? 0);
        running = true;
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Queue.offer(signals, "SIGTERM");
            yield* Effect.sleep(terminateGrace);
            yield* Queue.offer(signals, "SIGKILL");
            yield* Effect.sleep(killWait);
            yield* exit;
          }),
        );
        yield* Deferred.succeed(started, undefined);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          exitCode: Deferred.await(exited),
          exitStatus: Effect.map(Deferred.await(exited), (code) => ({
            _tag: "Exited",
            code,
          })),
          isRunning: Effect.sync(() => running),
          kill: () => exit,
          unref: Effect.succeed(Effect.void),
        });
      }),
    ),
  );
  return {
    layer,
    started: Deferred.await(started),
    signals,
    isRunning: Effect.sync(() => running),
    killWait,
  };
});

const runningConfig = {
  executablePath: "/electron",
  args: [],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: {},
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3774,
    t3Home: "/tmp/t3",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: false,
  preflightFailure: Option.none(),
} satisfies DesktopBackendStartConfig;

const exitsWithStateDirOwned = ChildProcessSpawner.make(() =>
  Effect.succeed(
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(123),
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED)),
      exitStatus: Effect.succeed({
        _tag: "Exited",
        code: ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
      }),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    }),
  ),
);

const makeSharedHome = Effect.fn("test.makeSharedHome")(function* (locked = true) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-pool-" });
  const stateDir = path.join(homeDirectory, "userdata");
  yield* fs.makeDirectory(stateDir);
  const lock = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
  yield* Effect.addFinalizer(() => Effect.sync(() => lock.close()));
  if (locked) lock.exec("BEGIN EXCLUSIVE;");
  return { homeDirectory, ownerRuntimePath: path.join(stateDir, "server-runtime.json") };
});

function layerPool(
  labelRef: Ref.Ref<string>,
  options: {
    readonly homeDirectory?: string;
    readonly config?: DesktopBackendStartConfig;
    readonly resolvePrimary?: Effect.Effect<DesktopBackendStartConfig>;
    readonly onMainContentsCommand?: (
      command: DesktopWindow.MainWindowContentsCommand,
    ) => Effect.Effect<void>;
    readonly fileSystem?: Partial<FileSystem.FileSystem>;
    readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly httpClient?: HttpClient.HttpClient;
    readonly onReady?: Effect.Effect<void>;
    readonly backend?: Effect.Success<ReturnType<typeof makeFakeBackendProcess>>;
    readonly state?: DesktopState.DesktopState["Service"];
    readonly relaunch?: DesktopLifecycle.DesktopLifecycle["Service"]["relaunch"];
    readonly onErrorBox?: (title: string, content: string) => Effect.Effect<void>;
    readonly onMessageBox?: ElectronDialog.ElectronDialog["Service"]["showMessageBox"];
    readonly onQuit?: Effect.Effect<void>;
    readonly configuredPort?: string;
    readonly serverExposure?: Partial<DesktopServerExposure.DesktopServerExposure["Service"]>;
    readonly net?: Partial<NetService.NetServiceShape>;
  } = {},
): Layer.Layer<
  | DesktopAppSettings.DesktopAppSettings
  | DesktopBackendPool.DesktopBackendPool
  | DesktopState.DesktopState
> {
  const homeDirectory = options.homeDirectory ?? "/test-home";
  return DesktopBackendPool.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory,
          platform: "linux",
          processArch: "x64",
          appVersion: "1.2.3",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            DesktopConfig.layerTest({
              T3CODE_HOME: homeDirectory,
              ...(options.configuredPort && { T3CODE_PORT: options.configuredPort }),
            }),
          ),
          Layer.provideMerge(
            Layer.merge(
              Path.layer,
              FileSystem.layerNoop(options.fileSystem ?? { exists: () => Effect.succeed(true) }),
            ),
          ),
          Layer.orDie,
        ),
        options.backend?.layer ??
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            options.spawner ??
              ChildProcessSpawner.make(() => Effect.die("unexpected child process spawn")),
          ),
        Layer.succeed(
          HttpClient.HttpClient,
          options.httpClient ??
            HttpClient.make((request) =>
              options.backend === undefined
                ? Effect.die("unexpected HTTP request")
                : Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
                  ),
            ),
        ),
        Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
          forInstance: () =>
            Effect.succeed({
              beginSession: () => Effect.void,
              writeOutputChunk: () => Effect.void,
              persistFailureSnapshot: () => Effect.void,
              persistFailure: () => Effect.void,
              discardSession: Effect.void,
            } satisfies DesktopObservability.DesktopBackendOutputLogShape),
        } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
        Layer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {
          latest: Effect.succeedNone,
          changes: Stream.empty,
          encoded: Stream.empty,
          handleControlForSource: () => Effect.void,
          removeControlSource: () => Effect.void,
          publishUpdateReport: () => Effect.void,
          updateRequests: Stream.empty,
          updateCommits: Stream.empty,
          updateCancellations: Stream.empty,
        }),
        DesktopBrowserHost.layer,
        Layer.mock(NetService.NetService, options.net ?? {}),
        Layer.mock(DesktopServerExposure.DesktopServerExposure, options.serverExposure ?? {}),
        Layer.succeed(DesktopBackendConfiguration.DesktopBackendConfiguration, {
          resolvePrimary:
            options.resolvePrimary ??
            (options.config
              ? Effect.succeed(options.config)
              : Effect.die("unexpected primary config resolve")),
          resolvePrimaryLabel: Ref.get(labelRef),
          resolveWsl: () => Effect.die("unexpected WSL config resolve"),
          currentBootstrapToken: Effect.die("unexpected bootstrap token read"),
        } satisfies DesktopBackendConfiguration.DesktopBackendConfiguration["Service"]),
        DesktopAppSettings.layerTest(),
        DesktopManagedPolicy.layerTest(),
        NodeCryptoServices.layer,
        options.state
          ? Layer.succeed(DesktopState.DesktopState, options.state)
          : DesktopState.layer,
        DesktopShutdown.layer,
        Layer.mock(ElectronTheme.ElectronTheme, {}),
        Layer.mock(DesktopLifecycle.DesktopLifecycle, {
          relaunch: options.relaunch ?? (() => Effect.die("unexpected relaunch")),
        }),
        DesktopWslEnvironment.layerTest(),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          pickFolder: () => Effect.die("unexpected folder picker"),
          pickFiles: () => Effect.die("unexpected file picker"),
          showMessageBox: options.onMessageBox ?? (() => Effect.die("unexpected message box")),
          showMessageBoxSync: () => Effect.die("unexpected message box"),
          showErrorBox: options.onErrorBox ?? (() => Effect.void),
        } satisfies ElectronDialog.ElectronDialog["Service"]),
        options.onErrorBox || options.onQuit
          ? Layer.mock(ElectronApp.ElectronApp, { quit: options.onQuit ?? Effect.void })
          : ElectronApp.layer,
        Layer.mock(ElectronWindow.ElectronWindow, { main: Effect.succeedNone }),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          createMain: Effect.die("unexpected window create"),
          ensureMain: Effect.die("unexpected window ensure"),
          revealOrCreateMain: Effect.die("unexpected window reveal"),
          activate: Effect.die("unexpected window activate"),
          createMainIfBackendReady: Effect.die("unexpected window create"),
          showConnectingSplash: Effect.void,
          handleBackendReady: () => options.onReady ?? Effect.void,
          handleBackendNotReady: Effect.void,
          flushMainWindowBounds: Effect.void,
          prepareCaptureReveal: Effect.void,
          activateForCapture: Effect.void,
          dispatchMenuAction: () => Effect.die("unexpected menu action"),
          dispatchSnapShotEvent: () => Effect.void,
          zoomMain: () => Effect.die("unexpected zoom"),
          saveForRelaunch: Effect.void,
          allowThreadPopout: () => Effect.void,
          revealThreadPopout: () => Effect.void,
          threadPopout: () => Effect.succeedNone,
          workingThreadPopout: Effect.succeedNone,
          runMainContentsCommand:
            options.onMainContentsCommand ?? (() => Effect.die("unexpected main contents command")),
          syncAppearance: Effect.void,
        } satisfies DesktopWindow.DesktopWindow["Service"]),
      ),
    ),
    Layer.provide(
      FileSystem.layerNoop(options.fileSystem ?? { exists: () => Effect.succeed(true) }),
    ),
  );
}

const markerPath = "/test-home/runtime/desktop-update-in-progress";
const runtimePath = "/test-home/userdata/server-runtime.json";

const makeUpdateMarkerFixture = () =>
  Effect.gen(function* () {
    const allowReady = yield* Deferred.make<void>();
    const runtimeChecked = yield* Deferred.make<void>();
    const markerRemoved = yield* Deferred.make<void>();
    const readyRuns = yield* Queue.unbounded<void>();
    let nextPid = 123;
    const files = new Map([[markerPath, JSON.stringify({ startedAt: 0, expiresAt: 60_000 })]]);
    const removed: string[] = [];
    const config: DesktopBackendStartConfig = {
      executablePath: "/electron",
      args: [],
      entryPath: "/server/bin.mjs",
      cwd: "/server",
      env: {},
      bootstrap: {
        mode: "desktop",
        noBrowser: true,
        port: 3774,
        t3Home: "/test-home",
        host: "127.0.0.1",
        desktopBootstrapToken: "token",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
      bootstrapDelivery: "fd3",
      extendEnv: true,
      httpBaseUrl: new URL("http://127.0.0.1:3774"),
      captureOutput: false,
      preflightFailure: Option.none(),
    };
    const layer = layerPool(Ref.makeUnsafe("Local"), {
      config,
      fileSystem: {
        exists: (path) => Effect.succeed(files.has(path) || path === config.entryPath),
        readFileString: (path) =>
          (path === runtimePath ? Deferred.succeed(runtimeChecked, undefined) : Effect.void).pipe(
            Effect.andThen(Effect.sync(() => files.get(path) ?? "")),
          ),
        remove: (path) =>
          Effect.sync(() => {
            removed.push(path);
            files.delete(path);
          }).pipe(
            Effect.andThen(
              path === markerPath ? Deferred.succeed(markerRemoved, undefined) : Effect.void,
            ),
            Effect.asVoid,
          ),
      },
      spawner: ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          const exit = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
            Effect.asVoid,
          );
          // Like the real spawner, closing the run's scope ends the process.
          yield* Effect.addFinalizer(() => exit);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(nextPid++),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Deferred.await(exited),
            exitStatus: Effect.map(Deferred.await(exited), (code) => ({
              _tag: "Exited",
              code,
            })),
            isRunning: Effect.succeed(true),
            kill: () => exit,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      ),
      httpClient: HttpClient.make((request) =>
        Deferred.await(allowReady).pipe(
          Effect.as(HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))),
        ),
      ),
      onReady: Queue.offer(readyRuns, undefined).pipe(Effect.asVoid),
    });
    const publishRuntime = (pid: number) =>
      files.set(
        runtimePath,
        JSON.stringify({
          version: 1,
          pid,
          port: 3774,
          origin: "http://127.0.0.1:3774",
          startedAt: "2026-10-27T00:00:00.000Z",
        }),
      );
    return {
      layer,
      files,
      removed,
      allowReady,
      readyRuns,
      runtimeChecked,
      markerRemoved,
      publishRuntime,
    };
  });

describe("DesktopBackendPool", () => {
  it.effect(
    "keeps the update marker after HTTP readiness until the backend publishes its runtime",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeUpdateMarkerFixture();
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          const primary = yield* pool.primary;
          yield* primary.start;
          yield* Deferred.succeed(fixture.allowReady, undefined);
          yield* Queue.take(fixture.readyRuns);
          assert.isTrue(
            fixture.files.has(markerPath),
            "a launcher could neither wait nor adopt between readiness and publication",
          );
          yield* Deferred.await(fixture.runtimeChecked);
          yield* TestClock.adjust(Duration.seconds(5));
          assert.isTrue(fixture.files.has(markerPath));
          fixture.publishRuntime(456);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.isTrue(
            fixture.files.has(markerPath),
            "another process's runtime is not the replacement",
          );
          fixture.publishRuntime(123);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* Deferred.await(fixture.markerRemoved);
          assert.deepEqual(fixture.removed, [markerPath]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each([
    { name: "moves to the next free port", configured: undefined, taken: 1, used: [3774, 3776] },
    {
      name: "leaves the WSL backend's port alone",
      configured: undefined,
      taken: 1,
      reserved: 3776,
      used: [3774, 3777],
    },
    { name: "gives up after five moves", configured: undefined, taken: Infinity, used: 6 },
    { name: "keeps a configured port and says it is taken", configured: "3774", taken: 1, used: 1 },
  ])("when another app takes its port, $name", ({ configured, taken, reserved, used }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const portRef = yield* Ref.make(3774);
        const started: number[] = [];
        const reloaded = yield* Deferred.make<void>();
        const layer = layerPool(Ref.makeUnsafe("Local"), {
          ...(configured && { configuredPort: configured }),
          resolvePrimary: Ref.get(portRef).pipe(
            Effect.map((port) => ({
              ...runningConfig,
              // Only the app's own server can write to this pipe.
              bootstrap: { ...runningConfig.bootstrap, port, desktopTelemetryControlFd: 5 },
              httpBaseUrl: new URL(`http://127.0.0.1:${port}`),
            })),
          ),
          serverExposure: {
            backendConfig: Ref.get(portRef).pipe(
              Effect.map((port) => ({
                port,
                bindHost: "127.0.0.1",
                httpBaseUrl: new URL(`http://127.0.0.1:${port}`),
                tailscaleServeEnabled: false,
                tailscaleServePort: 443,
              })),
            ),
            configureFromSettings: ({ port }) =>
              Ref.set(portRef, port).pipe(
                Effect.as({
                  mode: "local-only" as const,
                  endpointUrl: null,
                  advertisedHost: null,
                  tailscaleServeEnabled: false,
                  tailscaleServePort: 443,
                }),
              ),
          },
          // Something else already listens on 3775.
          net: { canListenOnHost: (port) => Effect.succeed(port !== 3775) },
          // Another app's server answers on the taken port, so nothing may be asked there.
          httpClient: HttpClient.make(() => Effect.die("a request to another app's server")),
          onMainContentsCommand: () => Deferred.succeed(reloaded, undefined).pipe(Effect.asVoid),
          spawner: ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              started.push(yield* Ref.get(portRef));
              const exitCode =
                started.length <= taken
                  ? Effect.succeed(ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_PORT_IN_USE))
                  : Effect.never;
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(started.length),
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode,
                exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                stdin: Sink.drain,
                getInputFd: () => Sink.drain,
                getOutputFd: () =>
                  started.length <= taken
                    ? Stream.empty
                    : Stream.make(new TextEncoder().encode('{"version":1,"type":"serverReady"}\n')),
                unref: Effect.succeed(Effect.void),
              });
            }),
          ),
        });
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          const primary = yield* pool.primary;
          if (reserved !== undefined) {
            yield* pool.register({
              id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
              label: Effect.succeed("WSL"),
              port: reserved,
              configResolve: Effect.never,
            });
          }
          const { primaryBackendStartup } = yield* DesktopState.DesktopState;
          yield* primary.start;
          assert.isFalse((yield* primary.snapshot).ready);
          if (Array.isArray(used)) {
            assert.isTrue(yield* primary.waitForReady(Duration.infinity));
            assert.deepStrictEqual(started, used);
            // The main window read the old address while it loaded.
            yield* Deferred.await(reloaded);
            const config = Option.getOrThrow(yield* primary.currentConfig);
            assert.equal(config.httpBaseUrl.port, String(used.at(-1)));
            return;
          }
          const failure = yield* SubscriptionRef.changes(primaryBackendStartup).pipe(
            Stream.filter((startup) => startup._tag === "Failing"),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.millis(100));
          const report = Option.getOrThrow(yield* Fiber.join(failure));
          assert.equal(report.kind, "port-in-use");
          assert.include(report.reason, String(started.at(-1)));
          assert.equal(new Set(started).size, used);
          assert.equal(started[0], 3774);
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { name: "waits for the owner of its home to publish itself", publishes: true },
    { name: "reports an owner that never does", publishes: false },
  ])("a backend refused by a shared home $name", ({ publishes }) =>
    Effect.gen(function* () {
      const { homeDirectory, ownerRuntimePath } = yield* makeSharedHome();
      const errorBox = yield* Deferred.make<string>();
      const looked = yield* Deferred.make<void>();
      let runtime = "";
      const layer = layerPool(Ref.makeUnsafe("Local"), {
        homeDirectory,
        config: {
          ...runningConfig,
          bootstrap: { ...runningConfig.bootstrap, desktopTelemetryControlFd: 5 },
        },
        fileSystem: {
          exists: () => Effect.succeed(true),
          readFileString: (path) =>
            path === ownerRuntimePath
              ? Effect.sync(() => runtime).pipe(
                  Effect.tap(() => Deferred.succeed(looked, undefined)),
                )
              : Effect.succeed(""),
        },
        spawner: exitsWithStateDirOwned,
        onErrorBox: (_title, content) => Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
      });
      yield* Effect.gen(function* () {
        const primary = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
        yield* primary.start;
        yield* Deferred.await(looked);
        // Stopping the backend must not wait for the owner.
        yield* primary.stop();
        assert.isFalse(yield* Deferred.isDone(errorBox));
        if (publishes) {
          runtime = JSON.stringify({ pid: NodeProcess.pid, port: 3773 });
          yield* TestClock.adjust(Duration.seconds(1));
        } else {
          yield* TestClock.adjust(DEFAULT_BACKEND_READINESS_TIMEOUT);
        }
        const message = yield* Deferred.await(errorBox);
        assert.equal(message.includes(`PID ${NodeProcess.pid}`), publishes, message);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("logs in to the server that replaced a shared home's owner, and revokes the old", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { homeDirectory, ownerRuntimePath } = yield* makeSharedHome();
        const environmentId = "bde15824-93d9-4339-a70a-599fcbe36b27";
        const key = Buffer.alloc(32, 1);
        const startOwner = Effect.gen(function* () {
          const server = NodeHttp.createServer(async (request, response) => {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const { nonce } = JSON.parse(Buffer.concat(chunks).toString());
            const { port } = server.address() as NodeNet.AddressInfo;
            const proof = NodeCrypto.createHmac("sha256", key)
              .update(lanDiscoveryProofMessage(nonce, environmentId, "127.0.0.1", port))
              .digest("base64url");
            response.end(JSON.stringify({ proof }));
          });
          yield* Effect.acquireRelease(
            Effect.promise(
              () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
            ),
            () =>
              Effect.sync(() => {
                server.close();
                server.closeAllConnections();
              }),
          );
          return (server.address() as NodeNet.AddressInfo).port;
        });
        let port = yield* startOwner;
        const movedPort = yield* startOwner;
        const sessionIds = [
          "9f907b0c-c099-47b3-8568-eb4594cf5ef1",
          "9f907b0c-c099-47b3-8568-eb4594cf5ef2",
        ];
        let ownerPid = NodeProcess.pid;
        const commands: string[] = [];
        const layer = layerPool(Ref.makeUnsafe("Local"), {
          homeDirectory,
          onErrorBox: (_title, content) => Effect.die(content),
          fileSystem: {
            exists: () => Effect.succeed(true),
            readFileString: (path) =>
              Effect.sync(() =>
                path === ownerRuntimePath
                  ? JSON.stringify({ pid: ownerPid, port, managedPolicy: null })
                  : path.endsWith("environment-id")
                    ? environmentId
                    : "",
              ),
          },
          spawner: ChildProcessSpawner.make((command) =>
            Effect.sync(() => {
              const args = command._tag === "StandardCommand" ? command.args : [];
              const issued = commands.filter((entry) => entry.startsWith("issue")).length;
              const issue = args.includes("issue");
              commands.push(
                issue
                  ? `issue ${args[args.indexOf("--subject") + 1]}`
                  : `revoke ${args[args.indexOf("revoke") + 1]}`,
              );
              const output = issue
                ? JSON.stringify({
                    sessionId: sessionIds[issued],
                    token: `${issued}.${key.toString("base64url")}`,
                  })
                : "";
              const stdout = Stream.make(new TextEncoder().encode(output));
              const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                stdout,
                stderr: Stream.empty,
                all: stdout,
                exitCode,
                exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
          ),
        });
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          const readToken = pool.attachedHomeOwner.pipe(
            Effect.map((session) => Option.getOrThrow(session).token.split(".")[0]),
          );
          assert.isTrue(yield* pool.connectToHomeOwner);
          assert.isFalse(yield* pool.followHomeOwner);
          assert.equal(yield* readToken, "0");
          ownerPid = NodeProcess.ppid;
          port = movedPort;
          assert.isTrue(yield* pool.followHomeOwner);
          assert.equal(yield* readToken, "1");
          // Pages read the owner's address from the session.
          assert.equal(Option.getOrThrow(yield* pool.attachedHomeOwner).port, movedPort);
          assert.isFalse(yield* pool.followHomeOwner);
          assert.deepStrictEqual(commands, [
            "issue desktop-shared-home",
            "issue desktop-shared-home",
            `revoke ${sessionIds[0]}`,
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect.each(["Turn off and open", "Quit"])(
    "asks what to do when it cannot join the background service that owns the home: %s",
    (choice) =>
      Effect.gen(function* () {
        const { homeDirectory, ownerRuntimePath } = yield* makeSharedHome();
        const quits = yield* Ref.make(0);
        const layer = layerPool(Ref.makeUnsafe("Local"), {
          homeDirectory,
          onErrorBox: (_title, content) => Effect.die(content),
          fileSystem: {
            exists: () => Effect.succeed(true),
            readFileString: (path) =>
              Effect.succeed(
                path === ownerRuntimePath
                  ? JSON.stringify({
                      pid: NodeProcess.pid,
                      port: 1,
                      serviceManaged: true,
                      managedPolicy: null,
                    })
                  : path.endsWith("environment-id")
                    ? "bde15824-93d9-4339-a70a-599fcbe36b27"
                    : "",
              ),
          },
          // The running server refuses to issue this app a session.
          spawner: ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(1),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              }),
            ),
          ),
          onMessageBox: ({ buttons = [] }) =>
            Effect.sync(() => {
              assert.include(buttons, choice);
              return { response: buttons.indexOf(choice), checkboxChecked: false };
            }),
          onQuit: Ref.update(quits, (count) => count + 1),
        });
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          assert.isFalse(yield* pool.connectToHomeOwner);
          const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
          assert.equal(settings.localEnvironmentEnabled, choice === "Quit");
          assert.equal(yield* Ref.get(quits), choice === "Quit" ? 1 : 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("names the WSL distro's T3 home when a WSL primary finds it owned", () =>
    Effect.gen(function* () {
      const errorBox = yield* Deferred.make<string>();
      yield* Effect.gen(function* () {
        yield* (yield* (yield* DesktopBackendPool.DesktopBackendPool).primary).start;
        const message = yield* Deferred.await(errorBox);
        assert.include(message, '--base-dir "/home/me/.t3"');
        assert.notInclude(message, "/test-home");
      }).pipe(
        Effect.provide(
          layerPool(Ref.makeUnsafe("WSL (Ubuntu)"), {
            config: { ...runningConfig, runningDistro: "Ubuntu", wslT3Home: "/home/me/.t3" },
            fileSystem: {
              exists: () => Effect.succeed(true),
              readFileString: (path) => Effect.die(`read the desktop home's ${path}`),
            },
            spawner: exitsWithStateDirOwned,
            onErrorBox: (_title, content) =>
              Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { name: "relaunches the app for a requested restart", pinned: true, code: 79, next: "app" },
    {
      name: "keeps the pinned plugins after another exit",
      pinned: true,
      code: 130,
      next: "backend",
    },
    {
      name: "restarts a backend that reads its own plugins",
      pinned: false,
      code: 79,
      next: "backend",
    },
  ])("$name", ({ pinned, code, next }) =>
    Effect.gen(function* () {
      assert.equal(SERVER_EXIT_CODE_RESTART_REQUESTED, 79);
      const starts = yield* Queue.unbounded<"app" | "backend">();
      const exit = ChildProcessSpawner.ExitCode(code);
      yield* Effect.gen(function* () {
        const primary = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
        yield* primary.start;
        assert.equal(yield* Queue.take(starts), "backend");
        const second = yield* Queue.take(starts).pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.seconds(1));
        assert.equal(yield* Fiber.join(second), next);
        if (next === "app") {
          assert.isFalse((yield* primary.snapshot).restartScheduled);
        }
      }).pipe(
        Effect.provide(
          layerPool(Ref.makeUnsafe("Local"), {
            config: {
              ...runningConfig,
              bootstrap: {
                ...runningConfig.bootstrap,
                ...(pinned ? { featureActivation: "none", providerActivation: "none" } : {}),
              },
            },
            httpClient: HttpClient.make(() => Effect.never),
            relaunch: () => Queue.offer(starts, "app").pipe(Effect.asVoid),
            spawner: ChildProcessSpawner.make(() =>
              Queue.offer(starts, "backend").pipe(
                Effect.as(
                  ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(123),
                    stdout: Stream.empty,
                    stderr: Stream.empty,
                    all: Stream.empty,
                    exitCode: Effect.succeed(exit),
                    exitStatus: Effect.succeed({ _tag: "Exited", code: exit }),
                    isRunning: Effect.succeed(false),
                    kill: () => Effect.void,
                    stdin: Sink.drain,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                    unref: Effect.succeed(Effect.void),
                  }),
                ),
              ),
            ),
          }),
        ),
      );
    }),
  );

  it.effect("remembers which plugins a server left out when that server is gone", () =>
    Effect.gen(function* () {
      const exits = yield* Queue.unbounded<ChildProcessSpawner.ExitCode>();
      const started = yield* Queue.unbounded<ReadonlyArray<string>>();
      const reports = [["example/provider"], [], []];
      const state = yield* DesktopState.DesktopState;
      const seen = Effect.map(Ref.get(state.heldProviderPlugins), (held) => [...held]);
      yield* Effect.gen(function* () {
        const primary = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
        yield* primary.start;
        assert.deepEqual(yield* Queue.take(started), []);
        for (const code of [1, 130]) {
          yield* primary.waitForReady(Duration.minutes(1));
          yield* Queue.offer(exits, ChildProcessSpawner.ExitCode(code));
          const next = yield* Queue.take(started).pipe(Effect.forkChild);
          yield* TestClock.adjust(Duration.seconds(10));
          assert.deepEqual(yield* Fiber.join(next), ["example/provider"]);
        }
      }).pipe(
        Effect.provide(
          layerPool(Ref.makeUnsafe("Local"), {
            state,
            resolvePrimary: Effect.succeed({
              ...runningConfig,
              bootstrap: {
                ...runningConfig.bootstrap,
                featureActivation: "none",
                providerActivation: "none",
                desktopTelemetryControlFd: 5,
              },
            }),
            spawner: ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                yield* Queue.offer(started, yield* seen);
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(123),
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  exitCode: Queue.take(exits),
                  exitStatus: Effect.map(Queue.take(exits), (code) => ({ _tag: "Exited", code })),
                  isRunning: Effect.succeed(true),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () =>
                    Stream.make(
                      new TextEncoder().encode(
                        `{"version":1,"type":"serverReady","heldProviderPlugins":${JSON.stringify(reports.shift() ?? [])}}\n`,
                      ),
                    ).pipe(Stream.concat(Stream.never)),
                  unref: Effect.succeed(Effect.void),
                });
              }),
            ),
          }),
        ),
      );
    }).pipe(Effect.provide(DesktopState.layer)),
  );

  it.effect.each([
    { choice: "Turn off and open", locked: true, recordedLate: true, outcome: "relaunch" },
    { choice: "Quit", locked: true, recordedLate: false, outcome: "quit" },
    { choice: null, locked: false, recordedLate: false, outcome: "uninstall advice" },
  ])(
    "a home owned by the background service (lock held: $locked, recorded late: $recordedLate) ends in $outcome",
    ({ choice, locked, recordedLate, outcome }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { homeDirectory, ownerRuntimePath } = yield* makeSharedHome(locked);
        const recordOwner = fs.writeFileString(
          ownerRuntimePath,
          JSON.stringify({ pid: NodeProcess.pid, port: 3773, serviceManaged: true }),
        );
        if (!recordedLate) yield* recordOwner;

        const ownerRead = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<
          { outcome: "relaunch" | "quit" } | { outcome: "uninstall advice"; content: string }
        >();
        const poolReady = yield* Deferred.make<DesktopBackendPool.DesktopBackendPool["Service"]>();
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          yield* Deferred.succeed(poolReady, pool);
          yield* (yield* pool.primary).start;
          if (recordedLate) {
            yield* Deferred.await(ownerRead);
            yield* recordOwner;
            yield* TestClock.adjust(Duration.seconds(1));
          }
          const result = yield* Deferred.await(ended);
          assert.equal(result.outcome, outcome);
          if (result.outcome === "uninstall advice") {
            assert.isFalse(yield* Deferred.isDone(ownerRead), "an unlocked runtime is stale");
            assert.include(result.content, "t3 service uninstall");
            assert.include(result.content, `--base-dir "${homeDirectory}"`);
            assert.notInclude(result.content, `PID ${NodeProcess.pid}`);
          }
          const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
          assert.equal(settings.localEnvironmentEnabled, outcome !== "relaunch");
        }).pipe(
          Effect.provide(
            layerPool(Ref.makeUnsafe("Local"), {
              homeDirectory,
              config: runningConfig,
              fileSystem: {
                exists: () => Effect.succeed(true),
                readFileString: (file) =>
                  fs
                    .readFileString(file)
                    .pipe(
                      Effect.ensuring(
                        file === ownerRuntimePath
                          ? Deferred.succeed(ownerRead, undefined)
                          : Effect.void,
                      ),
                    ),
              },
              spawner: exitsWithStateDirOwned,
              onMessageBox: ({ buttons = [] }) =>
                Effect.gen(function* () {
                  // Quitting stops the backend while the prompt is still open.
                  const pool = yield* Deferred.await(poolReady);
                  yield* (yield* pool.primary).stop();
                  return {
                    response: choice === null ? -1 : buttons.indexOf(choice),
                    checkboxChecked: false,
                  };
                }),
              onErrorBox: (_title, content) =>
                Deferred.succeed(ended, { outcome: "uninstall advice", content }).pipe(
                  Effect.asVoid,
                ),
              onQuit: Deferred.succeed(ended, { outcome: "quit" }).pipe(Effect.asVoid),
              relaunch: () => Deferred.succeed(ended, { outcome: "relaunch" }).pipe(Effect.asVoid),
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("unregister stops the registered instance", () =>
    Effect.gen(function* () {
      const id = DesktopBackendPool.BackendInstanceId("wsl:Ubuntu");
      const pool = yield* DesktopBackendPool.DesktopBackendPool;
      const instance = yield* pool.register({
        id,
        label: Effect.succeed("WSL (Ubuntu)"),
        configResolve: Effect.succeed({
          ...runningConfig,
          preflightFailure: Option.some({ reason: "WSL starting", fatal: false }),
        }),
      });
      yield* instance.start;
      assert.equal((yield* instance.snapshot).restartScheduled, true);

      yield* pool.unregister(id);

      const stopped = yield* instance.snapshot;
      assert.equal(stopped.desiredRunning, false);
      assert.equal(stopped.restartScheduled, false);
      assert.equal(Option.isNone(yield* pool.get(id)), true);
    }).pipe(Effect.provide(layerPool(Ref.makeUnsafe("Windows")))),
  );
});
