// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-json-in-effect -- Owns Metro and serializes native startup diagnostic observations.

/**
 * One device's run state, shared by mobile:behavior and mobile:metrics: an isolated server with a
 * long settled thread, a Metro serving a checkout with the behavior probe, and the dev client opened
 * on it and paired with the server. Everything stops when the caller's scope closes.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";

import { APP_ID, DeviceError, makeDevice, SCHEME, type Device, type ProbeState } from "./device.ts";
import { prepareDevelopmentBundle } from "./development-bundle.ts";
import {
  freePort,
  spawnLogged,
  startEnvironment,
  uuid,
  type EnvironmentOptions,
} from "./environment.ts";
import { acceptIosOpenPrompt, IOS_LAUNCH_READ_TIMEOUT } from "./ios-open-prompt.ts";
import { serveReleaseBytecode } from "./release-bytecode.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

/** This machine's address as the simulator sees it: the tailnet address, else the first LAN IPv4. */
export function reachableHost(): string {
  const tailnet = NodeChildProcess.spawnSync("tailscale", ["ip", "-4"], { encoding: "utf8" });
  const ip = tailnet.status === 0 ? tailnet.stdout.trim().split("\n")[0] : undefined;
  if (ip) return ip;
  const lan = Object.values(NodeOS.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find((entry) => entry.family === "IPv4" && !entry.internal);
  return lan?.address ?? "127.0.0.1";
}

/**
 * `dev` serves the development bundle; `release` serves the production bundle as Hermes bytecode
 * (see release-bytecode.ts) to the same dev client.
 */
export type Build = "dev" | "release";

/** Owns only these loopback forwards on the explicitly selected local Android device. */
export const reverseAndroidPorts = Effect.fn("session.reverseAndroidPorts")(function* (
  serial: string,
  ports: ReadonlyArray<string>,
) {
  for (const port of new Set(ports)) {
    yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          NodeChildProcess.execFileSync(
            "adb",
            ["-s", serial, "reverse", "--no-rebind", `tcp:${port}`, `tcp:${port}`],
            { stdio: "pipe", timeout: 15_000 },
          ),
        catch: (cause) =>
          new DeviceError({ message: `Android loopback forwarding failed: ${String(cause)}` }),
      }),
      () =>
        Effect.sync(() =>
          NodeChildProcess.spawnSync("adb", ["-s", serial, "reverse", "--remove", `tcp:${port}`], {
            stdio: "ignore",
            timeout: 15_000,
          }),
        ),
    );
  }
});

/** Metro with the behavior probe compiled in, stopped with its process group when the scope ends. */
export const startMetro = Effect.fn("session.startMetro")(function* (input: {
  readonly host: string;
  readonly out: string;
  /** The checkout whose app Metro serves; defaults to this one. */
  readonly checkout?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly build?: Build;
}) {
  const checkout = input.checkout ?? REPO_ROOT;
  const release = input.build === "release";
  const port = yield* freePort();
  // In release mode the app opens the bytecode proxy on `port`, which fronts Metro.
  const metroPort = release ? yield* freePort() : port;
  // Its own process group, so stopping it reaches the Expo and Metro processes under npx.
  yield* spawnLogged(
    ChildProcess.make(
      "npx",
      [
        "expo",
        "start",
        "--dev-client",
        "--scheme",
        SCHEME,
        "--lan",
        "--port",
        String(metroPort),
        ...(release ? ["--no-dev", "--minify"] : []),
      ],
      {
        cwd: NodePath.join(checkout, "apps/mobile"),
        detached: true,
        stdin: "ignore",
        extendEnv: true,
        env: {
          APP_VARIANT: "development",
          CI: "1",
          // Lazily fetched chunks sometimes arrive broken on pool emulators and throw SyntaxErrors.
          EXPO_NO_METRO_LAZY: "1",
          EXPO_PUBLIC_T3_BEHAVIOR_PROBE: "1",
          REACT_NATIVE_PACKAGER_HOSTNAME: input.host,
          ...input.env,
        },
        forceKillAfter: "10 seconds",
      },
    ),
    NodePath.join(input.out, "metro.log"),
  ).pipe(Effect.mapError((cause) => new DeviceError({ message: "Starting Metro failed.", cause })));
  const metro = `http://${input.host}:${port}`;
  for (let attempt = 0; ; attempt++) {
    const ready = yield* HttpClient.get(`http://${input.host}:${metroPort}/status`).pipe(
      Effect.flatMap((response) => response.text),
      Effect.provide(FetchHttpClient.layer),
      Effect.orElseSucceed(() => ""),
    );
    if (ready.includes("running")) break;
    if (attempt >= 120)
      return yield* new DeviceError({
        message: `Metro never started; see ${input.out}/metro.log.`,
      });
    yield* Effect.sleep("1 second");
  }
  if (!release) return metro;
  yield* Console.error("Compiling the production bundle to Hermes bytecode (a few minutes)...");
  const bytes = yield* serveReleaseBytecode({ port, metroPort, checkout, out: input.out });
  yield* Console.error(`Serving ${Math.round(bytes / 1024)} KB of release bytecode on ${metro}.`);
  return metro;
});

export interface SessionOptions {
  readonly out: string;
  readonly host: string;
  readonly agentDevice: string;
  readonly targetArgs: ReadonlyArray<string>;
  readonly androidSerial?: string;
  readonly deviceName: string;
  readonly platform?: "ios" | "android";
  readonly fold?: "closed" | "open";
  readonly forgetOtherEnvironments: boolean;
  /** Turns in the long settled thread every run seeds. */
  readonly longTurns: number;
  readonly homeThreads?: number;
  readonly checkout?: string;
  readonly metroEnv?: Readonly<Record<string, string>>;
  readonly build?: Build;
  readonly environment?: EnvironmentOptions;
  readonly nativeRuntimeVersion?: string;
  readonly prepareIosRunner?: boolean;
  readonly developmentManifest?: { readonly file: string; readonly url: string };
}

const isDeviceError = Schema.is(DeviceError);

interface NativeStartupObservation {
  openFailure: DeviceError | null;
  lastProbeFailure: string | null;
  lastProbeResult: unknown;
}

export const openNativeClient = Effect.fn("session.openNativeClient")(function* (input: {
  readonly device: Pick<Device, "run" | "runOnce" | "evaluate" | "snapshotOnce">;
  readonly platform: "ios" | "android";
  readonly metro: string;
  readonly launchUrl: string;
  readonly diagnostics: string;
  readonly observed: NativeStartupObservation;
}) {
  const { device, platform, metro, launchUrl, diagnostics, observed } = input;
  const acceptLaunch = (phase: string) =>
    acceptIosOpenPrompt(device, { appId: APP_ID, url: launchUrl }).pipe(
      Effect.tap((observation) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(diagnostics, { recursive: true });
          yield* fs.writeFileString(
            NodePath.join(diagnostics, `launch-prompt-${phase}.json`),
            JSON.stringify(observation, null, 2),
          );
        }),
      ),
    );
  const unread = (error: unknown): error is DeviceError =>
    isDeviceError(error) && error.nativeCode === IOS_LAUNCH_READ_TIMEOUT;
  /** Before readiness, a window with no screen read leaves the probe loop to keep waiting. */
  const checkLaunch = (phase: string) =>
    acceptLaunch(phase).pipe(
      Effect.catchIf(unread, (error) =>
        Console.error(`iOS launch prompt check (${phase}): ${error.message} Continuing.`),
      ),
    );
  return yield* Effect.gen(function* () {
    const metroUrl = new URL(metro);
    // A relaunch can tear down the client while iOS is still confirming its URL.
    const open = platform === "ios" ? device.runOnce : device.run;
    const canRetry = (error: DeviceError) =>
      platform === "android" || error.message.includes("Not dispatched.");
    yield* open(
      [
        "open",
        APP_ID,
        "--relaunch",
        ...(platform === "android" ? ["--no-test-ime"] : []),
        "--metro-host",
        metroUrl.hostname,
        "--metro-port",
        metroUrl.port,
        "--launch-url",
        launchUrl,
      ],
      240_000,
    ).pipe(
      Effect.retry({ times: 2, while: canRetry }),
      Effect.catch((error) => {
        if (canRetry(error)) return Effect.fail(error);
        observed.openFailure = error;
        return Effect.void;
      }),
    );
    // iOS can deliver the link before its launch acknowledgement fails. Inspect once before
    // waiting for the same owned Metro/app probe; an absent alert is not proof of readiness.
    if (observed.openFailure !== null) yield* checkLaunch("open-failed");
    yield* Console.error("Waiting for the native client's behavior probe...");
    const probeDeadline = (yield* Clock.currentTimeMillis) + 240_000;
    for (let attempt = 0; ; attempt++) {
      const loaded = yield* device.evaluate("typeof __t3Behavior").pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            observed.lastProbeFailure = error.message;
            return "";
          }),
        ),
      );
      observed.lastProbeResult = loaded;
      if (loaded === "object") break;
      if ((yield* Clock.currentTimeMillis) >= probeDeadline) {
        return yield* new DeviceError({
          message:
            `The probe never loaded after the app bundle was ready. ` +
            `Last inspector result: ${String(observed.lastProbeResult)}; ` +
            `last failure: ${observed.lastProbeFailure ?? "none"}. See ${diagnostics}.`,
        });
      }
      // iOS asks before a URL opens another app; busy hosts can miss the first accept.
      if (platform === "ios" && attempt % 5 === 0) yield* checkLaunch(`loading-${attempt}`);
      yield* Effect.sleep("2 seconds");
    }
    // The JS probe can be ready behind the launch alert; readiness alone does not clear it.
    // This read is mandatory: one fresh window follows a window that read nothing.
    if (platform === "ios")
      yield* acceptLaunch("ready").pipe(
        Effect.catchIf(unread, (error) =>
          Console.error(`iOS launch prompt check (ready): ${error.message} Retrying once.`).pipe(
            Effect.andThen(acceptLaunch("ready-retry")),
          ),
        ),
      );
  }).pipe(
    Effect.mapError((error) =>
      observed.openFailure === null
        ? error
        : new DeviceError({
            message: `${error.message} Original open failure: ${observed.openFailure.message}`,
            cause: { open: observed.openFailure, readiness: error },
          }),
    ),
  );
});

export const startSession = Effect.fn("session.start")(function* (options: SessionOptions) {
  const platform = options.platform ?? "ios";
  const env = yield* startEnvironment({
    baseDir: NodePath.join(options.out, "env"),
    deviceHost: options.host,
    ...options.environment,
  });
  for (let index = 0; index < (options.homeThreads ?? 0); index++) {
    yield* env.createEmptyThread(`Bench inbox thread ${index + 1}`);
  }
  const tag = (yield* uuid).slice(0, 4);
  yield* Console.error(`Seeding a ${options.longTurns}-turn thread on ${env.origin}...`);
  const longTitle = `Long settled thread ${tag}`;
  const longThread: ThreadId = yield* env.longThread(longTitle, options.longTurns);

  const metro = yield* startMetro({
    host: options.host,
    out: options.out,
    ...(options.checkout ? { checkout: options.checkout } : {}),
    ...(options.metroEnv ? { env: options.metroEnv } : {}),
    ...(options.build ? { build: options.build } : {}),
  });
  if (options.androidSerial && platform === "android" && options.host === "127.0.0.1") {
    yield* reverseAndroidPorts(options.androidSerial, [
      new URL(env.origin).port,
      new URL(metro).port,
    ]);
  }
  let manifestUrl = metro;
  if (options.nativeRuntimeVersion !== undefined) {
    yield* Console.error(
      `Preparing the ${platform} development manifest and bundle on ${metro}...`,
    );
    const prepared = yield* prepareDevelopmentBundle({
      metro,
      platform,
      out: options.out,
      expectedRuntimeVersion: options.nativeRuntimeVersion,
      ...(options.developmentManifest ? { manifestFile: options.developmentManifest.file } : {}),
    }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp));
    manifestUrl = options.developmentManifest?.url ?? metro;
    yield* Console.error(`Development bundle ready (${prepared.bytes} bytes); opening the client.`);
  }
  const device = makeDevice({
    agentDevice: options.agentDevice,
    targetArgs: options.targetArgs,
    metro,
    deviceName: options.deviceName,
  });
  if (options.nativeRuntimeVersion !== undefined) {
    yield* Effect.addFinalizer(() => device.runOnce(["close"], 15_000).pipe(Effect.ignore));
  }
  // Prepare XCTest on the same daemon after bundling, before the launch URL needs an alert response.
  if (platform === "ios" && options.prepareIosRunner) {
    yield* Console.error("Preparing the iOS XCTest runner...");
    const preparation = yield* device.runOnce(
      ["prepare", "ios-runner", "--timeout", "300000"],
      330_000,
    );
    yield* Console.error(preparation.trim());
  }
  yield* Console.error(`Opening the dev client against ${metro}...`);
  // agent-device answers iOS's "Open in" prompt; the flags keep dev-menu chrome off the app.
  const launchUrl = `${SCHEME}://expo-development-client/?url=${encodeURIComponent(manifestUrl)}&disableOnboarding=1&__expo_disable_fab=1&__expo_disable_auto_launch=1`;
  const observed: NativeStartupObservation = {
    openFailure: null,
    lastProbeFailure: null,
    lastProbeResult: null,
  };
  const diagnostics = NodePath.join(options.out, "evidence");
  return yield* Effect.gen(function* () {
    yield* openNativeClient({ device, platform, metro, launchUrl, diagnostics, observed });
    if (options.fold) yield* device.fold(options.fold);
    const forget = (ids: ReadonlyArray<string>) =>
      device
        .evaluate(`__t3Behavior.forgetEnvironments(${JSON.stringify(ids)})`)
        .pipe(Effect.andThen(Effect.sleep("3 seconds")));
    const pair = Effect.gen(function* () {
      const pairing = yield* env.pairingUrl();
      yield* device.openUrl(
        `${SCHEME}://connections/new?pairingUrl=${encodeURIComponent(pairing)}&autoConnect=1`,
      );
    });
    yield* pair;
    // Registered once pairing starts, so a stopped run never leaves its environment in the app.
    yield* Effect.addFinalizer(() => forget([env.environmentId]).pipe(Effect.ignore));
    const seeded = (state: ProbeState) => state.homeList !== null && longThread in state.threads;
    // A busy pool simulator sometimes drops the first pairing link; a fresh credential retries it.
    yield* device
      .waitFor("the paired environment's threads on Home", seeded, 60_000)
      .pipe(
        Effect.catch(() =>
          pair.pipe(
            Effect.andThen(
              device.waitFor("the paired environment's threads on Home", seeded, 60_000),
            ),
          ),
        ),
      );
    // Other saved environments keep cached threads (some stuck working) that skew status cases.
    const others = (yield* device.state).environments.filter((id) => id !== env.environmentId);
    if (others.length > 0 && !options.forgetOtherEnvironments)
      return yield* new DeviceError({
        message: `The app has ${others.length} other saved environment(s). Use a simulator with no other connections, or pass --forget-other-environments to remove them.`,
      });
    if (others.length > 0) yield* forget(others);
    return { env, device, metro, longThread, longTitle, seeded };
  }).pipe(
    Effect.onError((cause) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(diagnostics, { recursive: true }).pipe(Effect.ignore);
        yield* fs
          .writeFileString(
            NodePath.join(diagnostics, "startup-error.txt"),
            [
              `Platform: ${platform}`,
              `Metro: ${metro}`,
              `Open failure: ${observed.openFailure === null ? "none" : Cause.pretty(Cause.fail(observed.openFailure))}`,
              `Last inspector result: ${String(observed.lastProbeResult)}`,
              `Last failure: ${observed.lastProbeFailure ?? "none"}`,
              `Startup failure: ${Cause.pretty(cause)}`,
            ].join("\n"),
          )
          .pipe(Effect.ignore);
        if (platform === "ios") {
          const alert = yield* device
            .runOnce(["alert", "get", "--json"], 15_000)
            .pipe(
              Effect.catch((error) => Effect.succeed(JSON.stringify({ error: error.message }))),
            );
          yield* fs
            .writeFileString(NodePath.join(diagnostics, "startup-alert.json"), alert)
            .pipe(Effect.ignore);
        }
        yield* device.run(["snapshot", "--json"], 15_000).pipe(
          Effect.flatMap((snapshot) =>
            fs.writeFileString(NodePath.join(diagnostics, "startup-snapshot.json"), snapshot),
          ),
          Effect.ignore,
        );
        yield* device
          .run(["screenshot", NodePath.join(diagnostics, "startup.png"), "--json"], 15_000)
          .pipe(Effect.ignore);
      }).pipe(Effect.ignoreCause),
    ),
  );
});

export type Session = Effect.Success<ReturnType<typeof startSession>>;
