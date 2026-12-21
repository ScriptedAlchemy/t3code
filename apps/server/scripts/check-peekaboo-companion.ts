#!/usr/bin/env node

// oxlint-disable effecttsgo/node-builtin-import -- This isolated package check replaces the remote's CLI boundary before loading it.
import * as NodeAssert from "node:assert/strict";
import * as NodeModule from "node:module";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthNativeInputScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  PluginPreviewHandle,
  PluginPreviewObservation,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { FEATURE_COMPANION_MANIFEST } from "@t3tools/plugin-api/feature-installation";
import { projectServerFeatures } from "@t3tools/plugin-api/feature-release";
import { readFeatureInstallation } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Read the in-process server built by McpHttpServer.layerFeatureToolkit to exercise its installed tools.
import { McpSchema, McpServer } from "effect/ai";
import * as Digest from "effect/crypto/Digest";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../src/mcp/McpSessionRegistry.ts";
import { liveThreadShell } from "../src/mcp/McpToolAccess.testkit.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeaturePluginInstaller from "../src/plugins/FeaturePluginInstaller.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeaturePreviews from "../src/plugins/FeaturePreviews.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import { serveInstalledNode } from "../src/plugins/installedNodeArtifacts.ts";
import { peekabooSelection } from "../src/plugins/Peekaboo.ts";

const isInvalidParams = Schema.is(McpSchema.InvalidParams);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWP4DwQACfsD/c8LaHIAAAAASUVORK5CYII=",
  "base64",
);
const snapshot = "ps1_" + "a".repeat(32);
let clicks = 0;
let confirmed = true;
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
  const data = (value: unknown, effect?: string) => ({
    stdout: JSON.stringify({ success: true, data: value, effect }),
  });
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
          { window_title: "Test", window_id: 45, bounds: { x: 4, y: 5, width: 1, height: 1 } },
        ],
      });
    case "see": {
      const file = args[args.indexOf("--path") + 1]!;
      await NodeFSP.writeFile(file, png);
      return data({
        files: [{ window_id: 45, path: file, mime_type: "image/png" }],
        snapshot_id: snapshot,
        observations: [
          {
            coordinates: {
              coordinate_space: "global_display_points",
              logical_bounds: [
                [4, 5],
                [1, 1],
              ],
              image_size_pixels: { width: 1, height: 1 },
              scale_factor: 1,
            },
          },
        ],
      });
    }
    case "click":
      NodeAssert.equal(args[args.indexOf("--snapshot") + 1], snapshot);
      clicks++;
      return data(
        {
          deliveryMode: "background",
          coordinateSpace: "window_relative",
          targetWindowId: 45,
          inputCoordinates: { x: 0, y: 0 },
        },
        confirmed ? "confirmed" : "unverifiable",
      );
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
  FeatureStateStore.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const check = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dist = yield* path.fromFileUrl(
    new URL("../../../packages/plugin-peekaboo/dist", import.meta.url),
  );
  const digest = yield* Digest.Digest;
  const pin = yield* digest.digestHex(
    Digest.sha256,
    yield* fs.readFile(path.join(dist, FEATURE_COMPANION_MANIFEST)),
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
  );
  yield* Effect.flip(installer.enable(dist, "0".repeat(64)));
  const previous = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  yield* fs.copy(dist, previous);
  const manifest = path.join(previous, FEATURE_COMPANION_MANIFEST);
  const older = (yield* fs.readFileString(manifest)).replaceAll('"minNapi":8', '"minNapi":7');
  yield* fs.writeFileString(manifest, older);
  const priorPin = yield* digest.digestHex(Digest.sha256, yield* fs.readFile(manifest));
  NodeAssert.notEqual(priorPin, pin);
  yield* installer.enable(previous, priorPin);
  yield* installer.stage(dist, pin);
  NodeAssert.equal((yield* installer.status())?.lockSha256, priorPin);
  NodeAssert.equal((yield* installer.enable(dist, pin)).lockSha256, pin);
  const installed = yield* readFeatureInstallation(root);
  NodeAssert.ok(installed);
  NodeAssert.equal(peekabooSelection(installed), "installed");
  const selection = yield* serveInstalledNode({
    selection: projectServerFeatures(installed.selection),
    nodeFiles: installed.nodeFiles,
  });
  const runtimeLayer = FeatureRuntime.layerFromSelection(selection).pipe(
    Layer.provideMerge(FeaturePreviews.layer),
    Layer.provideMerge(stores),
  );
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const previews = yield* FeaturePreviews.FeaturePreviews;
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
    const mcp = yield* Layer.build(
      McpHttpServer.layerFeatureToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.updateService(ThreadManagement.ThreadManagementService, (service) => ({
          ...service,
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        })),
        Layer.provide(makeMcpTestBaseLayer({ baseDir: root, name: "peekaboo-package" })),
        Layer.provide(Layer.succeed(FeatureRuntime.FeatureRuntime, runtime)),
        Layer.provide(Layer.succeed(FeaturePreviews.FeaturePreviews, previews)),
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
          isSessionCurrent: registry.resolve(token).pipe(Effect.map(Boolean)),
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
    const windows = read(
      yield* call("peekaboo_windows", { input: { appId: apps.value[0]!.appId } }),
      Schema.Struct({ value: Schema.Array(Schema.Struct({ windowId: Schema.String })) }),
    );
    const open = { input: { windowId: windows.value[0]!.windowId } };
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
    confirmed = false;
    const next = read(yield* call("peekaboo_observe", { input: { handle } }), frame);
    const uncertain = { ...request, mediaId: next.value.observation.mediaId };
    const result = yield* call("t3_feature_preview_click", uncertain);
    NodeAssert.ok(result.isError);
    NodeAssert.ok(
      result.content.some((part) => part.type === "text" && part.text.includes("input-uncertain")),
    );
    NodeAssert.equal((yield* call("t3_feature_preview_click", uncertain)).isError, true);
    const fresh = read(yield* call("peekaboo_observe", { input: { handle } }), frame);
    NodeAssert.notEqual(fresh.value.observation.mediaId, observation.mediaId);
    NodeAssert.ok(!(yield* call("peekaboo_stop", { input: handle })).isError);
    NodeAssert.equal(
      (yield* call("t3_feature_preview_click", {
        ...request,
        mediaId: fresh.value.observation.mediaId,
      })).isError,
      true,
    );
    NodeAssert.equal((yield* call("peekaboo_observe", { input: { handle } })).isError, true);
    NodeAssert.equal(clicks, 2);
    yield* registry.revokeThread(threadId);
    NodeAssert.equal((yield* call("peekaboo_apps", { input: {} })).isError, true);
  }).pipe(Effect.provide(runtimeLayer), Effect.scoped);
  yield* installer.disable("t3/peekaboo");
  NodeAssert.equal(peekabooSelection(yield* readFeatureInstallation(root)), undefined);
  yield* installer.rollback();
  NodeAssert.equal(peekabooSelection(yield* readFeatureInstallation(root)), "installed");
  yield* Console.log(
    "Verified Peekaboo " + pin + " through installed MCP with an isolated CLI fixture.",
  );
});

if (import.meta.main) {
  const childProcess: typeof import("node:child_process") = NodeModule.createRequire(
    import.meta.url,
  )("node:child_process");
  const fixture = Object.assign(
    () => {
      throw new Error("Unexpected subprocess");
    },
    { [NodeUtil.promisify.custom]: cli },
  );
  NodeAssert.ok(Reflect.set(childProcess, "execFile", fixture));
  NodeModule.syncBuiltinESMExports();
  NodeAssert.equal(childProcess.execFile, fixture);
  check.pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
