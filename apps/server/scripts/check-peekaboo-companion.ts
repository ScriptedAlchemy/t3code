#!/usr/bin/env node

// oxlint-disable effecttsgo/node-builtin-import -- This isolated package check replaces the remote's CLI boundary before loading it.
import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeModule from "node:module";
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthNativeInputScope,
  AuthPreviewOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  RunId,
  ScheduledTaskId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PluginPreviewHandle, PluginPreviewObservation } from "@t3tools/contracts/pluginPreview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { FeatureCompanionManagementResult } from "@t3tools/contracts/server";
import {
  CompanionLibc,
  FEATURE_COMPANION_MANIFEST,
} from "@t3tools/plugin-api/feature-installation";
import { projectServerFeatures } from "@t3tools/plugin-api/feature-release";
import { featureInstallationRoot, readFeatureInstallation } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Read the in-process server built by McpHttpServer.layerFeatureToolkit to exercise its installed tools.
import * as McpServer from "effect/ai/McpServer";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import {
  makeThread,
  threadCreatedEvent,
  makeMessage,
  makeRun,
  messageUpdatedEvent,
  runEvent,
} from "../testkit/PersistenceFixtures.ts";
import { peekabooRelease } from "../testkit/FeatureTools.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../src/mcp/McpSessionRegistry.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeaturePluginInstaller from "../src/plugins/FeaturePluginInstaller.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeaturePreviews from "../src/plugins/FeaturePreviews.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import { serveInstalledNode } from "../src/plugins/installedNodeArtifacts.ts";
import { PEEKABOO_ACCESS_FILE, peekabooSelection } from "../src/plugins/Peekaboo.ts";
import * as PeekabooAccess from "../src/plugins/PeekabooAccess.ts";

const isInvalidParams = Schema.is(McpSchema.InvalidParams);
const encodeGrant = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWP4DwQACfsD/c8LaHIAAAAASUVORK5CYII=",
  "base64",
);
const snapshot = "ps1_" + "a".repeat(32);
let clicks = 0;
let nativeCalls = 0;
let pause:
  | { command: string; started: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> }
  | undefined;
let clickResult: "confirmed" | "unverifiable" | "misplaced" = "confirmed";
let denied = false;
const cli = async (
  executable: string,
  args: string[],
  options: { env: Record<string, string> },
) => {
  NodeAssert.ok(["/opt/homebrew/bin/peekaboo", "/usr/local/bin/peekaboo"].includes(executable));
  NodeAssert.deepEqual(args.slice(-3), [
    "--bridge-socket",
    options.env.HOME + "/Library/Application Support/Peekaboo/bridge.sock",
    "--json",
  ]);
  NodeAssert.deepEqual(Object.keys(options.env).sort(), ["HOME", "PATH"]);
  const identity = (windowId: number) => ({
    pid: 37,
    window_id: windowId,
    process_start_identity_decimal: "97",
  });
  const receipt = (windowId: number) => ({ ...identity(windowId), process_start_identity: 97 });
  const data = (value: unknown, target?: ReturnType<typeof receipt>) => ({
    stdout: JSON.stringify({ success: true, data: value, target_receipt: target }),
  });
  nativeCalls++;
  if (pause && pause.command === args[0]) {
    const gate = pause;
    pause = undefined;
    gate.started.resolve();
    await gate.resume.promise;
  }
  switch (args[0]) {
    case "permissions":
      return data({
        source: "bridge",
        permissions: ["Screen Recording", "Accessibility", "Event Synthesizing"].map((name) => ({
          name,
          isGranted: !denied,
        })),
      });
    case "app":
      return data({
        apps: [{ name: "Disposable", pid: 37, process_start_identity_decimal: "97" }],
      });
    case "window":
      return data({
        target_application_info: { pid: 37 },
        windows: [
          { window_title: "Other", window_id: 46, bounds: { x: -4, y: 5, width: 1, height: 1 } },
          { window_title: "Test", window_id: 45, bounds: { x: -4, y: 5, width: 1, height: 1 } },
        ],
      });
    case "see": {
      NodeAssert.ok(args.includes("--no-elements"));
      NodeAssert.equal(args[args.indexOf("--pid") + 1], "37");
      const windowId = Number(args[args.indexOf("--window-id") + 1]);
      const file = args[args.indexOf("--path") + 1]!;
      await NodeFSP.writeFile(file, png);
      const capture = {
        files: [
          {
            window_id: windowId,
            path: file,
            mime_type: "image/png",
          },
        ],
        snapshot_id: snapshot,
        observations: [
          {
            coordinates: {
              coordinate_space: "global_display_points",
              logical_bounds: [
                [-4.5, 5.5],
                [1, 1],
              ],
              image_size_pixels: { width: 1, height: 1 },
              scale_factor: 1,
            },
          },
        ],
      };
      return data(capture, receipt(windowId));
    }
    case "click": {
      NodeAssert.equal(args[args.indexOf("--pid") + 1], "37");
      NodeAssert.equal(args[args.indexOf("--window-id") + 1], "45");
      NodeAssert.equal(args[args.indexOf("--snapshot") + 1], snapshot);
      NodeAssert.equal(args[args.indexOf("--at") + 1], "0,0");
      clicks++;
      const input = { x: 0, y: 0 };
      const resolved = { x: -4.5, y: 5.5 };
      const verified = clickResult !== "unverifiable";
      const effect = verified ? "confirmed" : "unverifiable";
      return {
        stdout: JSON.stringify({
          success: true,
          effect,
          outcome: {
            state: verified ? "confirmed_change" : "dispatched_unverified",
            effect,
            route: "bridge",
            delivery_mode: "background",
            delivery_mechanism: verified ? "accessibility_action" : "window_targeted_events",
            dispatched_unit_count: verified ? 1 : 3,
            dispatch_state: "dispatched",
            evidence: verified ? "verified_change" : "delivery_accepted",
            retry_safety: verified ? "not_applicable" : "unsafe",
            escalation: verified ? "none" : "observe_before_retry",
            mutation_dispatched: true,
            retry_safe: false,
            requires_fresh_observation: !verified,
          },
          target_identity: { ...identity(45), kind: "window" },
          target_receipt: receipt(45),
          data: {
            targetApp: "Disposable",
            targetWindowTitle: "Test",
            waitTime: 0,
            executionTime: 0.05,
            deliveryMode: "background",
            clickType: "single",
            coordinateSpace: "window_relative",
            targetWindowId: 45,
            inputCoordinates: input,
            screenCoordinates: clickResult === "misplaced" ? { x: -4, y: 5 } : resolved,
            clickLocation: resolved,
            targetPoint: {
              source: "coordinates",
              original: input,
              resolved,
              coordinate: {
                coordinateSpace: "window_relative",
                input,
                resolved,
                targetPID: 37,
                targetApp: "Disposable",
                targetWindow: {
                  windowID: 45,
                  title: "Test",
                  bounds: { ...resolved, width: 1, height: 1 },
                },
              },
            },
          },
        }),
      };
    }
    default:
      throw new Error("Unexpected native operation");
  }
};

const environmentId = EnvironmentId.make("mac");
const threadId = ThreadId.make("thread:mac");
const projectId = ProjectId.make("project:mcp-test");
const clientInfo = { name: "package-check", version: "1" };
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("Unexpected client request"),
});
const stores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer,
  EventStore.layer,
  FeatureStateStore.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const check = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // t3-plugins publishes only a companion's two newest builds, so these move with each release.
  const dist = "https://scriptedalchemy.github.io/t3-plugins/peekaboo/peekaboo-v6/00fb0d2d5ebb/";
  const pin = "00fb0d2d5ebbd9573c0b5372e9e2ed8aa9fbf4ac2ae54b387057a263d87bce2c";
  const priorDist =
    "https://scriptedalchemy.github.io/t3-plugins/peekaboo/peekaboo-v5/09abe5eb5a02/";
  const priorPin = "09abe5eb5a02ada93eade085baf19e08d75316f136f794cb5419cb3030f601e7";
  yield* Effect.gen(function* () {
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const unsupported = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
      Effect.provide(FeaturePluginInstaller.layer(home)),
    );
    const failure = yield* Effect.flip(unsupported.enable(dist, pin));
    NodeAssert.match(failure.message, /No companion variant supports linux/);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(CompanionLibc, "glibc"),
  );
  const alternate = (yield* HostProcess.Architecture) === "arm64" ? "x64" : "arm64";
  yield* Effect.gen(function* () {
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const other = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
      Effect.provide(FeaturePluginInstaller.layer(home)),
    );
    yield* other.enable(dist, pin);
    NodeAssert.equal(peekabooSelection(yield* readFeatureInstallation(home)), "installed");
  }).pipe(Effect.provideService(HostProcess.Architecture, alternate));
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const installer = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
    Effect.provide(FeaturePluginInstaller.layer(root)),
    // The address does not resolve, so enabling this release again must use the saved copy.
    Effect.provideService(HostProcess.Environment, {
      T3CODE_FEATURE_COMPANION_CATALOG: `[{"title":"Peekaboo","source":"https://releases.invalid/peekaboo/","manifestSha256":"${pin}"}]`,
    }),
  );
  yield* Effect.flip(installer.enable(dist, "0".repeat(64)));
  const previous = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const staging = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const download = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
    Effect.provide(FeaturePluginInstaller.layer(staging)),
  );
  yield* download.stage(priorDist, priorPin);
  const store = yield* featureInstallationRoot(staging);
  yield* fs.copy(path.join(store, "installed"), path.join(previous, "plugin-artifacts/installed"));
  const manifest = path.join(previous, FEATURE_COMPANION_MANIFEST);
  yield* fs.copyFile(path.join(store, "locks", priorPin + ".json"), manifest);
  yield* installer.enable(previous, priorPin);
  const prior = yield* readFeatureInstallation(root);
  NodeAssert.equal(prior?.selection.plugins[0]?.release.releaseId, "peekaboo-v5");
  const accessFile = path.join(root, PEEKABOO_ACCESS_FILE);
  const savedGrant = yield* encodeGrant({
    id: "prior",
    level: "full",
    grantedAt: "2026-01-01T00:00:00.000Z",
  });
  yield* fs.writeFileString(accessFile, savedGrant);
  yield* installer.stage(dist, pin);
  NodeAssert.equal((yield* installer.status())?.lockSha256, priorPin);
  NodeAssert.equal((yield* installer.enable(dist, pin)).lockSha256, pin);
  NodeAssert.equal(yield* fs.readFileString(accessFile), savedGrant);
  yield* fs.remove(accessFile);
  const installed = yield* readFeatureInstallation(root);
  NodeAssert.ok(installed);
  NodeAssert.equal(peekabooSelection(installed), "installed");
  const release = installed.selection.plugins[0]!.release;
  NodeAssert.ok("operations" in release);
  NodeAssert.equal(release.releaseId, peekabooRelease.releaseId);
  NodeAssert.deepStrictEqual(release.tools, peekabooRelease.tools);
  const selection = yield* serveInstalledNode({
    selection: projectServerFeatures(installed.selection),
    nodeFiles: installed.nodeFiles,
  });
  const runtimeLayer = Layer.merge(
    FeatureRuntime.layerFromSelection(selection),
    EventSink.layer,
  ).pipe(
    Layer.provideMerge(FeatureHostLayers.layerEvents),
    Layer.provideMerge(PeekabooAccess.layerTest(undefined)),
    Layer.provideMerge(stores),
  );
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const previews = yield* FeaturePreviews.FeaturePreviews;
    const access = yield* PeekabooAccess.PeekabooAccess;
    const manage = (input: Parameters<typeof PeekabooAccess.manage>[0]) =>
      PeekabooAccess.manage(input, { access, previews, installed });
    NodeAssert.equal(runtime.tools.length, 4);
    const projects = yield* ProjectStore.ProjectStoreV2;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      sequence: 1,
      eventId: EventId.make("event:mac"),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Disposable",
        workspaceRoot: root,
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
    yield* threads.apply(
      threadCreatedEvent("event:thread", makeThread(threadId, now, { projectId })),
    );
    const sink = yield* EventSink.EventSinkV2;
    let active: ReturnType<typeof makeRun> | undefined;
    const finish = Effect.fn("checkPeekaboo.finish")(function* () {
      if (!active) return;
      yield* sink.write({
        events: [
          runEvent("finish:" + active.id, "run.updated", {
            ...active,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      active = undefined;
    });
    let ordinal = 0;
    const dispatch = Effect.fn("checkPeekaboo.dispatch")(function* (
      source: "web" | "mobile" | "mcp" | "scheduled" | "server" | "queued" = "web",
    ) {
      if (source !== "queued") yield* finish();
      const run = makeRun(threadId, RunId.make("run:" + ++ordinal), now, {
        status: source === "queued" ? "queued" : "running",
        ordinal,
      });
      const message = makeMessage(threadId, run.userMessageId, now, {
        role: "user",
        runId: run.id,
        createdBy: source === "mcp" || source === "server" ? "agent" : "user",
        creationSource: source === "scheduled" || source === "queued" ? "web" : source,
        ...(source === "scheduled" && { scheduledTaskId: ScheduledTaskId.make("task:fixture") }),
      });
      const command = {
        threadId,
        commandType: "message.dispatch",
        commandId: CommandId.make("dispatch:" + ordinal),
        acceptedAt: now,
        events: [
          runEvent("create:" + ordinal, "run.created", run),
          messageUpdatedEvent("message:" + ordinal, message),
        ],
        effects: [],
      };
      NodeAssert.ok((yield* sink.commitCommand(command)).committed);
      if (source !== "queued") active = run;
      NodeAssert.equal((yield* threads.getThreadShell(threadId))?.activeRunId, active?.id);
      return { command, run };
    });
    const registry = Context.get(
      yield* Layer.build(McpSessionRegistry.layer).pipe(
        Effect.provideService(FeatureRuntime.InstalledFeatures, installed),
        Effect.provideService(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
        Effect.provideService(HttpServer.HttpServer, {
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
          serve: () => Effect.die("unused"),
        }),
      ),
      McpSessionRegistry.McpSessionRegistry,
    );
    const restricted = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    NodeAssert.equal(restricted.config.peekaboo, "unavailable");
    const { config } = yield* registry.issue({
      threadId,
      allowPeekaboo: true,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    NodeAssert.equal(config.peekaboo, "installed");
    const token = config.authorizationHeader.slice(7);
    const invocation = yield* registry.resolve(token);
    NodeAssert.ok(invocation);
    let mode: "full-access" | "approval-required" = "full-access";
    let linked = false;
    const mcp = yield* Layer.build(
      McpHttpServer.layerFeatureToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              threads.getThreadShell(id).pipe(
                Effect.orDie,
                Effect.map(
                  (shell) =>
                    shell && {
                      ...shell,
                      runtimeMode: mode,
                      ...(linked && {
                        linkOrigin: { sessionId: "link", label: "Peer", access: "auto" as const },
                      }),
                    },
                ),
              ),
          }),
        ),
        Layer.provide(Layer.succeed(FeatureRuntime.FeatureRuntime, runtime)),
        Layer.provide(Layer.succeed(FeaturePreviews.FeaturePreviews, previews)),
        Layer.provide(Layer.succeed(PeekabooAccess.PeekabooAccess, access)),
      ),
    );
    const server = Context.get(mcp, McpServer.McpServer);
    const call = (
      suffix: string,
      args: Record<string, unknown>,
      scope: McpInvocationContext.McpInvocationScope = invocation,
    ) => {
      const tool = server.tools.find((entry) => entry.tool.name.endsWith(suffix));
      NodeAssert.ok(tool, suffix);
      return server.callTool({ name: tool.tool.name, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          isSessionCurrent:
            scope.isSessionCurrent ?? registry.resolve(token).pipe(Effect.map(Boolean)),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    };
    const read = <A>(result: McpSchema.CallToolResult, schema: Schema.Codec<A, unknown>) => {
      const block = result.content[0];
      NodeAssert.ok(block?.type === "text");
      NodeAssert.ok(!result.isError, block.text);
      return Schema.decodeSync(Schema.fromJsonString(schema))(block.text);
    };
    const restrictedScope = yield* registry.resolve(restricted.config.authorizationHeader.slice(7));
    NodeAssert.ok(restrictedScope);
    const hidden = yield* Effect.flip(call("peekaboo_apps", { input: {} }, restrictedScope));
    NodeAssert.ok(isInvalidParams(hidden));
    const outsideClient = yield* Effect.flip(
      call(
        "peekaboo_apps",
        { input: {} },
        {
          ...invocation,
          thread: undefined,
          client: { sessionId: "client", label: "external", access: "full-access" },
        },
      ),
    );
    NodeAssert.ok(isInvalidParams(outsideClient));
    const appsCall = () => call("peekaboo_apps", { input: {} });
    NodeAssert.ok((yield* appsCall()).isError);
    yield* dispatch();
    // Installing the companion grants nothing until the user turns access on.
    const off = yield* appsCall();
    NodeAssert.ok(
      off.content.some((part) => part.type === "text" && part.text.includes("access is off")),
    );
    NodeAssert.equal(nativeCalls, 0);
    const initial = yield* manage({
      action: "enable",
      environmentId,
      executionHost: "0".repeat(64),
    });
    NodeAssert.equal(initial.os.state, "ready");
    const afterReadiness = nativeCalls;
    NodeAssert.ok((yield* appsCall()).isError);
    const { command: firstCommand, run: firstRun } = yield* dispatch();
    mode = "approval-required";
    NodeAssert.ok((yield* appsCall()).isError);
    mode = "full-access";
    linked = true;
    NodeAssert.ok((yield* appsCall()).isError);
    linked = false;
    const binding = runtime.tools.find((entry) => entry.declaration.localId === "peekaboo_apps")!;
    const principal = { sessionId: config.providerSessionId, scopes: [AuthOrchestrationReadScope] };
    const requestId = "direct";
    NodeAssert.equal(
      (yield* Effect.flip(
        runtime.invoke(
          {
            pluginId: binding.pluginId,
            releaseId: binding.releaseId,
            generation: binding.generation,
            scope: { environmentId, projectId, threadId },
            requestId,
            input: {},
            operationId: "peekaboo_apps",
            operationVersion: binding.version,
          },
          principal,
        ),
      )).code,
      "forbidden",
    );
    NodeAssert.equal(
      (yield* Effect.flip(
        runtime.invokeTool(
          {
            name: binding.name,
            threadId,
            environmentId,
            requestId,
            input: {},
          },
          principal,
        ),
      )).code,
      "forbidden",
    );
    NodeAssert.equal(nativeCalls, afterReadiness);
    denied = true;
    const forbidden = yield* call("peekaboo_apps", { input: {} });
    NodeAssert.ok(forbidden.isError);
    NodeAssert.ok(
      forbidden.content.some(
        (part) => part.type === "text" && part.text.includes("screen-recording-denied"),
      ),
    );
    denied = false;
    const list = yield* call("peekaboo_apps", { input: {} });
    const apps = read(
      list,
      Schema.Struct({ value: Schema.Array(Schema.Struct({ appId: Schema.String })) }),
    );
    NodeAssert.equal(
      (yield* call("peekaboo_apps", { threadId: "other", input: {} })).isError,
      true,
    );
    NodeAssert.equal(
      (yield* call("peekaboo_apps", { input: {} }, { ...invocation, runtimeModeCeiling: "auto" }))
        .isError,
      true,
    );
    const listWindows = () => call("peekaboo_windows", { input: { appId: apps.value[0]!.appId } });
    const choose = Effect.fn("checkPeekaboo.choose")(function* (index = 1) {
      const windows = read(
        yield* listWindows(),
        Schema.Struct({ value: Schema.Array(Schema.Struct({ windowId: Schema.String })) }),
      );
      return { input: { windowId: windows.value[index]!.windowId } };
    });
    const replacement = yield* registry.issue({
      threadId,
      allowPeekaboo: true,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const replacementToken = replacement.config.authorizationHeader.slice(7);
    const otherSession = yield* registry.resolve(replacementToken);
    NodeAssert.ok(otherSession);
    const second = {
      ...otherSession,
      isSessionCurrent: registry.resolve(replacementToken).pipe(Effect.map(Boolean)),
    };
    const open = yield* choose();
    NodeAssert.ok((yield* call("peekaboo_observe", open, second)).isError);
    const observed = yield* call("peekaboo_observe", open);
    const frame = Schema.Struct({
      value: Schema.Struct({ handle: PluginPreviewHandle, observation: PluginPreviewObservation }),
      geometry: Schema.Struct({ pixelScale: Schema.Number }),
    });
    const first = read(observed, frame);
    NodeAssert.equal(first.geometry.pixelScale, 1);
    NodeAssert.equal(observed.content[1]?.type, "image");
    NodeAssert.ok(
      !observed.content.some((part) => part.type === "text" && part.text.includes(snapshot)),
    );
    NodeAssert.equal((yield* call("peekaboo_observe", open)).isError, true);
    const { handle, observation } = first.value;
    const request = { ...handle, mediaId: observation.mediaId, x: 0, y: 0 };
    const viewer = { ...handle, threadId, environmentId };
    NodeAssert.ok((yield* call("peekaboo_observe", { input: { handle } }, second)).isError);
    NodeAssert.ok((yield* call("t3_feature_preview_click", request, second)).isError);
    NodeAssert.deepEqual(
      (yield* previews.frame(viewer, { scopes: [AuthOrchestrationReadScope] })).bytes,
      new Uint8Array(png),
    );
    const outside = yield* Effect.flip(
      previews.click({ ...viewer, ...request }, { scopes: [AuthNativeInputScope] }),
    );
    NodeAssert.equal(outside.code, "forbidden");
    NodeAssert.equal(
      (yield* call(
        "t3_feature_preview_click",
        { ...request, threadId },
        {
          ...invocation,
          thread: { ...invocation.thread, threadId: ThreadId.make("other") },
        },
      )).isError,
      true,
    );
    NodeAssert.ok(!(yield* call("t3_feature_preview_click", request)).isError);
    NodeAssert.equal((yield* call("t3_feature_preview_click", request)).isError, true);
    NodeAssert.equal(clicks, 1);
    for (const response of ["unverifiable", "misplaced"] as const) {
      clickResult = response;
      const before: number = clicks;
      const next = read(yield* call("peekaboo_observe", { input: { handle } }), frame);
      const uncertain = { ...request, mediaId: next.value.observation.mediaId };
      const result = yield* call("t3_feature_preview_click", uncertain);
      NodeAssert.ok(result.isError);
      NodeAssert.ok(
        result.content.some(
          (part) => part.type === "text" && part.text.includes("input-uncertain"),
        ),
      );
      NodeAssert.equal(clicks, before + 1);
      const afterDispatch: number = nativeCalls;
      NodeAssert.equal((yield* call("t3_feature_preview_click", uncertain)).isError, true);
      NodeAssert.equal(nativeCalls, afterDispatch);
      NodeAssert.equal(clicks, before + 1);
    }
    const fresh = read(yield* call("peekaboo_observe", { input: { handle } }), frame);
    NodeAssert.notEqual(fresh.value.observation.mediaId, observation.mediaId);
    const outstanding = yield* choose();
    // A request queued before Stop must not silently restart capture when it starts running.
    const queued = yield* dispatch("queued");
    mode = "approval-required";
    NodeAssert.ok(!(yield* call("peekaboo_stop", { input: handle })).isError);
    mode = "full-access";
    const stopped = Effect.fn("checkPeekaboo.stopped")(function* (choice: typeof outstanding) {
      const before = nativeCalls;
      NodeAssert.ok((yield* call("peekaboo_observe", choice)).isError);
      NodeAssert.ok((yield* listWindows()).isError);
      NodeAssert.ok(
        (yield* call("peekaboo_apps", { input: { authorized: true, runId: active?.id } })).isError,
      );
      NodeAssert.equal(nativeCalls, before);
    });
    yield* stopped(outstanding);
    NodeAssert.ok((yield* call("peekaboo_apps", { input: {} }, second)).isError);
    // A steer or restart of the active run adds a user message without creating a run.
    const steer = makeMessage(threadId, MessageId.make("message:steer"), now, {
      role: "user",
      runId: firstRun.id,
      creationSource: "web",
    });
    const committed = yield* sink.commitCommand({
      threadId,
      commandType: "message.dispatch",
      commandId: CommandId.make("dispatch:steer"),
      acceptedAt: now,
      events: [messageUpdatedEvent("message:steer", steer)],
      effects: [],
    });
    NodeAssert.ok(committed.committed);
    NodeAssert.equal((yield* threads.getThreadShell(threadId))?.activeRunId, firstRun.id);
    const beforeSteerCall: number = nativeCalls;
    const blocked = yield* appsCall();
    NodeAssert.ok(blocked.isError);
    NodeAssert.equal(nativeCalls, beforeSteerCall);
    NodeAssert.ok(
      blocked.content.some(
        (part) =>
          part.type === "text" &&
          part.text.includes("current run to finish") &&
          part.text.includes("new message from web or mobile"),
      ),
    );
    yield* stopped(outstanding);
    NodeAssert.equal((yield* sink.commitCommand(firstCommand)).committed, false);
    yield* stopped(outstanding);
    yield* finish();
    active = { ...queued.run, status: "running", startedAt: now };
    yield* sink.write({ events: [runEvent("start-queued", "run.updated", active)] });
    NodeAssert.equal((yield* threads.getThreadShell(threadId))?.activeRunId, active.id);
    yield* stopped(outstanding);
    for (const source of ["mcp", "scheduled", "server"] as const) {
      yield* dispatch(source);
      yield* stopped(outstanding);
    }
    yield* dispatch("mobile");
    NodeAssert.ok((yield* call("peekaboo_observe", outstanding)).isError);
    NodeAssert.equal(
      (yield* call("t3_feature_preview_click", {
        ...request,
        mediaId: fresh.value.observation.mediaId,
      })).isError,
      true,
    );
    NodeAssert.equal((yield* call("peekaboo_observe", { input: { handle } })).isError, true);
    const observe = Effect.fn("checkPeekaboo.observe")(function* (index = 1) {
      return read(yield* call("peekaboo_observe", yield* choose(index)), frame).value;
    });
    const a = yield* observe();
    const b = yield* observe(0);
    const stale = yield* choose();
    const duringWindowLookup = Effect.fn("checkPeekaboo.duringWindowLookup")(function* <E, R>(
      operation: Effect.Effect<McpSchema.CallToolResult, E, R>,
    ) {
      const gate = {
        command: "window",
        started: Promise.withResolvers<void>(),
        resume: Promise.withResolvers<void>(),
      };
      pause = gate;
      const pending = yield* operation.pipe(Effect.forkChild);
      yield* Effect.promise(() => gate.started.promise).pipe(Effect.timeout("5 seconds"));
      return Effect.gen(function* () {
        gate.resume.resolve();
        NodeAssert.ok((yield* Fiber.join(pending)).isError);
      });
    });
    const listing = yield* duringWindowLookup(listWindows());
    const capturing = yield* duringWindowLookup(
      call("peekaboo_observe", { input: { handle: b.handle } }),
    );
    const viewerStop = previews.stop(
      { ...a.handle, threadId, environmentId },
      { scopes: [AuthPreviewOperateScope] },
    );
    yield* viewerStop;
    yield* listing;
    yield* capturing;
    yield* stopped(stale);
    yield* Effect.flip(
      previews.frame(
        { ...b.handle, threadId, environmentId },
        { scopes: [AuthOrchestrationReadScope] },
      ),
    );
    const otherClick = { ...b.handle, mediaId: b.observation.mediaId, x: 0, y: 0 };
    NodeAssert.ok((yield* call("t3_feature_preview_click", otherClick)).isError);
    yield* dispatch();
    NodeAssert.ok((yield* call("peekaboo_observe", stale)).isError);
    NodeAssert.ok((yield* call("peekaboo_observe", { input: { handle: b.handle } })).isError);
    const choice = yield* choose();
    yield* Effect.flip(viewerStop);
    NodeAssert.ok((yield* call("peekaboo_stop", { input: b.handle })).isError);
    const running = read(yield* call("peekaboo_observe", choice), frame).value;
    const beforeStop = yield* choose();
    const clicking = yield* duringWindowLookup(
      call("t3_feature_preview_click", {
        ...running.handle,
        mediaId: running.observation.mediaId,
        x: 0,
        y: 0,
      }),
    );
    yield* sink.commitCommand({
      threadId,
      commandId: CommandId.make("thread-stop"),
      commandType: "thread.stop",
      acceptedAt: now,
      events: [],
      effects: [],
    });
    yield* clicking;
    yield* stopped(beforeStop);
    yield* dispatch();
    NodeAssert.ok((yield* call("peekaboo_observe", beforeStop)).isError);
    const terminal = yield* observe();
    yield* finish();
    NodeAssert.ok((yield* call("peekaboo_apps", { input: {} })).isError);
    yield* Effect.flip(
      previews.frame(
        { ...terminal.handle, threadId, environmentId },
        { scopes: [AuthOrchestrationReadScope] },
      ),
    );
    yield* dispatch();
    const last = yield* observe();
    NodeAssert.equal(clicks, 3);
    // Revoking with a frame outstanding denies its input, even after access returns.
    const pendingClick = { ...last.handle, mediaId: last.observation.mediaId, x: 0, y: 0 };
    denied = true;
    const revoked = yield* manage({ action: "revoke" });
    denied = false;
    NodeAssert.deepEqual(
      { access: revoked.access, companion: revoked.companion, os: revoked.os },
      {
        access: null,
        companion: "installed",
        os: {
          state: "missing",
          permissions: ["screen-recording", "accessibility", "event-synthesizing"],
        },
      },
    );
    NodeAssert.ok((yield* call("t3_feature_preview_click", pendingClick)).isError);
    yield* Effect.flip(
      previews.frame(
        { ...last.handle, threadId, environmentId },
        { scopes: [AuthOrchestrationReadScope] },
      ),
    );
    yield* dispatch();
    const revokedCall = yield* call("peekaboo_apps", { input: {} });
    NodeAssert.ok(
      revokedCall.content.some(
        (part) => part.type === "text" && part.text.includes("access is off"),
      ),
    );
    const enabled = yield* manage({
      action: "enable",
      environmentId,
      executionHost: "0".repeat(64),
    });
    NodeAssert.deepEqual(
      { access: enabled.access?.level, os: enabled.os },
      { access: "full", os: { state: "ready" } },
    );
    NodeAssert.ok((yield* call("t3_feature_preview_click", pendingClick)).isError);
    // Any access change ends the current request. The next user message continues normally.
    NodeAssert.ok((yield* call("peekaboo_apps", { input: {} })).isError);
    yield* dispatch();
    const beforeRollback = yield* observe();
    NodeAssert.equal(clicks, 3);
    const companions = { installer, access, previews };
    NodeAssert.ok(access.current());
    // Roll back with every prior source gone. Only the copy saved by the upgrade is left.
    yield* fs.remove(previous, { recursive: true });
    yield* fs.remove(staging, { recursive: true });
    const saved = ({ companions, canRollback }: FeatureCompanionManagementResult) => ({
      companions,
      canRollback,
    });
    const companion = (releaseId: string, manifestSha256: string) => ({
      companions: [{ pluginId: "t3/peekaboo", releaseId, manifestSha256, enabled: true }],
      canRollback: true,
    });
    NodeAssert.deepEqual(
      saved(yield* PeekabooAccess.manageCompanions({ action: "rollback" }, companions)),
      companion("peekaboo-v5", priorPin),
    );
    // Without publisher records, rollback cannot establish continuity of trust.
    NodeAssert.equal(access.current(), undefined);
    NodeAssert.equal(access.companionDisabled(), true);
    const rolledBack = yield* readFeatureInstallation(root);
    NodeAssert.equal(peekabooSelection(rolledBack), "installed");
    NodeAssert.deepEqual(rolledBack?.selection, prior?.selection);
    NodeAssert.deepEqual(rolledBack?.nodeFiles, prior?.nodeFiles);
    NodeAssert.deepEqual(
      saved(
        yield* PeekabooAccess.manageCompanions(
          { action: "enable", manifestSha256: pin },
          companions,
        ),
      ),
      companion(peekabooRelease.releaseId, pin),
    );
    const restored = yield* readFeatureInstallation(root);
    NodeAssert.deepEqual(restored?.selection, installed.selection);
    NodeAssert.deepEqual(restored?.nodeFiles, installed.nodeFiles);
    NodeAssert.equal(access.current(), undefined);
    yield* Effect.flip(
      previews.frame(
        { ...beforeRollback.handle, threadId, environmentId },
        { scopes: [AuthOrchestrationReadScope] },
      ),
    );
    NodeAssert.ok(
      (yield* call("t3_feature_preview_click", {
        ...beforeRollback.handle,
        mediaId: beforeRollback.observation.mediaId,
        x: 0,
        y: 0,
      })).isError,
    );
    const restarted = yield* PeekabooAccess.PeekabooAccess.pipe(
      Effect.provide(PeekabooAccess.layerTest("full")),
    );
    const afterRestart = { installer, access: restarted, previews };
    NodeAssert.ok(restarted.current());
    yield* PeekabooAccess.manageCompanions(
      { action: "disable", pluginId: "t3/peekaboo" },
      afterRestart,
    );
    NodeAssert.equal(peekabooSelection(yield* readFeatureInstallation(root)), undefined);
    NodeAssert.equal(restarted.current(), undefined);
    yield* PeekabooAccess.manageCompanions({ action: "rollback" }, afterRestart);
    NodeAssert.equal(peekabooSelection(yield* readFeatureInstallation(root)), "installed");
    NodeAssert.equal(restarted.current(), undefined);
    NodeAssert.equal(clicks, 3);
    yield* registry.revokeThread(threadId);
    yield* Effect.flip(
      previews.frame(
        { ...last.handle, threadId, environmentId },
        { scopes: [AuthOrchestrationReadScope] },
      ),
    );
    NodeAssert.equal((yield* call("peekaboo_apps", { input: {} })).isError, true);
  }).pipe(Effect.provide(runtimeLayer), Effect.scoped);
  yield* Console.log(
    "Verified Peekaboo " + pin + " through installed MCP with an isolated CLI fixture.",
  );
});

if (import.meta.main) {
  const childProcess: typeof import("node:child_process") = NodeModule.createRequire(
    import.meta.url,
  )("node:child_process");
  // The plugin runs the CLI through a shell guard and stops it by closing the guard's stdin.
  const fixture = (
    file: string,
    [flag, , name, executable, ...args]: [string, string, string, string, ...string[]],
    options: { env: Record<string, string> },
    callback: (error: Error | null, stdout: string) => void,
  ) => {
    NodeAssert.deepEqual([file, flag, name], ["/bin/sh", "-c", "sh"]);
    let settled = false;
    const finish = (error: Error | null, stdout = "") => {
      if (settled) return;
      settled = true;
      callback(error, stdout);
      child.emit("close");
    };
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      stdin: { destroy: () => finish(new Error("Stopped")) },
    });
    cli(executable, args, options).then(({ stdout }) => finish(null, stdout), finish);
    return child;
  };
  NodeAssert.ok(Reflect.set(childProcess, "execFile", fixture));
  const os: typeof import("node:os") = NodeModule.createRequire(import.meta.url)("node:os");
  NodeAssert.ok(Reflect.set(os, "platform", () => "darwin"));
  NodeAssert.ok(Reflect.set(os, "userInfo", () => ({ homedir: os.tmpdir() })));
  NodeModule.syncBuiltinESMExports();
  NodeAssert.equal(childProcess.execFile, fixture);
  check.pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
