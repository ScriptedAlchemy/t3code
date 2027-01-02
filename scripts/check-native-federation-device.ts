#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-json-in-effect -- Owns native subprocesses and serializes their startup events.
/**
 * Runs actual T3 mobile acceptance on an explicitly supplied disposable device with a preinstalled
 * unsigned dev client. Measured actions use native touches or public OS links; additional probe
 * receipts are read-only. `--server-read` proves the paired Thread Context reads instead.
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  decodeNativePageRouteParams,
  nativePagePath,
  type NativePageRouteParams,
  type NativePageTarget,
} from "@t3tools/plugin-api/native-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  APP_ID,
  SCHEME,
  DeviceError,
  dismissAndroidDevMenu,
  prepareIosNativeInteraction,
  pressIosNavigationBack,
  pressIosMenuItem,
  revealAndroidRow,
  type Device,
  type ProbeState,
} from "./mobile-behavior/device.ts";
import { observeNativeFixtureStartup } from "./mobile-behavior/native-fixture.ts";
import { acceptIosLinkPrompt } from "./mobile-behavior/ios-open-prompt.ts";
import { waitForAndroidProcessExit } from "./mobile-behavior/android-process.ts";
import { reconcileNativeDraft, waitForNativeEditor } from "./mobile-behavior/native-editor.ts";
import { waitForPersistedDrafts, waitPersistedDraft } from "./mobile-behavior/persisted-draft.ts";
import {
  readServerContext,
  SERVER_READ_UNAVAILABLE,
  waitForServerDisconnect,
} from "./mobile-behavior/native-server-read.ts";
import { reverseAndroidPorts, startSession } from "./mobile-behavior/session.ts";
import { acquireThreadContextArtifacts } from "../examples/plugin-thread-context/scripts/artifacts.ts";
import { threadContextIdentity } from "../examples/plugin-thread-context/src/identity.ts";
import { featurePluginSmokeSelection } from "./feature-plugin-smoke-selection.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const PLUGIN = "example/native-notes";
const NESTED = "Native extension nested bundle resolved";
const NOTE = "Review the native extension result.";
const ORIGINAL = "Keep this original native draft.";
const OTHER = "Keep the unrelated thread unchanged.";
type RemotePhase = "available" | "missing" | "mismatched";
type NativePlatform = "ios" | "android";
interface RemoteRequest {
  readonly phase: RemotePhase;
  readonly path: string;
  readonly status: number;
}

interface DraftReceipt {
  readonly text: string;
  readonly context: OrchestrationMessageContext | null;
  readonly attachmentCount: number;
}
interface Receipt {
  readonly route: ProbeState["route"];
  readonly initialURL: string | null;
  readonly runtimeVersion: string | null;
  readonly pages: ReadonlyArray<{
    readonly pluginId: string;
    readonly releaseId: string;
    readonly pageId: string;
    readonly status: string;
  }>;
  readonly savedPage: NativePageTarget | null;
  readonly drafts: Readonly<Record<string, DraftReceipt>>;
}

const nativeReceipt = (device: Device) =>
  device
    .evaluateAsync("__t3Behavior.nativeFederation()")
    .pipe(Effect.map((value) => JSON.parse(String(value)) as Receipt));

const command = (file: string, args: readonly string[], timeout = 120_000) =>
  NodeChildProcess.execFileSync(file, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const androidShell = (serial: string, args: ReadonlyArray<string>) =>
  command("adb", [
    "-s",
    serial,
    "shell",
    ...args.map((word) => `'${word.replaceAll("'", "'\\''")}'`),
  ]);

function installedAndroidRuntime(serial: string, out: string, evidence: string) {
  const packagePath = androidShell(serial, ["pm", "path", APP_ID])
    .split("\n")
    .find((line) => line.startsWith("package:") && line.endsWith("/base.apk"))
    ?.slice("package:".length);
  NodeAssert.ok(packagePath, "The exact selected Android device must have T3 Code Dev installed.");
  const apk = NodePath.join(out, "installed-base.apk");
  command("adb", ["-s", serial, "pull", packagePath, apk]);
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  NodeAssert.ok(sdk, "The hosted Android SDK must expose ANDROID_HOME or ANDROID_SDK_ROOT.");
  const analyzer = NodePath.join(sdk, "cmdline-tools/latest/bin/apkanalyzer");
  NodeAssert.equal(command(analyzer, ["manifest", "application-id", apk]), APP_ID);
  const manifest = command(analyzer, ["manifest", "print", apk]);
  const metadata = (manifest.match(/<meta-data\b[^>]*>/g) ?? []).find((value) =>
    value.includes('android:name="expo.modules.updates.EXPO_RUNTIME_VERSION"'),
  );
  const reference = metadata?.match(/android:value="([^"]+)"/)?.[1];
  NodeAssert.ok(reference, "The installed APK must declare its Expo runtime string resource.");
  const resource = "expo_runtime_version";
  if (reference !== `@string/${resource}` && reference !== `@${APP_ID}:string/${resource}`) {
    // apkanalyzer prints compiled manifest references as numeric IDs; verify their resource name.
    const buildTools = NodePath.join(sdk, "build-tools");
    const aapt = NodeFS.readdirSync(buildTools)
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
      .map((version) => NodePath.join(buildTools, version, "aapt2"))
      .find((path) => NodeFS.existsSync(path));
    NodeAssert.ok(aapt, "The hosted Android SDK must include aapt2.");
    const resourceId = command(aapt, ["dump", "resources", "--no-values", apk]).match(
      /^\s*resource (0x[0-9a-f]+) string\/expo_runtime_version(?:\s|$)/im,
    )?.[1];
    NodeAssert.ok(resourceId, "The installed APK must contain its Expo runtime resource.");
    NodeAssert.equal(reference.toLowerCase(), `@ref/${resourceId.toLowerCase()}`);
  }
  const value = command(analyzer, [
    "resources",
    "value",
    "--config",
    "default",
    "--name",
    resource,
    "--type",
    "string",
    "--package",
    APP_ID,
    apk,
  ]);
  const runtimeVersion: unknown = value.startsWith('"') ? JSON.parse(value) : value;
  NodeAssert.ok(typeof runtimeVersion === "string" && runtimeVersion.length > 0);
  NodeFS.writeFileSync(
    NodePath.join(evidence, "installed-runtime.json"),
    JSON.stringify({ appId: APP_ID, packagePath, reference, resource, runtimeVersion }, null, 2),
  );
  return runtimeVersion;
}

/** Build each remote independently. The installed host selection always pins v1. */
function buildRemote(
  out: string,
  release: "v1" | "v2",
  platform: NativePlatform,
  target: "pages" | "services" | "server-read" = "pages",
) {
  const root = NodePath.join(out, target === "pages" ? release : target);
  const log = NodeFS.openSync(NodePath.join(out, `remote-${target}-${release}.log`), "w");
  try {
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "apps/mobile/scripts/federation-cli.cjs",
        "bundle-mf-remote",
        "--project-root",
        "scripts/fixtures/native-federation",
        "--platform",
        platform,
        "--dev",
        "false",
        "--reset-cache",
        "--max-workers",
        "2",
        "--output",
        root,
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          APP_VARIANT: "development",
          CI: "1",
          NODE_ENV: "production",
          EXPO_NO_DOTENV: "1",
          EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS: "",
          EXPO_PUBLIC_T3_NATIVE_FIXTURE_RELEASE_ID: release,
          T3_NATIVE_FIXTURE_TARGET: target,
          EXPO_PUBLIC_T3_NATIVE_FIXTURE_SCOPED: "1",
          // Matches the selection: example/native-notes, or the Thread Context pairing.
          EXPO_PUBLIC_T3_NATIVE_FIXTURE_SERVER_READ: target === "server-read" ? "1" : "",
        },
        stdio: ["ignore", log, log],
        timeout: 600_000,
      },
    );
  } finally {
    NodeFS.closeSync(log);
  }
  const platformRoot = NodePath.join(root, platform);
  const code = NodeFS.readFileSync(NodePath.join(platformRoot, "exposed/native.bundle"), "utf8");
  if (target !== "services")
    NodeAssert.ok(code.includes(NESTED), "The independent fixture must contain its nested chunk.");
  // This variant's identity is the Thread Context release's, which the host checks on load.
  if (target === "server-read") return platformRoot;
  // The fixture's releaseId expression varies in shape; the inlined plain release literal does not.
  const releases = new Set(Array.from(code.matchAll(/(["'`])(v\d+)\1/g), (match) => match[2]));
  NodeAssert.deepEqual(
    [...releases],
    [release],
    `The ${release} artifact must carry only its own release.`,
  );
  return platformRoot;
}

const serveRemote = Effect.fn("nativeDevice.serveRemote")(function* (
  out: string,
  platform: NativePlatform,
  serverRead: boolean,
) {
  const available = buildRemote(out, "v1", platform, serverRead ? "server-read" : "pages");
  // A server-read run never selects another phase and provides no native services.
  const mismatched = serverRead ? available : buildRemote(out, "v2", platform);
  const services = serverRead ? undefined : buildRemote(out, "v1", platform, "services");
  const journal = NodePath.join(out, "evidence/remote-requests.jsonl");
  const manifestFile = NodePath.join(out, "expo-manifest.json");
  const log = NodeFS.openSync(NodePath.join(out, "remote-server.log"), "w");
  yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.closeSync(log)));
  // agent-device uses synchronous subprocesses, including during startSession. The fixture must
  // own a separate event loop so a native open/wait can never block its own remote download.
  const { child, startup } = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "scripts/fixtures/native-federation/serve.mjs",
          available,
          mismatched,
          journal,
          manifestFile,
          ...(services === undefined ? [] : [services]),
        ],
        { cwd: REPO_ROOT, stdio: ["ignore", log, log, "ipc"] },
      );
      const startup = observeNativeFixtureStartup(child, (stage) =>
        NodeFS.writeSync(log, `${JSON.stringify({ pid: child.pid, stage })}\n`),
      );
      return { child, startup };
    }),
    ({ child: owned, startup }) =>
      Effect.callback<void>((resume) => {
        if (owned.pid === undefined || owned.exitCode !== null || owned.signalCode !== null) {
          resume(Effect.void);
          return;
        }
        const exited = () => resume(Effect.void);
        owned.once("exit", exited);
        owned.kill("SIGTERM");
        // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- Bound termination of the owned child until its exit callback cancels the deadline.
        const deadline = setTimeout(() => owned.kill("SIGKILL"), 5_000);
        return Effect.sync(() => {
          clearTimeout(deadline);
          owned.off("exit", exited);
        });
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.orDie,
        Effect.ensuring(Effect.sync(() => startup.dispose())),
      ),
  );
  const acknowledgement = (phase: RemotePhase) =>
    Effect.callback<void, DeviceError>((resume) => {
      const message = (value: unknown) => {
        const reply = value as { type?: string; phase?: string };
        if (reply.type === "selected" && reply.phase === phase) resume(Effect.void);
      };
      const failed = () =>
        resume(
          Effect.fail(new DeviceError({ message: "The native fixture exited before selected." })),
        );
      child.on("message", message);
      child.once("exit", failed);
      child.once("error", failed);
      child.send!({ type: "select", phase });
      return Effect.sync(() => {
        child.off("message", message);
        child.off("exit", failed);
        child.off("error", failed);
      });
    }).pipe(Effect.timeout("15 seconds"));
  const { port } = yield* startup.ready;
  const requests = () =>
    NodeFS.readFileSync(journal, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RemoteRequest);
  return {
    entry: `http://127.0.0.1:${port}/mf-manifest.json`,
    developmentManifest: { file: manifestFile, url: `http://127.0.0.1:${port}/expo-manifest.json` },
    pid: child.pid,
    requests,
    select: (phase: RemotePhase) =>
      acknowledgement(phase).pipe(Effect.map(() => requests().length)),
  };
});

const waitForNativePages = Effect.fn("nativeDevice.waitForNativePages")(function* (device: Device) {
  for (let attempt = 0; ; attempt++) {
    const { pages } = yield* nativeReceipt(device);
    if (pages.length === 2 && pages.every((page) => page.status === "available")) return;
    if (attempt >= 120)
      return yield* new DeviceError({
        message: `The native registry pages never became available: ${JSON.stringify(pages)}`,
      });
    yield* Effect.sleep("500 millis");
  }
});
const waitText = (device: Device, text: string) =>
  device.run(["wait", "text", text, "60000"], 90_000);
const press = (device: Device, label: string, options?: { settle: boolean }) =>
  device.runOnce([
    "press",
    `label=${JSON.stringify(label)}`,
    ...(options?.settle ? ["--settle"] : []),
  ]);
const waitButton = (device: Device, label: string, enabled: boolean) =>
  device.run(["wait", `label=${JSON.stringify(label)} enabled=${enabled}`, "60000"], 90_000);
const isPage = (state: ProbeState, name: string, pageId: string, pluginId: string = PLUGIN) =>
  state.route?.name === name &&
  state.route.params.pluginId === pluginId &&
  state.route.params.pageId === pageId;

function assertDrafts(
  receipt: Receipt,
  key: string,
  otherKey: string,
  prior?: DraftReceipt,
  expectedFiles = 2,
) {
  const draft = receipt.drafts[key];
  NodeAssert.ok(draft, "The exact retained thread draft must exist.");
  NodeAssert.ok(draft.text.startsWith(ORIGINAL), "The retained thread's original draft was lost.");
  NodeAssert.ok(draft.text.includes(NOTE), "The text token did not reach the exact native draft.");
  const records = draft.context?.records ?? [];
  NodeAssert.equal(records.length, expectedFiles);
  NodeAssert.equal(new Set(records.map((record) => record.contextId)).size, expectedFiles);
  for (const record of records) {
    NodeAssert.ok(
      record.kind === "mention" && "path" in record && record.path === "README.md",
      "Each file token must be a semantic mention record.",
    );
    NodeAssert.equal(draft.text.split(`t3-context://v1/mention/${record.contextId}`).length, 2);
  }
  NodeAssert.equal(draft.attachmentCount, 0, "The file reference must not become an attachment.");
  NodeAssert.deepEqual(receipt.drafts[otherKey], {
    text: OTHER,
    context: null,
    attachmentCount: 0,
  });
  if (prior)
    NodeAssert.deepEqual(draft, prior, "The exact draft and semantic context must survive.");
  return draft;
}

const main = Command.make(
  "check-native-federation-device",
  {
    platform: Flag.Literals("platform", ["ios", "android"]).pipe(Flag.withDefault("ios" as const)),
    device: Flag.String("device").pipe(
      Flag.withDescription(
        "Exact UDID or emulator serial of a booted disposable T3 Code Dev device.",
      ),
    ),
    out: Flag.String("out").pipe(
      Flag.withDescription("Parent directory for unique run artifacts."),
    ),
    serverRead: Flag.Boolean("server-read").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Prove authenticated server reads and their refusal after a disconnect, instead of the page and composer flow. Build the Thread Context Node release first.",
      ),
    ),
  },
  Effect.fn("nativeDevice.main")(
    function* (flags) {
      if (flags.platform === "ios") {
        NodeAssert.equal(
          yield* HostProcess.Platform,
          "darwin",
          "The iOS interaction proof requires macOS and Xcode.",
        );
        NodeAssert.match(flags.device, /^[0-9a-f-]{36}$/i, "Pass the exact owned simulator UDID.");
      } else {
        NodeAssert.match(
          flags.device,
          /^emulator-\d+$/,
          "Pass the exact owned Android emulator serial.",
        );
        NodeAssert.equal(command("adb", ["-s", flags.device, "get-state"]), "device");
        NodeAssert.equal(androidShell(flags.device, ["getprop", "ro.kernel.qemu"]), "1");
      }
      NodeFS.mkdirSync(flags.out, { recursive: true });
      const out = NodeFS.mkdtempSync(NodePath.join(NodePath.resolve(flags.out), "run-"));
      const evidence = NodePath.join(out, "evidence");
      NodeFS.mkdirSync(evidence);
      yield* Console.error(`Actual T3 Code ${flags.platform} federation proof: ${out}`);
      const runtimeVersion =
        flags.platform === "android"
          ? installedAndroidRuntime(flags.device, out, evidence)
          : command("/usr/bin/plutil", [
              "-extract",
              "EXUpdatesRuntimeVersion",
              "raw",
              "-o",
              "-",
              NodePath.join(
                command("xcrun", ["simctl", "get_app_container", flags.device, APP_ID, "app"]),
                "Expo.plist",
              ),
            ]);
      NodeAssert.ok(
        runtimeVersion,
        "The installed dev client's Expo runtimeVersion must be known.",
      );
      // Fails before the slow remote build when the Node release has not been built.
      const serverRelease = flags.serverRead ? yield* acquireThreadContextArtifacts(0) : undefined;
      const remote = yield* serveRemote(out, flags.platform, flags.serverRead);
      if (flags.platform === "android")
        yield* reverseAndroidPorts(flags.device, [new URL(remote.entry).port]);
      const selection = command(process.execPath, [
        "scripts/fixtures/native-federation/selection.mjs",
        remote.entry,
        runtimeVersion,
        flags.platform,
        flags.serverRead ? "--server-read" : "--services",
      ]);
      NodeFS.writeFileSync(NodePath.join(evidence, "selection.json"), selection);
      const deviceConfig = NodePath.join(out, "agent-device.json");
      NodeFS.writeFileSync(
        deviceConfig,
        JSON.stringify({ stateDir: NodePath.join(out, "agent-device-state") }),
      );
      const { env, device, metro, longThread, longTitle } = yield* startSession({
        out,
        host: "127.0.0.1",
        agentDevice: NodePath.join(
          REPO_ROOT,
          "scripts/node_modules/agent-device/bin/agent-device.mjs",
        ),
        targetArgs: [
          "--platform",
          flags.platform,
          flags.platform === "ios" ? "--udid" : "--serial",
          flags.device,
          "--config",
          deviceConfig,
          "--session",
          `native-federation-${flags.device}`,
        ],
        ...(flags.platform === "android"
          ? { androidSerial: flags.device }
          : { developmentManifest: remote.developmentManifest, prepareIosRunner: true }),
        platform: flags.platform,
        nativeRuntimeVersion: runtimeVersion,
        deviceName: "",
        forgetOtherEnvironments: false,
        longTurns: 1,
        metroEnv: { EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS: selection, EXPO_NO_DOTENV: "1" },
        ...(serverRelease && {
          environment: {
            serverEnv: {
              T3CODE_FEATURE_PLUGINS: JSON.stringify(
                featurePluginSmokeSelection(serverRelease.entry),
              ),
            },
          },
        }),
      });
      const checkpoints: string[] = [];
      const lifecycle: Array<{ phase: string; terminatedPid: number; launchedPid: number }> = [];
      const capture = Effect.fn("nativeDevice.capture")(function* (name: string) {
        const receipt = yield* nativeReceipt(device);
        NodeFS.writeFileSync(
          NodePath.join(evidence, `${name}.json`),
          JSON.stringify({ receipt, nodes: yield* device.nodes }, null, 2),
        );
        yield* device.run(["screenshot", NodePath.join(evidence, `${name}.png`)], 30_000);
        checkpoints.push(name);
        return receipt;
      });
      yield* Effect.addFinalizer((exit) =>
        capture("last-state").pipe(
          Effect.ignore,
          Effect.ensuring(
            Effect.sync(() =>
              NodeFS.writeFileSync(
                NodePath.join(evidence, "execution.json"),
                JSON.stringify(
                  {
                    platform: flags.platform,
                    appId: APP_ID,
                    device: flags.device,
                    runtimeVersion,
                    transport: { remote: remote.entry, server: env.origin, metro },
                    fixtureServerPid: remote.pid,
                    checkpoints,
                    lifecycle,
                    requests: remote.requests(),
                    failureCause: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : null,
                  },
                  null,
                  2,
                ),
              ),
            ),
          ),
        ),
      );

      const thread = (yield* env.shell()).threads.find((value) => value.id === longThread);
      NodeAssert.ok(thread);
      const scope = {
        environmentId: env.environmentId,
        projectId: thread.projectId,
        threadId: longThread,
      };
      const target: NativePageTarget = {
        ...scope,
        pluginId: flags.serverRead ? threadContextIdentity.pluginId : PLUGIN,
        pageId: "notes",
      };
      let linkNumber = 0;
      const openLink = Effect.fn("nativeDevice.openLink")(function* (
        path: string,
        nativeTarget?: { readonly label: string; readonly enabled: boolean },
      ) {
        const url = `${SCHEME}://${path.replace(/^\//, "")}`;
        yield* Effect.sync(() =>
          flags.platform === "ios"
            ? command("xcrun", ["simctl", "openurl", flags.device, url])
            : androidShell(flags.device, [
                "am",
                "start",
                "-W",
                "-a",
                "android.intent.action.VIEW",
                "-d",
                url,
                "-p",
                APP_ID,
              ]),
        );
        if (flags.platform === "ios") {
          const observation = yield* acceptIosLinkPrompt(
            device,
            { appId: APP_ID, url },
            nativeTarget,
          );
          NodeFS.writeFileSync(
            NodePath.join(evidence, `link-prompt-${++linkNumber}.json`),
            JSON.stringify(observation, null, 2),
          );
        }
      });
      const nativeInteraction = {
        nodes: device.nodes,
        press: (selector: string) => device.runOnce(["press", selector]),
      };
      const nativeBack =
        flags.platform === "ios"
          ? pressIosNavigationBack(nativeInteraction)
          : device.runOnce(["back"]);
      const pressRemote = (label: string) => press(device, label);
      const waitRemoteButton = (label: string, enabled: boolean) =>
        waitButton(device, label, enabled);
      const assertRoute = (
        receipt: Receipt,
        expected: NativePageTarget,
        route = "NativePluginPage",
      ) => {
        NodeAssert.equal(receipt.route?.name, route);
        NodeAssert.deepEqual(
          decodeNativePageRouteParams(receipt.route!.params as NativePageRouteParams),
          expected,
        );
      };
      const openThread = Effect.fn("nativeDevice.openThread")(function* (threadId: string) {
        yield* openLink(
          `threads/${encodeURIComponent(env.environmentId)}/${encodeURIComponent(threadId)}`,
        );
        yield* device.waitFor(
          "the retained native thread",
          (state) =>
            state.route?.name === "Thread" &&
            state.route.params.threadId === threadId &&
            state.feed?.threadId === threadId &&
            state.feed?.ready === true,
        );
      });
      const typeDraft = Effect.fn("nativeDevice.typeDraft")(function* (
        threadId: string,
        text: string,
      ) {
        const node = yield* waitForNativeEditor(device.options);
        const point = device.center(node);
        yield* device.runOnce(["fill", String(point.x), String(point.y), text]).pipe(
          Effect.catchTags({
            DeviceError: (error) =>
              reconcileNativeDraft(
                device,
                error,
                { environmentId: env.environmentId, threadId },
                text,
              ),
          }),
        );
        yield* device.waitFor(
          "the native editor's draft",
          (state) =>
            state.route?.name === "Thread" &&
            state.route.params.environmentId === env.environmentId &&
            state.route.params.threadId === threadId &&
            state.composer.key === `${env.environmentId}:${threadId}` &&
            state.composer.draft === text,
        );
      });
      const composerPage = Effect.fn("nativeDevice.composerPage")(function* (
        label: string,
        pageId: string,
        route: string,
      ) {
        // UIKit exposes menu items before the opening animation leaves their hit targets at rest.
        yield* press(device, "Extensions", { settle: flags.platform === "ios" });
        yield* waitText(device, label);
        yield* flags.platform === "ios"
          ? pressIosMenuItem(nativeInteraction, label)
          : press(device, label);
        yield* device.waitFor("the composer extension route", (state) =>
          isPage(state, route, pageId, target.pluginId),
        );
      });
      const passed = Effect.fn("nativeDevice.passed")(function* (assertions: readonly string[]) {
        NodeFS.writeFileSync(
          NodePath.join(evidence, "passed.json"),
          JSON.stringify({ platform: flags.platform, appId: APP_ID, assertions }, null, 2),
        );
        yield* Console.log(
          `Actual T3 Code ${flags.platform} federation interaction proof passed. Evidence: ${evidence}`,
        );
      });

      // Extensions follows Code below the fold. Wait for a visible Settings row before
      // scrolling, since an off-screen extension cannot satisfy the iOS launch hit test.
      yield* openLink("settings", { label: "General", enabled: true });
      yield* device.waitFor("Settings", (state) => state.route?.name === "Settings");
      yield* waitForNativePages(device);
      if (flags.serverRead) {
        const otherTitle = "Other project thread";
        const other = yield* env.launchInNewProject(
          "other-app",
          otherTitle,
          "Reply. [[eval:reply]]",
        );
        yield* env.settled(other);
        const otherShell = (yield* env.shell()).threads.find((value) => value.id === other);
        NodeAssert.ok(otherShell);
        NodeAssert.notEqual(otherShell.projectId, thread.projectId);
        const openReadPage = Effect.fn("nativeDevice.openReadPage")(function* (
          page: NativePageTarget & { readonly threadId: string },
          title: string,
          checkpoint: string,
        ) {
          yield* openThread(page.threadId);
          yield* composerPage("Federated notes", "notes", "NativePluginPage");
          yield* waitText(device, NESTED);
          yield* waitButton(device, "Read server thread context", true);
          // The page knows only ids, so these titles can come only from the server's reply.
          yield* readServerContext(device, title);
          assertRoute(yield* capture(checkpoint), page);
        });
        yield* openReadPage(
          { ...target, threadId: longThread },
          `acme-app / ${longTitle}`,
          "server-read-first-project",
        );
        yield* nativeBack;
        yield* device.waitFor(
          "the thread after page Back",
          (state) => state.route?.name === "Thread",
        );
        const otherTarget = { ...target, projectId: otherShell.projectId, threadId: other };
        yield* openReadPage(otherTarget, `other-app / ${otherTitle}`, "server-read-second-project");
        yield* env.stop;
        yield* waitForServerDisconnect(device, env.environmentId);
        yield* readServerContext(device, SERVER_READ_UNAVAILABLE);
        const disconnected = yield* capture("server-read-disconnected");
        assertRoute(disconnected, otherTarget);
        NodeAssert.equal(disconnected.pages.length, 2);
        NodeAssert.ok(disconnected.pages.every((page) => page.status === "available"));
        yield* passed([
          "authenticated-server-read",
          "second-project-scope",
          "unavailable-after-disconnect",
        ]);
        return;
      }
      if (flags.platform === "android") {
        yield* revealAndroidRow(device, "Federated notes");
      } else {
        yield* device.runOnce(["scroll", "down", "--until", 'label="Federated notes"']);
        let rows = yield* device.nodes;
        // The label can be on screen while its tap target is behind the floating tab bar.
        const notes = rows.find((row) => row.label === "Federated notes");
        if (notes?.enabled && !notes.hittable && notes.coveredBy?.kind === "tab-bar") {
          yield* device.runOnce(["scroll", "down"]);
          rows = yield* device.nodes;
        }
        NodeAssert.ok(
          !rows.some((row) => row.type === "Alert" || row.kind === "alert"),
          "An iOS alert still covers Settings after the launch prompt.",
        );
        if (!rows.some((row) => row.label === "Federated notes" && row.enabled && row.hittable))
          return yield* new DeviceError({
            message: "The iOS Federated notes row is not tappable after scrolling Settings.",
          });
      }
      yield* waitButton(device, "Federated notes", true);
      yield* press(device, "Federated notes");
      yield* waitText(device, NESTED);
      yield* waitText(device, "Open this page from a thread to insert context.");
      yield* waitRemoteButton("Insert note", false);
      yield* waitRemoteButton("Insert workspace file", false);
      const settings = yield* capture("settings-native-page");
      NodeAssert.equal(settings.route?.params.threadId, undefined);
      NodeAssert.equal(settings.route?.params.environmentId, env.environmentId);
      NodeAssert.equal(settings.runtimeVersion, runtimeVersion);
      NodeAssert.equal(settings.pages.length, 2);
      NodeAssert.ok(settings.pages.every((page) => page.status === "available"));
      yield* pressRemote("Open note sheet");
      yield* waitText(device, "Keep this native route");
      yield* device.waitFor("the native sheet", (state) =>
        isPage(state, "NativePluginSheet", "note"),
      );
      yield* capture("settings-native-sheet");
      yield* pressRemote("Back to notes");
      yield* device.waitFor("the native page after sheet Back", (state) =>
        isPage(state, "NativePluginPage", "notes"),
      );
      yield* nativeBack;
      yield* device.waitFor(
        "Settings after native page Back",
        (state) => state.route?.name === "Settings",
      );

      const otherThread = yield* env.launch(
        "Other retained native thread",
        "Reply. [[eval:reply]]",
      );
      yield* env.settled(otherThread);
      yield* openThread(otherThread);
      yield* typeDraft(otherThread, OTHER);
      yield* openThread(longThread);
      yield* typeDraft(longThread, ORIGINAL);
      const key = `${env.environmentId}:${longThread}`;
      const otherKey = `${env.environmentId}:${otherThread}`;
      const insertTokens = Effect.fn("nativeDevice.insertTokens")(function* (
        surface: "sheet" | "page",
        before: string,
      ) {
        const sheet = surface === "sheet";
        const route = sheet ? "NativePluginSheet" : "NativePluginPage";
        const pageId = sheet ? "note" : "notes";
        const withNote = `${before.trimEnd()} ${NOTE} `;
        yield* waitRemoteButton("Insert note", true);
        yield* pressRemote("Insert note");
        yield* device.waitFor(
          `text inserted from the native ${surface}`,
          (state) => isPage(state, route, pageId) && state.composer.draft === withNote,
        );
        yield* waitRemoteButton("Insert workspace file", true);
        yield* pressRemote("Insert workspace file");
        yield* device.waitFor(
          `semantic file reference inserted from the native ${surface}`,
          (state) =>
            isPage(state, route, pageId) &&
            state.composer.draft?.startsWith(`${withNote}[README.md](t3-context://v1/mention/`) ===
              true,
        );
        const receipt = yield* capture(sheet ? "composer-sheet-tokens" : "composer-tokens");
        assertRoute(receipt, { ...target, pageId }, route);
        return assertDrafts(receipt, key, otherKey, undefined, sheet ? 1 : 2);
      });
      yield* composerPage("Native note", "note", "NativePluginSheet");
      yield* waitText(device, "Native note");
      assertRoute(
        yield* capture("composer-native-sheet"),
        { ...target, pageId: "note" },
        "NativePluginSheet",
      );
      const fromSheet = yield* insertTokens("sheet", ORIGINAL);
      yield* pressRemote("Back to notes");
      yield* device.waitFor(
        "the thread after native sheet Back",
        (state) => state.route?.name === "Thread" && state.composer.draft === fromSheet.text,
      );
      yield* composerPage("Federated notes", "notes", "NativePluginPage");
      yield* waitText(device, NESTED);
      assertRoute(yield* nativeReceipt(device), target);
      yield* waitRemoteButton("Read scoped note", true);
      yield* pressRemote("Read scoped note");
      yield* waitText(device, `Scoped native note for ${longThread}`);
      NodeAssert.ok(
        remote
          .requests()
          .some(
            (request) => request.path === "/services/mf-manifest.json" && request.status === 200,
          ),
        "The native page must load its separate service provider.",
      );
      yield* capture("native-scoped-service");
      let retained = yield* insertTokens("page", fromSheet.text);
      yield* nativeBack;
      yield* device.waitFor(
        "the native composer after page Back",
        (state) => state.route?.name === "Thread" && state.composer.draft === retained.text,
      );
      const visible = yield* device.nodes;
      NodeAssert.ok(
        visible.some(
          (node) => node.editable && (node.value ?? node.label ?? "").includes(ORIGINAL),
        ),
      );
      NodeAssert.ok(
        visible.some((node) => `${node.label ?? ""} ${node.value ?? ""}`.includes("README.md")),
      );
      yield* capture("retained-native-composer");

      const restored = { ...target, parameters: { note: "Restored native view" } };
      yield* openLink(nativePagePath(restored, "page"));
      yield* waitText(device, "Restored native view");
      const linked = yield* capture("native-deep-link");
      assertRoute(linked, restored);
      NodeAssert.deepEqual(linked.savedPage, restored);
      yield* pressRemote("Open note sheet");
      yield* waitText(device, "Keep this native route");
      const sheet = yield* capture("sheet-preserves-page");
      assertRoute(
        sheet,
        { ...restored, pageId: "note", parameters: { note: "Keep this native route" } },
        "NativePluginSheet",
      );
      NodeAssert.deepEqual(sheet.savedPage, restored);
      const container =
        flags.platform === "ios"
          ? command("xcrun", ["simctl", "get_app_container", flags.device, APP_ID, "data"])
          : null;
      const waitForPersistence = Effect.fn("nativeDevice.waitForPersistence")(function* (
        phase: string,
        draft: DraftReceipt,
      ) {
        if (container !== null) {
          yield* Effect.all(
            [
              waitPersistedDraft(container, key, draft),
              waitPersistedDraft(container, otherKey, { text: OTHER, context: null }),
            ],
            { concurrency: "unbounded" },
          );
          return;
        }
        const readDisk = Effect.tryPromise({
          try: (signal) =>
            new Promise<string | undefined>((resolve, reject) => {
              const child = NodeChildProcess.execFile(
                "adb",
                [
                  "-s",
                  flags.device,
                  "shell",
                  "run-as",
                  APP_ID,
                  "cat",
                  "files/composer-drafts/drafts.json",
                ],
                { encoding: "utf8", signal, timeout: 5_000, killSignal: "SIGKILL" },
                (error, stdout, stderr) => {
                  if (error && !stderr.includes("No such file or directory")) reject(error);
                  else resolve(error ? undefined : stdout);
                },
              );
              child.stdin?.end();
            }),
          catch: (cause) =>
            new DeviceError({ message: "Reading the owned Android draft file failed.", cause }),
        }).pipe(
          Effect.map((output) =>
            output === undefined
              ? undefined
              : (JSON.parse(output) as { drafts: Record<string, DraftReceipt> }).drafts,
          ),
        );
        const disk = yield* waitForPersistedDrafts(readDisk, {
          [key]: draft,
          [otherKey]: { text: OTHER, context: null },
        });
        NodeFS.writeFileSync(
          NodePath.join(evidence, `persisted-${phase}.json`),
          JSON.stringify({ key, draft: disk?.[key], otherKey, other: disk?.[otherKey] }, null, 2),
        );
      });
      yield* waitForPersistence("before-restart", retained);

      const androidActivity =
        flags.platform === "android"
          ? androidShell(flags.device, [
              "cmd",
              "package",
              "resolve-activity",
              "--brief",
              "-a",
              "android.intent.action.MAIN",
              "-c",
              "android.intent.category.LAUNCHER",
              "-p",
              APP_ID,
            ])
              .split("\n")
              .at(-1)!
          : null;
      if (androidActivity !== null)
        NodeAssert.match(androidActivity, /^com\.t3tools\.t3code\.dev\/[\w.$]+$/);

      const coldLaunch = Effect.fn("nativeDevice.coldLaunch")(function* (phase: string) {
        // agent-device open auto-injects an Expo URL. A bare OS launch is required to exercise the
        // app's own persisted route, with no target link overriding launchNativePluginPage().
        let terminatedPid: number;
        let launchedPid: number;
        if (androidActivity !== null) {
          terminatedPid = Number(androidShell(flags.device, ["pidof", APP_ID]));
          NodeAssert.ok(Number.isSafeInteger(terminatedPid) && terminatedPid > 0);
          androidShell(flags.device, ["am", "force-stop", APP_ID]);
          yield* waitForAndroidProcessExit(flags.device, terminatedPid);
          androidShell(flags.device, ["test", "!", "-d", `/proc/${terminatedPid}`]);
          const launched = androidShell(flags.device, [
            "am",
            "start",
            "-W",
            "-a",
            "android.intent.action.MAIN",
            "-c",
            "android.intent.category.LAUNCHER",
            "-n",
            androidActivity,
          ]);
          NodeAssert.match(launched, /^Status: ok$/m);
          launchedPid = Number(androidShell(flags.device, ["pidof", APP_ID]));
        } else {
          const jobs = command("xcrun", ["simctl", "spawn", flags.device, "launchctl", "list"]);
          const job = jobs.split("\n").find((line) => line.includes(`${APP_ID}[`));
          terminatedPid = Number(job?.trim().split(/\s+/)[0]);
          NodeAssert.ok(
            Number.isSafeInteger(terminatedPid) && terminatedPid > 0,
            "Capture the owned app's OS PID before termination.",
          );
          command("xcrun", ["simctl", "terminate", flags.device, APP_ID]);
          const stopped = command("xcrun", ["simctl", "spawn", flags.device, "launchctl", "list"]);
          NodeAssert.ok(
            !stopped
              .split("\n")
              .some((line) => line.trim().split(/\s+/)[0] === String(terminatedPid)),
            "The previous app process must have exited.",
          );
          const launched = command("xcrun", ["simctl", "launch", flags.device, APP_ID]);
          launchedPid = Number(launched.slice(launched.lastIndexOf(":") + 1).trim());
        }
        NodeAssert.ok(
          Number.isSafeInteger(launchedPid) && launchedPid > 0 && launchedPid !== terminatedPid,
        );
        lifecycle.push({ phase, terminatedPid, launchedPid });
        yield* device.waitFor(
          "the saved native page in a fresh app process",
          (state) => isPage(state, "NativePluginPage", "notes"),
          120_000,
        );
        // Android's menu hides the app's native text. iOS keeps it accessible and opens its menu
        // after the JS route; its guard belongs after native readiness and before an app touch.
        if (flags.platform === "android") yield* dismissAndroidDevMenu(device);
      });

      const nativeReady = Effect.fn("nativeDevice.nativeReady")(function* (
        phase: string,
        ready: Effect.Effect<unknown, DeviceError>,
      ) {
        if (flags.platform === "android") return yield* ready;
        const observation = yield* prepareIosNativeInteraction(device, ready);
        NodeFS.writeFileSync(
          NodePath.join(evidence, `dev-menu-${phase}.json`),
          JSON.stringify(
            {
              phase,
              ...observation,
              nodes: observation.nodes.map(
                ({ ref, pid, type, role, label, identifier, enabled, hittable }) => ({
                  ref,
                  pid,
                  type,
                  role,
                  label,
                  identifier,
                  enabled,
                  hittable,
                }),
              ),
            },
            null,
            2,
          ),
        );
      });

      const beforeRestart = remote.requests().length;
      yield* coldLaunch("restored");
      yield* nativeReady(
        "restored",
        Effect.gen(function* () {
          yield* waitText(device, NESTED);
          yield* waitText(device, "Restored native view");
          yield* waitRemoteButton("Insert note", true);
        }),
      );
      const sinceRestart = remote.requests().slice(beforeRestart);
      NodeAssert.ok(
        sinceRestart.some((request) => request.path === "/mf-manifest.json"),
        "A relaunch must ask the origin whether the release changed.",
      );
      NodeAssert.deepEqual(
        sinceRestart.filter((request) => request.path.endsWith(".bundle")),
        [],
        "A relaunch must run an unchanged release from the device without downloading its code.",
      );
      const afterRestart = yield* capture("cold-restored-page");
      NodeAssert.equal(afterRestart.initialURL, null);
      assertRoute(afterRestart, restored);
      assertDrafts(afterRestart, key, otherKey, retained);
      // A restored page must bind after shell/draft hydration and accept a real tap on that mount.
      if (flags.platform === "ios")
        yield* nativeReady("before-restored-insertion", waitRemoteButton("Insert note", true));
      yield* pressRemote("Insert note");
      yield* device.waitFor(
        "insertion from the restored native page",
        (state) => state.composer.draft === `${retained.text}${NOTE} `,
      );
      const insertedAfterRestore = assertDrafts(
        yield* capture("restored-page-insertion"),
        key,
        otherKey,
      );
      NodeAssert.deepEqual(insertedAfterRestore.context, retained.context);
      retained = insertedAfterRestore;
      yield* waitForPersistence("after-restored-insertion", retained);

      for (const phase of ["missing", "mismatched", "available"] as const) {
        const from = yield* remote.select(phase);
        yield* coldLaunch(phase);
        yield* nativeReady(
          phase,
          Effect.gen(function* () {
            yield* waitText(device, phase === "available" ? NESTED : "Extension unavailable");
            if (flags.platform === "ios" && phase === "available")
              yield* waitRemoteButton("Insert note", true);
          }),
        );
        yield* device.waitFor(
          "both persisted drafts after cold launch",
          (state) =>
            state.composer.drafts[key] === retained.text &&
            state.composer.drafts[otherKey] === OTHER,
        );
        const receipt = yield* capture(`cold-${phase}`);
        NodeAssert.equal(receipt.initialURL, null);
        assertRoute(receipt, restored);
        NodeAssert.deepEqual(receipt.savedPage, restored);
        assertDrafts(receipt, key, otherKey, retained);
        NodeAssert.equal(receipt.pages.length, 2);
        NodeAssert.ok(
          receipt.pages.every(
            (page) => page.status === (phase === "available" ? "available" : "unavailable"),
          ),
        );
        const fetched = remote.requests().slice(from);
        NodeAssert.ok(
          fetched.some(
            (request) =>
              request.phase === phase &&
              request.path === "/mf-manifest.json" &&
              request.status === (phase === "missing" ? 404 : 200),
          ),
          "Every phase must fetch its own remote manifest and receive the expected status.",
        );
        if (phase !== "missing")
          NodeAssert.ok(
            fetched.some(
              (request) =>
                request.phase === phase &&
                request.path.endsWith("exposed/native.bundle") &&
                request.status === 200,
            ),
          );
        if (phase === "available") yield* waitRemoteButton("Insert note", true);
      }
      yield* passed([
        "settings",
        "nested-remote",
        "composer-page-and-sheet",
        "native-scoped-service",
        "native-back",
        "scoped-text-and-file-tokens",
        "composer-sheet-text-and-file-tokens",
        "draft-retention",
        "deep-link",
        "cold-restoration",
        "restored-page-insertion",
        "missing-release",
        "mismatched-release",
        "release-recovery",
      ]);
    },
    Effect.scoped,
    Effect.timeout("44 minutes"),
  ),
);

if (import.meta.main) {
  Command.run(main, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
