import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import {
  AuthNativeInputScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
} from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { NativeInputAccessAction } from "@t3tools/contracts/nativeInputAccess";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  PLUGIN_PREVIEW_MAX_FRAME_BYTES,
  PluginPreviewError,
  type PluginPreviewObservation,
} from "@t3tools/contracts/pluginPreview";
import {
  PluginOperationJson,
  PluginOperationError,
  PluginCommandError,
} from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  FeaturePreviews as PublicFeaturePreviews,
  type FeaturePreviewCapture,
  type FeaturePreviewImplementation,
} from "@t3tools/plugin-api/feature-preview";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import { implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { nativeInputOperations, nativeInputRelease } from "../../testkit/FeatureTools.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeRun,
  messageUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as FeatureToolkit from "../mcp/toolkits/features/toolkit.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FeaturePreviews from "./FeaturePreviews.ts";
import * as NativeInputAccess from "./NativeInputAccess.ts";
import {
  boot,
  nativeInputInstallation,
  nativePluginId,
  noSavedSelection,
  secondNativePluginId,
} from "./NativeInputAccess.testkit.ts";
import {
  compileFeatureOperations,
  type FeaturePrincipal,
  makeFeatureDispatch,
} from "./FeatureRuntime.ts";
import {
  compileFeatureTools,
  type FeatureToolBinding,
  type ToolDispatch,
} from "./FeatureToolDispatch.ts";

const environmentId = EnvironmentId.make("environment:previews");
const projectId = ProjectId.make("project:previews");
const threadId = ThreadId.make("thread:previews");
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const scope = { environmentId, projectId, threadId };
const reader = { scopes: [AuthOrchestrationReadScope] };
const operator = { scopes: [AuthOrchestrationReadScope, AuthPreviewOperateScope] };
const target = {
  executionHostId: "host",
  sourceSessionId: "source",
  targetId: "screen",
  title: "Screen",
};
const png = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3FoAAAAASUVORK5CYII=",
    "base64",
  ),
);
const captured: FeaturePreviewCapture = {
  bytes: png,
  contentType: "image/png",
  width: 1,
  height: 1,
  capturedAt: "2026-11-01T00:00:00.000Z",
  receipt: "adapter-private-receipt",
  geometry: {
    coordinateSystem: "screen",
    origin: { x: -20, y: 0 },
    logicalSize: { width: 1, height: 1 },
    pixelScale: 1,
    rotation: 0,
  },
};
const project: ProjectStore.ProjectRow = {
  projectId,
  title: "Canonical project",
  hasCustomTitle: false,
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  deletedAt: null,
};
const thread: OrchestrationV2AppThread = {
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId,
  title: "Canonical thread",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
};
function layer(
  readThread = (id: ThreadId) =>
    id === threadId ? (thread as OrchestrationV2AppThread | null) : null,
  selectedEnvironment = environmentId,
  readAvailable = () => true,
  access = NativeInputAccess.layerTest(undefined),
) {
  return FeaturePreviews.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SecureRandom.layerWebCrypto,
        access,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(selectedEnvironment),
        }),
        Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (real) => ({
            ...real,
            get: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          })),
        ).pipe(
          Layer.provide(ProjectStore.layer),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
        Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
            ...real,
            findThread: (id) =>
              readAvailable()
                ? Effect.succeed(readThread(id))
                : Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: id })),
          })),
        ).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );
}
const start = (
  capture: FeaturePreviewImplementation["capture"] = () => Effect.succeed(captured),
  selectedScope = scope,
  click?: FeaturePreviewImplementation["click"],
) =>
  Effect.gen(function* () {
    const registry = yield* FeaturePreviews.FeaturePreviews;
    const activation = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(activation, Exit.void));
    yield* registry
      .register({
        pluginId: "fixture",
        releaseId: "v1",
        generation: "generation",
        isCurrent: () => true,
        implementation: {
          declaration: { localId: "screen", title: "Screen", version: "1" },
          capture,
          ...(click && { click }),
        },
      })
      .pipe(Scope.provide(activation));
    const bound = yield* registry.bind({
      pluginId: "fixture",
      generation: "generation",
      scope: selectedScope,
      operationId: "op",
    });
    const handle = yield* bound.open("screen", target);
    return {
      registry,
      bound,
      handle,
      input: {
        ...handle,
        environmentId: selectedScope.environmentId,
        threadId: selectedScope.threadId,
      },
      activation,
    };
  });
/** The Settings action, as the page of the plugin that declares native input sends it. */
const manageAccess = (
  input: NativeInputAccessAction,
  services: Parameters<typeof NativeInputAccess.manage>[1],
) => NativeInputAccess.manage({ ...input, pluginId: nativePluginId }, services);
const snapshot = (registry: FeaturePreviews.FeaturePreviews["Service"]) =>
  registry.watch(environmentId, reader).pipe(Stream.runHead, Effect.map(Option.getOrThrow));

// Each committed user message admits one native input request.
const nativeInputRequest = Effect.fn("test.nativeInputRequest")(function* (
  registry: FeaturePreviews.FeaturePreviews["Service"],
  ordinal: number,
  isCurrent = Effect.succeed(true),
  caller = { scope, sessionId: "agent" },
  pluginId: string = nativePluginId,
) {
  const { threadId } = caller.scope;
  const run = makeRun(threadId, RunId.make("run:" + ordinal), now, { status: "running" });
  const message = makeMessage(threadId, run.userMessageId, now, {
    role: "user",
    runId: run.id,
    createdBy: "user",
    creationSource: "web",
  });
  yield* registry.previewEvents(
    [
      { event: runEvent("create:" + ordinal, "run.created", run) },
      { event: messageUpdatedEvent("message:" + ordinal, message) },
    ] as never,
    "message.dispatch",
  );
  const admitted = registry.nativeInputRequests(threadId)?.get(run.id);
  if (!admitted) return yield* Effect.die("Expected an admitted native input request");
  return yield* registry.bind({
    nativeInput: { request: admitted, sessionId: caller.sessionId, isCurrent },
    pluginId,
    generation: "generation",
    scope: caller.scope,
    operationId: "op",
  });
});

// A message committed into a run that is already there, as a steer is. A person's by default.
const steer = (
  registry: FeaturePreviews.FeaturePreviews["Service"],
  runId: RunId,
  overrides: Partial<ReturnType<typeof makeMessage>> = {},
  // Null is a write that no command made.
  commandType: string | null = "message.dispatch",
) =>
  registry.previewEvents(
    [
      {
        event: messageUpdatedEvent(
          "steer",
          makeMessage(threadId, MessageId.make("message:steer"), now, {
            role: "user",
            runId,
            ...overrides,
          }),
        ),
      },
    ] as never,
    commandType ?? undefined,
  );
// Steers that no person wrote from web or mobile. The last is the server's restart notice.
const unaskedSteers: ReadonlyArray<Partial<ReturnType<typeof makeMessage>>> = [
  { createdBy: "agent", creationSource: "mcp" },
  { creationSource: "mcp" },
  { creationSource: "server" },
  { scheduledTaskId: ScheduledTaskId.make("task:nightly") },
  { senderThreadId: ThreadId.make("thread:other") },
  {
    createdBy: "agent",
    creationSource: "server",
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "T3 Code restarted and resumed this turn",
    },
  },
];

const previewTool = (isCurrent: () => boolean = () => true): FeatureToolBinding => ({
  pluginId: "fixture",
  releaseId: "v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  generation: "generation",
  scope: "thread",
  name: "fixture_preview",
  declaration: {
    localId: "preview",
    operationId: "preview",
    title: "Observe fixture",
    description: "Observe fixture",
    access: "read",
    resultMedia: "preview-observation",
  },
  version: "1",
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  isCurrent,
});
const previewOperation = defineFeatureOperation({
  localId: "preview",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ action: Schema.Literals(["observe", "wait", "reuse"]) }),
  output: PluginOperationJson,
  error: Schema.String,
});
const previewRelease: FeaturePluginRelease = {
  format: 29,
  pluginId: "fixture",
  releaseId: "v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: "19.2.4",
  artifacts: {
    node: {
      entry: "https://plugins.example.test/preview/node/mf-manifest.json",
      expose: "./feature",
    },
  },
  contributions: [],
  operations: [{ localId: "preview", version: "1", scope: "thread", access: "read" }],
};
const startPreviewTool = Effect.fn("test.startPreviewTool")(function* () {
  const nextPng = Uint8Array.from(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNwAAAAQgBBKTf07wAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  let captures = 0;
  const receipts: string[] = [];
  const f = yield* start(
    ({ purpose }) =>
      Effect.sync(() => {
        if (purpose === "viewer") return captured;
        const index = ++captures;
        return { ...captured, bytes: index === 1 ? png : nextPng, receipt: "receipt-" + index };
      }),
    scope,
    ({ receipt }) => Effect.sync(() => void receipts.push(receipt)),
  );
  const observed = yield* Deferred.make<{
    handle: typeof f.handle;
    observation: PluginPreviewObservation;
  }>();
  const returnObservation = yield* Deferred.make<void>();
  const operations = compileFeatureOperations(
    [
      implementFeatureOperation(previewOperation, ({ action }) =>
        Effect.gen(function* () {
          if (action === "reuse") return yield* Deferred.await(observed);
          const previews = yield* PublicFeaturePreviews;
          const { observation } = yield* previews
            .observe(f.handle)
            .pipe(Effect.mapError(({ code }) => code));
          const result = { handle: f.handle, observation };
          if (action === "wait") {
            yield* Deferred.succeed(observed, result);
            yield* Deferred.await(returnObservation);
          }
          return result;
        }),
      ),
    ],
    previewRelease,
  );
  const binding = previewTool();
  const dispatch = yield* makeFeatureDispatch(
    new Map([
      [
        binding.pluginId,
        {
          releaseId: binding.releaseId,
          generation: binding.generation,
          scope: f.activation,
          operations,
          queryWorker: undefined,
        },
      ],
    ]),
    () => false,
    [{ ...binding, input: previewOperation.input, output: previewOperation.output }],
    { previews: f.registry },
  );
  const invoke = (
    action: typeof previewOperation.input.Type.action,
    principal = { sessionId: "agent-a", ...reader },
  ) =>
    dispatch.invokeTool(
      {
        name: binding.name,
        environmentId,
        threadId,
        requestId: "shared-request-id",
        input: { action },
      },
      principal,
    );
  return { ...f, invoke, observed, returnObservation, nextPng, receipts };
});
const unusedDispatch = (tools: ReadonlyArray<FeatureToolBinding>): ToolDispatch => ({
  tools,
  invokeTool: ({ requestId }) =>
    Effect.fail(new PluginOperationError({ requestId, code: "unavailable", retryable: false })),
  invokeCommandTool: ({ requestId, commandId }) =>
    Effect.fail(
      new PluginCommandError({ requestId, commandId, code: "unavailable", retryable: false }),
    ),
});

describe("shared feature preview sessions", () => {
  it.effect("checks MCP native-input authority again before consuming an agent receipt", () => {
    let runtimeMode: "full-access" | "approval-required" = "full-access";
    let downgradeOnLookup = false;
    let bindingCurrent = true;
    return Effect.gen(function* () {
      let attempts = 0;
      const f = yield* start(undefined, scope, () =>
        Effect.sync(() => {
          attempts++;
        }),
      );
      const { observation } = yield* f.bound.observe(f.handle);
      const { toolkit, handlers, content } = FeatureToolkit.make(
        {
          ...unusedDispatch([previewTool(() => bindingCurrent)]),
          invokeTool: ({ requestId }) =>
            Effect.succeed({
              requestId,
              value: { handle: f.handle, observation },
              image: { bytes: png, mimeType: "image/png" as const },
            }),
        },
        undefined,
        f.registry,
      );
      const mcp = yield* Layer.build(
        McpHttpServer.toolkitRegistration(toolkit, handlers, { content }).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
            ...threads,
            getThreadShell: (id) => Effect.sync(() => liveThreadShell(id, { runtimeMode })),
          })),
          Layer.provide(makeMcpTestBaseLayer({ name: "feature-preview-tools" })),
        ),
      );
      const server = Context.get(mcp, McpServer.McpServer);
      const caller: McpInvocationContext.McpInvocationScope = {
        environmentId,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: "native-preview-test",
        thread: undefined,
        client: {
          sessionId: "native-preview-test",
          label: "Native preview",
          access: "full-access",
        },
      };
      const clientInfo = { name: "native-preview-test", version: "1" };
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo,
        initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
        getClient: Effect.die("Native preview test does not send client requests"),
      });
      const call = (invocation = caller) =>
        server
          .callTool({
            name: "t3_feature_preview_click",
            arguments: { ...f.handle, threadId, mediaId: observation.mediaId, x: 0, y: 0 },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const observed = yield* server
        .callTool({ name: "fixture_preview", arguments: { threadId, input: {} } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(observed.content).toContainEqual({
        type: "image",
        data: png,
        mimeType: "image/png",
      });
      for (const access of ["read-only", "approval-required", "auto"] as const) {
        expect((yield* call({ ...caller, client: { ...caller.client!, access } })).isError).toBe(
          true,
        );
      }
      expect((yield* call({ ...caller, capabilities: new Set() })).isError).toBe(true);
      expect((yield* call({ ...caller, runtimeModeCeiling: "auto" })).isError).toBe(true);
      expect(
        (yield* call({
          ...caller,
          client: {
            ...caller.client!,
            narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
          },
        })).isError,
      ).toBe(true);
      downgradeOnLookup = true;
      expect(
        (yield* call({
          ...caller,
          client: undefined,
          thread: {
            threadId,
            providerSessionId: "provider-session",
            providerInstanceId: thread.providerInstanceId,
          },
        })).isError,
      ).toBe(true);
      expect(runtimeMode).toBe("approval-required");
      expect(attempts).toBe(0);
      downgradeOnLookup = false;
      expect((yield* call()).isError).not.toBe(true);
      expect((yield* call()).isError).toBe(true);
      expect(attempts).toBe(1);
      bindingCurrent = false;
      expect(yield* call().pipe(Effect.flip)).toBeInstanceOf(McpSchema.InvalidParams);
    }).pipe(
      Effect.provide(
        layer((id) => {
          if (downgradeOnLookup) runtimeMode = "approval-required";
          return id === threadId ? thread : null;
        }),
      ),
      Effect.scoped,
    );
  });

  it.effect(
    "requires native input permission and consumes the exact agent frame before dispatch",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const authorized = { scopes: [AuthNativeInputScope] };
        const f = yield* start(undefined, scope, ({ receipt, x, y }) =>
          Effect.sync(() => {
            expect(receipt).toBe(captured.receipt);
            expect([x, y]).toEqual([0, 0]);
            attempts++;
          }),
        );
        const viewer = yield* f.registry.frame(f.input, reader);
        const click = (mediaId: string) => ({ ...f.input, mediaId, x: 0, y: 0 });
        expect(
          (yield* Effect.flip(f.registry.click(click(viewer.observation.mediaId), authorized)))
            .code,
        ).toBe("unavailable");
        const { observation } = yield* f.bound.observe(f.handle);
        const request = click(observation.mediaId);
        yield* TestClock.adjust(1_001);
        const refreshed = yield* f.registry.frame(f.input, reader);
        expect(refreshed.observation).toMatchObject({ purpose: "viewer" });
        expect(refreshed.observation.mediaId).not.toBe(observation.mediaId);
        expect(
          (yield* Effect.flip(f.registry.click(click(refreshed.observation.mediaId), authorized)))
            .code,
        ).toBe("unavailable");
        expect((yield* Effect.flip(f.registry.click(request, operator))).code).toBe("forbidden");
        yield* f.registry.click(request, authorized);
        expect((yield* Effect.flip(f.registry.click(request, authorized))).code).toBe(
          "unavailable",
        );
        expect(attempts).toBe(1);

        const expired = yield* f.bound.observe(f.handle);
        yield* TestClock.adjust(10_001);
        yield* f.registry.frame(f.input, reader);
        expect(
          yield* Effect.flip(f.registry.click(click(expired.observation.mediaId), authorized)),
        ).toMatchObject({ code: "unavailable", reason: "stale-observation" });
        expect(attempts).toBe(1);
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("distinguishes expiry during native preflight from an unverified dispatch", () =>
    Effect.gen(function* () {
      const principal = { scopes: [AuthNativeInputScope] };
      let attempts = 0;
      const f = yield* start(undefined, scope, ({ authorize }) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(2_000);
          yield* authorize;
          attempts++;
          return yield* new PluginPreviewError({
            code: "input-uncertain",
            reason: "input-dispatched-unverified",
          });
        }),
      );
      const observe = Effect.gen(function* () {
        const { observation } = yield* f.bound.observe(f.handle);
        return { ...f.input, mediaId: observation.mediaId, x: 0, y: 0 };
      });
      const expired = yield* observe;
      yield* TestClock.adjust(8_001);
      expect(yield* Effect.flip(f.registry.click(expired, principal))).toMatchObject({
        code: "unavailable",
        reason: "stale-observation",
      });
      expect(attempts).toBe(0);
      const fresh = yield* observe;
      expect(yield* Effect.flip(f.registry.click(fresh, principal))).toMatchObject({
        code: "input-uncertain",
        reason: "input-dispatched-unverified",
      });
      expect((yield* Effect.flip(f.registry.click(fresh, principal))).code).toBe("unavailable");
      expect(attempts).toBe(1);
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("returns uncertainty after Stop interrupts a dispatched click and fences replay", () =>
    Effect.gen(function* () {
      const dispatched = yield* Deferred.make<void>();
      let attempts = 0;
      const f = yield* start(undefined, scope, () =>
        Effect.gen(function* () {
          attempts++;
          yield* Deferred.succeed(dispatched, undefined);
          return yield* Effect.never;
        }),
      );
      const { observation } = yield* f.bound.observe(f.handle);
      const request = { ...f.input, mediaId: observation.mediaId, x: 0, y: 0 };
      const principal = { scopes: [AuthNativeInputScope] };
      const fiber = yield* f.registry.click(request, principal).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(dispatched);
      yield* f.registry.stopThread(threadId);
      expect((yield* Fiber.join(fiber)).code).toBe("input-uncertain");
      expect((yield* Effect.flip(f.registry.click(request, principal))).code).toBe("unavailable");
      expect(attempts).toBe(1);
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("mirrors only the native input agent frame while a single-use click is pending", () =>
    Effect.gen(function* () {
      const registry = yield* FeaturePreviews.FeaturePreviews;
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let captures = 0;
      yield* registry.register({
        pluginId: nativePluginId,
        nativeInputPreview: "window",
        releaseId: "v1",
        generation: "generation",
        isCurrent: () => true,
        implementation: {
          declaration: { localId: "window", title: "Mac Windows", version: "1" },
          capture: ({ authorize }) =>
            Effect.gen(function* () {
              yield* authorize;
              captures++;
              return {
                ...captured,
                geometry: { ...captured.geometry!, logicalSize: { width: 200, height: 100 } },
              };
            }),
          click: ({ authorize }) =>
            Effect.gen(function* () {
              yield* authorize;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(resume);
            }),
        },
      });
      const bound = yield* nativeInputRequest(registry, 1);
      const handle = yield* bound.open("window", target);
      const input = { ...handle, environmentId, threadId };
      expect((yield* Effect.flip(registry.frame(input, reader))).code).toBe("capture");
      const { observation } = yield* bound.observe(handle);
      yield* TestClock.adjust(2000);
      expect((yield* registry.frame(input, reader)).observation).toEqual(observation);
      const principal = { scopes: [AuthNativeInputScope], nativeInputSessionId: "agent" };
      const request = { ...input, mediaId: observation.mediaId, x: 50, y: 75 };
      const pending = yield* Effect.forkChild(registry.click(request, principal));
      yield* Deferred.await(entered);
      expect((yield* snapshot(registry)).sessions[0]?.agentView?.click).toEqual({
        x: 0.25,
        y: 0.75,
      });
      expect((yield* registry.frame(input, reader)).observation).toEqual(observation);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(pending);
      expect((yield* Effect.flip(registry.click(request, principal))).code).toBe("unavailable");
      expect(captures).toBe(1);
      yield* bound.observe(handle);
      expect((yield* snapshot(registry)).sessions[0]?.agentView?.click).toBeNull();
      yield* registry.stop(input, operator);
      expect((yield* Effect.flip(registry.frame(input, reader))).code).toBe("ended");
    }).pipe(
      Effect.provide(layer(undefined, undefined, undefined, NativeInputAccess.layerTest("full"))),
      Effect.scoped,
    ),
  );

  it.effect(
    "gates every plugin whose release declares native input, and no plugin that does not",
    () =>
      Effect.gen(function* () {
        const access = yield* NativeInputAccess.NativeInputAccess;
        const registry = yield* FeaturePreviews.FeaturePreviews;
        const ordinaryId = "example/ordinary";
        const declaring = [nativePluginId, secondNativePluginId];
        // One preview each, alike in everything but what the release declares.
        for (const pluginId of [...declaring, ordinaryId])
          yield* registry.register({
            pluginId,
            ...(pluginId !== ordinaryId && { nativeInputPreview: "window" }),
            releaseId: "v1",
            generation: "generation",
            isCurrent: () => true,
            implementation: {
              declaration: { localId: "window", title: "Mac Windows", version: "1" },
              capture: ({ authorize }) => authorize.pipe(Effect.as(captured)),
            },
          });
        const unasked = (pluginId: string) =>
          registry.bind({ pluginId, generation: "generation", scope, operationId: "op" });
        const viewed = (handle: { sessionId: string; incarnation: string }) =>
          registry.frame({ ...handle, environmentId, threadId }, reader);

        // Without the declaration a plugin opens its preview as any plugin does.
        const ordinary = yield* unasked(ordinaryId);
        const plain = yield* ordinary.open("window", target);
        yield* ordinary.observe(plain);

        const handles: Array<{ sessionId: string; incarnation: string }> = [];
        for (const [index, pluginId] of declaring.entries()) {
          // With it, a call that carries no request of the user opens nothing.
          const refused = yield* Effect.flip((yield* unasked(pluginId)).open("window", target));
          expect(refused.code).toBe("ended");
          const bound = yield* nativeInputRequest(
            registry,
            index + 1,
            undefined,
            undefined,
            pluginId,
          );
          const handle = yield* bound.open("window", target);
          yield* bound.observe(handle);
          yield* viewed(handle);
          handles.push(handle);
        }

        // The access is the Mac's: turning it off ends both plugins' sessions and no other.
        yield* access.revoke(registry.endNativeInput);
        for (const handle of handles)
          expect((yield* Effect.flip(viewed(handle))).code).toBe("ended");
        yield* viewed(plain);
        for (const pluginId of declaring)
          expect(
            yield* Effect.flip((yield* unasked(pluginId)).open("window", target)),
          ).toMatchObject({ code: "forbidden", reason: "access-off" });
        yield* (yield* unasked(ordinaryId)).open("window", target);
      }).pipe(
        Effect.provide(layer(undefined, undefined, undefined, NativeInputAccess.layerTest("full"))),
        Effect.scoped,
      ),
  );

  it.effect(
    "runs operations of a plugin that declares native input only for an admitted request and the Mac's access",
    () =>
      Effect.gen(function* () {
        const access = yield* NativeInputAccess.NativeInputAccess;
        const registry = yield* FeaturePreviews.FeaturePreviews;
        const activation = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(activation, Exit.void));
        yield* registry.register({
          pluginId: nativePluginId,
          nativeInputPreview: "window",
          releaseId: "v1",
          generation: "generation",
          isCurrent: () => true,
          implementation: {
            declaration: { localId: "window", title: "Mac Windows", version: "1" },
            capture: () => Effect.succeed(captured),
          },
        });
        const operation = (localId: string) =>
          defineFeatureOperation({
            localId,
            version: "1",
            scope: "thread",
            access: "read",
            input: Schema.Struct({}),
            output: Schema.String,
            error: Schema.String,
          });
        const operations = [operation("list"), operation("stop")];
        const ordinaryId = "example/ordinary";
        const declaring = [nativePluginId, secondNativePluginId];
        const plugins = [...declaring, ordinaryId];
        const dispatch = yield* makeFeatureDispatch(
          new Map(
            plugins.map((pluginId) => [
              pluginId,
              {
                releaseId: "v1",
                generation: "generation",
                scope: activation,
                operations: compileFeatureOperations(
                  operations.map((each) =>
                    implementFeatureOperation(each, () => Effect.succeed(each.localId)),
                  ),
                  {
                    ...previewRelease,
                    pluginId,
                    operations: operations.map(({ localId }) => ({
                      localId,
                      version: "1",
                      scope: "thread" as const,
                      access: "read" as const,
                    })),
                  },
                ),
                queryWorker: undefined,
                // The same operations everywhere. Only the declaration sets a plugin apart.
                ...(pluginId !== ordinaryId && {
                  nativeInput: { preview: "window", stop: "stop" },
                }),
              },
            ]),
          ),
          () => false,
          plugins.flatMap((pluginId) =>
            operations.map(({ localId, input, output }): FeatureToolBinding => ({
              ...previewTool(),
              pluginId,
              name: pluginId + ":" + localId,
              declaration: {
                localId,
                operationId: localId,
                title: localId,
                description: localId,
                access: "read",
              },
              input,
              output,
            })),
          ),
          { previews: registry },
        );
        const agent = { sessionId: "agent", ...reader };
        const run = (pluginId: string, localId: string, principal: FeaturePrincipal = agent) =>
          dispatch.invokeTool(
            {
              name: pluginId + ":" + localId,
              environmentId,
              threadId,
              requestId: "request",
              input: {},
            },
            principal,
          );
        const refused = (call: ReturnType<typeof run>) =>
          Effect.map(Effect.flip(call), ({ code }) => code);

        // A plugin that declares nothing runs as ever: no request, no access.
        yield* run(ordinaryId, "list");
        yield* run(ordinaryId, "stop");
        for (const pluginId of declaring) {
          expect(yield* refused(run(pluginId, "list"))).toBe("forbidden");
          expect(yield* refused(run(pluginId, "stop"))).toBe("forbidden");
        }

        yield* nativeInputRequest(registry, 1);
        const request = registry.nativeInputRequests(threadId)!.get(RunId.make("run:1"))!;
        const asked = {
          ...agent,
          nativeInput: { request, sessionId: agent.sessionId, isCurrent: Effect.succeed(true) },
        };
        for (const pluginId of declaring) {
          // The user asked, but access is off. Only the declared stop operation runs.
          expect(yield* refused(run(pluginId, "list", asked))).toBe("forbidden");
          yield* run(pluginId, "stop", asked);
        }
        yield* access.enable({ environmentId, id: "0".repeat(64) }, Effect.void);
        for (const pluginId of declaring) yield* run(pluginId, "list", asked);
        // The request belongs to one session of one thread.
        expect(yield* refused(run(nativePluginId, "list", { ...asked, sessionId: "other" }))).toBe(
          "forbidden",
        );
        yield* access.revoke(Effect.void);
        expect(yield* refused(run(secondNativePluginId, "list", asked))).toBe("forbidden");
        yield* run(ordinaryId, "list");
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect(
    "serves tools of a plugin that declares native input only to its thread's request, and names the plugin in refusals",
    () => {
      let runtimeMode: "full-access" | "approval-required" = "full-access";
      let activeRunId = RunId.make("run:earlier");
      return Effect.gen(function* () {
        const access = yield* NativeInputAccess.NativeInputAccess;
        const registry = yield* FeaturePreviews.FeaturePreviews;
        yield* registry.register({
          pluginId: nativePluginId,
          nativeInputPreview: "window",
          releaseId: "v1",
          generation: "generation",
          isCurrent: () => true,
          implementation: {
            declaration: { localId: "window", title: "Mac Windows", version: "1" },
            capture: () => Effect.succeed(captured),
          },
        });
        const tool = (
          name: string,
          pluginId: string,
          nativeInput?: FeatureToolBinding["nativeInput"],
        ): FeatureToolBinding => ({
          ...previewTool(),
          pluginId,
          name,
          declaration: {
            localId: name,
            operationId: name,
            title: name,
            description: name,
            access: "read",
          },
          ...(nativeInput && { nativeInput }),
        });
        // What compileFeatureTools derives from a release that declares native input.
        const declared = (stop: boolean, title = "Mac Windows") => ({ stop, title });
        const invoked: string[] = [];
        const { toolkit, handlers, content } = FeatureToolkit.make(
          {
            ...unusedDispatch([
              tool("first_list", nativePluginId, declared(false)),
              tool("first_stop", nativePluginId, declared(true)),
              tool("second_list", secondNativePluginId, declared(false, "Other Windows")),
              tool("ordinary_list", "example/ordinary"),
            ]),
            invokeTool: ({ name, requestId }) =>
              Effect.sync(() => {
                invoked.push(name);
                return { requestId, value: {} };
              }),
          },
          undefined,
          registry,
          access,
        );
        const mcp = yield* Layer.build(
          McpHttpServer.toolkitRegistration(toolkit, handlers, { content }).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(SecureRandom.layerWebCrypto),
            Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
              ...threads,
              getThreadShell: (id) =>
                Effect.sync(() => liveThreadShell(id, { runtimeMode, activeRunId })),
            })),
            Layer.provide(makeMcpTestBaseLayer({ name: "native-input-tools" })),
          ),
        );
        const server = Context.get(mcp, McpServer.McpServer);
        const session = (
          nativeInput?: "installed" | "unavailable",
        ): McpInvocationContext.McpInvocationScope => ({
          environmentId,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
          requestNamespace: "native-input-test",
          client: undefined,
          isSessionCurrent: Effect.succeed(true),
          thread: {
            threadId,
            providerSessionId: "provider-session",
            providerInstanceId: thread.providerInstanceId,
            ...(nativeInput && { nativeInput }),
            ...(nativeInput === "installed" && {
              nativeInputSessionActive: Effect.succeed(true),
            }),
          },
        });
        const clientInfo = { name: "native-input-test", version: "1" };
        const client = McpSchema.McpServerClient.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: {},
          clientInfo,
          initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
          getClient: Effect.die("This test does not send client requests"),
        });
        const call = (name: string, invocation = session("installed")) =>
          server
            .callTool({ name, arguments: { input: {} } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const said = (result: McpSchema.CallToolResult) =>
          result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

        // A plugin that declares nothing is served to every session, as before.
        for (const invocation of [session(), session("unavailable"), session("installed")])
          expect((yield* call("ordinary_list", invocation)).isError).toBeFalsy();
        // One that declares it is hidden unless this thread's session may use native input.
        for (const name of ["first_list", "first_stop", "second_list"]) {
          yield* Effect.flip(call(name, session()));
          yield* Effect.flip(call(name, session("unavailable")));
          const outside = { sessionId: "client", label: "Outside", access: "full-access" as const };
          yield* Effect.flip(call(name, { ...session("installed"), client: outside }));
        }

        // The running turn is not one the user started for this.
        const stale = yield* call("first_list");
        expect(stale.isError).toBe(true);
        expect(said(stale)).toContain("Mac Windows requires a new user turn");
        yield* nativeInputRequest(registry, 1);
        activeRunId = RunId.make("run:1");

        // The user asked, but access is off. The refusal names each plugin by its own title.
        const off = yield* call("first_list");
        expect(said(off)).toContain("Mac Windows access is off on this Mac");
        expect(said(off)).toContain("Settings > Plugins > Mac Windows");
        expect(said(yield* call("second_list"))).toContain("Settings > Plugins > Other Windows");
        expect(invoked).toEqual(["ordinary_list", "ordinary_list", "ordinary_list"]);
        // Stop needs no grant, so revoked access still has a way out.
        expect((yield* call("first_stop")).isError).toBeFalsy();

        yield* access.enable({ environmentId, id: "0".repeat(64) }, Effect.void);
        expect((yield* call("first_list")).isError).toBeFalsy();
        expect((yield* call("second_list")).isError).toBeFalsy();
        runtimeMode = "approval-required";
        expect(said(yield* call("second_list"))).toContain(
          "Other Windows requires full-access/default permission",
        );
        expect((yield* call("first_stop")).isError).toBeFalsy();
        expect((yield* call("ordinary_list", session())).isError).toBeFalsy();
        expect(invoked.slice(3)).toEqual([
          "first_stop",
          "first_list",
          "second_list",
          "first_stop",
          "ordinary_list",
        ]);
      }).pipe(Effect.provide(layer()), Effect.scoped);
    },
  );

  it.effect(
    "serves a person's steer only to a plugin whose release declares it, and gates every other plugin as before",
    () => {
      let runtimeMode: "full-access" | "approval-required" = "full-access";
      let activeRunId = RunId.make("run:resumed");
      return Effect.gen(function* () {
        const access = yield* NativeInputAccess.NativeInputAccess;
        const registry = yield* FeaturePreviews.FeaturePreviews;
        // Two releases alike in everything but the continuation that one of them declares.
        const steeringId = "example/steered-windows";
        const bindings = [
          nativeInputRelease,
          {
            ...nativeInputRelease,
            pluginId: steeringId,
            nativeInput: { ...nativeInputRelease.nativeInput, continues: ["steer"] },
          } as const,
        ].flatMap((release) =>
          compileFeatureTools(
            release,
            "generation",
            new Map(nativeInputOperations.map((operation) => [operation.localId, operation])),
            undefined,
            () => true,
          ),
        );
        const listOf = (pluginId: string) =>
          bindings.find(
            (binding) =>
              binding.pluginId === pluginId && binding.declaration.localId === "mac_apps",
          )!.name;
        const plain = listOf(nativePluginId);
        const steering = listOf(steeringId);
        for (const pluginId of [nativePluginId, steeringId])
          yield* registry.register({
            pluginId,
            nativeInputPreview: "window",
            releaseId: "v1",
            generation: "generation",
            isCurrent: () => true,
            implementation: {
              declaration: { localId: "window", title: "Mac Windows", version: "1" },
              capture: () => Effect.succeed(captured),
            },
          });
        const invoked: string[] = [];
        const { toolkit, handlers, content } = FeatureToolkit.make(
          {
            ...unusedDispatch(bindings),
            invokeTool: ({ name, requestId }) =>
              Effect.sync(() => {
                invoked.push(name);
                return { requestId, value: [] };
              }),
          },
          undefined,
          registry,
          access,
        );
        const mcp = yield* Layer.build(
          McpHttpServer.toolkitRegistration(toolkit, handlers, { content }).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(SecureRandom.layerWebCrypto),
            Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
              ...threads,
              getThreadShell: (id) =>
                Effect.sync(() => liveThreadShell(id, { runtimeMode, activeRunId })),
            })),
            Layer.provide(makeMcpTestBaseLayer({ name: "native-input-steers" })),
          ),
        );
        const server = Context.get(mcp, McpServer.McpServer);
        const session: McpInvocationContext.McpInvocationScope = {
          environmentId,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
          requestNamespace: "native-input-steers",
          client: undefined,
          isSessionCurrent: Effect.succeed(true),
          thread: {
            threadId,
            providerSessionId: "provider-session",
            providerInstanceId: thread.providerInstanceId,
            nativeInput: "installed",
            nativeInputSessionActive: Effect.succeed(true),
          },
        };
        const clientInfo = { name: "native-input-steers", version: "1" };
        const client = McpSchema.McpServerClient.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: {},
          clientInfo,
          initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
          getClient: Effect.die("This test does not send client requests"),
        });
        const call = (name: string, invocation = session) =>
          server
            .callTool({ name, arguments: { input: {} } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const refusal = Effect.fn("test.refusal")(function* (name: string) {
          const result = yield* call(name);
          expect(result.isError).toBe(true);
          return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
        });
        const serves = Effect.fn("test.serves")(function* (name: string) {
          expect((yield* call(name)).isError).toBeFalsy();
        });
        // What main tells every plugin, and what a plugin that declares steers is told instead.
        const strict =
          "Mac Windows requires a new user turn. Ask the user to wait for the current run to finish, then send a new message from web or mobile in this thread. Steering or restarting the current run cannot restore access.";
        const steerable = "Mac Windows needs a message from the user in the current run";
        const closed = Effect.gen(function* () {
          expect(yield* refusal(plain)).toContain(strict);
          const told = yield* refusal(steering);
          expect(told).toContain(steerable);
          expect(told).toContain("They can send it while this run is working");
          expect(told).not.toContain("cannot restore access");
        });
        const openToSteeringOnly = Effect.gen(function* () {
          yield* serves(steering);
          expect(yield* refusal(plain)).toContain(strict);
        });
        const request = () => registry.nativeInputRequests(threadId)?.get(activeRunId);

        // The server's restart notice started this run, and nobody has written into it.
        const run = makeRun(threadId, activeRunId, now, { status: "running" });
        yield* registry.previewEvents(
          [
            { event: runEvent("create:resumed", "run.created", run) },
            {
              event: messageUpdatedEvent(
                "message:resumed",
                makeMessage(threadId, run.userMessageId, now, {
                  role: "user",
                  runId: run.id,
                  ...unaskedSteers.at(-1),
                }),
              ),
            },
          ] as never,
          "message.dispatch",
        );
        yield* closed;
        // No steer but a person's own send opens it, for either plugin.
        for (const other of unaskedSteers) yield* steer(registry, activeRunId, other);
        yield* steer(registry, activeRunId, {}, "queued-run.edit");
        yield* steer(registry, activeRunId, {}, null);
        yield* closed;

        // A person writes into the run. Only the plugin that declares steers is served.
        yield* steer(registry, activeRunId, { creationSource: "mobile" });
        yield* openToSteeringOnly;
        const opened = request()!;
        expect(opened.continues).toBe("steer");
        // A later steer joins the request, so its sessions and window choices stay.
        yield* steer(registry, activeRunId);
        expect(request()).toBe(opened);

        // Stop ends it. No agent reopens it, and the person's next message opens a new one.
        const bound = yield* registry.bind({
          nativeInput: {
            request: opened,
            sessionId: "provider-session",
            isCurrent: Effect.succeed(true),
          },
          pluginId: steeringId,
          generation: "generation",
          scope,
          operationId: "op",
        });
        const handle = yield* bound.open("window", target);
        yield* bound.observe(handle);
        yield* registry.stop({ ...handle, environmentId, threadId }, operator);
        yield* closed;
        for (const other of unaskedSteers) yield* steer(registry, activeRunId, other);
        yield* closed;
        yield* steer(registry, activeRunId);
        yield* openToSteeringOnly;
        expect(request()?.selectionScope).not.toBe(opened.selectionScope);
        yield* Effect.flip(bound.observe(handle));
        expect(
          (yield* Effect.flip(registry.frame({ ...handle, environmentId, threadId }, reader))).code,
        ).toBe("ended");

        // Any change of the Mac's access ends it too, as before. Turning access up is one.
        yield* access.setLevel({ action: "set-level", level: "observe" }, registry.endNativeInput);
        yield* closed;
        yield* steer(registry, activeRunId);
        yield* openToSteeringOnly;
        yield* access.setLevel(
          {
            action: "set-level",
            level: "full",
            environmentId,
            executionHost: "0".repeat(64),
            grantId: access.current()!.id,
          },
          registry.endNativeInput,
        );
        yield* closed;
        yield* steer(registry, activeRunId);
        yield* openToSteeringOnly;

        // The other limits hold for a steered request as for any.
        runtimeMode = "approval-required";
        expect(yield* refusal(steering)).toContain("requires full-access/default permission");
        runtimeMode = "full-access";
        const outside = { sessionId: "client", label: "Outside", access: "full-access" as const };
        yield* Effect.flip(call(steering, { ...session, client: outside }));
        yield* access.revoke(registry.endNativeInput);
        yield* steer(registry, activeRunId);
        expect(yield* refusal(steering)).toContain("Mac Windows access is off on this Mac");
        yield* access.enable({ environmentId, id: "0".repeat(64) }, registry.endNativeInput);
        yield* closed;

        // The message that starts a run serves every plugin, and a steer into it changes nothing.
        yield* nativeInputRequest(registry, 1);
        activeRunId = RunId.make("run:1");
        const started = request()!;
        expect(started.continues).toBeUndefined();
        yield* serves(plain);
        yield* serves(steering);
        yield* steer(registry, activeRunId);
        expect(request()).toBe(started);
        // After a Stop there, the person's steer serves the declaring plugin alone.
        yield* registry.endNativeInput;
        yield* closed;
        yield* steer(registry, activeRunId);
        yield* openToSteeringOnly;
        expect(invoked.filter((name) => name === plain)).toHaveLength(1);
      }).pipe(
        Effect.provide(layer(undefined, undefined, undefined, NativeInputAccess.layerTest("full"))),
        Effect.scoped,
      );
    },
  );

  it.effect(
    "carries a queued message's request to the run it is steered into, unless it was stopped first",
    () =>
      Effect.gen(function* () {
        const registry = yield* FeaturePreviews.FeaturePreviews;
        yield* registry.register({
          pluginId: nativePluginId,
          nativeInputPreview: "window",
          releaseId: "v1",
          generation: "generation",
          isCurrent: () => true,
          implementation: {
            declaration: { localId: "window", title: "Mac Windows", version: "1" },
            capture: () => Effect.succeed(captured),
          },
        });
        const running = RunId.make("run:running");
        const requests = () =>
          [...(registry.nativeInputRequests(threadId) ?? [])].map(
            ([runId, { continues }]) => [runId, continues ?? "start"] as const,
          );
        // The message waits in its own queued run, then joins the running one as that run is dropped.
        const queue = (ordinal: number, author: Partial<ReturnType<typeof makeMessage>> = {}) => {
          const run = makeRun(threadId, RunId.make("run:queued:" + ordinal), now, {
            status: "queued",
          });
          const message = makeMessage(threadId, run.userMessageId, now, {
            role: "user",
            runId: run.id,
            ...author,
          });
          return { run, message };
        };
        const send = ({ run, message }: ReturnType<typeof queue>) =>
          registry.previewEvents(
            [
              { event: runEvent("create:" + run.id, "run.created", run) },
              { event: messageUpdatedEvent("message:" + run.id, message) },
            ] as never,
            "message.dispatch",
          );
        const deliver = (
          { run, message }: ReturnType<typeof queue>,
          edited: Partial<ReturnType<typeof makeMessage>> = {},
        ) =>
          registry.previewEvents([
            {
              event: runEvent("cancel:" + run.id, "run.updated", {
                ...run,
                status: "cancelled",
                completedAt: now,
              }),
            },
            {
              event: messageUpdatedEvent("deliver:" + run.id, {
                ...message,
                ...edited,
                runId: running,
              }),
            },
          ] as never);

        // An agent's queued message opens nothing, where it waits or where it lands.
        const agents = queue(1, { createdBy: "agent", creationSource: "mcp" });
        yield* send(agents);
        yield* deliver(agents);
        expect(requests()).toEqual([]);

        // A Stop before delivery covers what the person wrote before it.
        const stopped = queue(2);
        yield* send(stopped);
        expect(requests()).toEqual([[stopped.run.id, "start"]]);
        yield* registry.endNativeInput;
        yield* deliver(stopped);
        expect(requests()).toEqual([]);

        // An agent that rewrote the text made the message its own.
        const rewritten = queue(3);
        yield* send(rewritten);
        yield* deliver(rewritten, { createdBy: "agent", creationSource: "mcp" });
        expect(requests()).toEqual([]);

        // What the person asked goes with their message, as a steer does.
        const asked = queue(4);
        yield* send(asked);
        yield* deliver(asked);
        expect(requests()).toEqual([[running, "steer"]]);
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("discards readiness when the preview is replaced during the read", () =>
    Effect.gen(function* () {
      const registry = yield* FeaturePreviews.FeaturePreviews;
      const activation = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(activation, Exit.void));
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const registration = {
        pluginId: nativePluginId,
        nativeInputPreview: "window",
        releaseId: "v1",
        generation: "generation",
        isCurrent: () => true,
        implementation: {
          declaration: { localId: "window", title: "Mac Windows", version: "1" },
          capture: () => Effect.succeed(captured),
          readiness: Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(resume);
            return [{ permission: "screen-recording", granted: true }] as const;
          }),
        },
      } as const;
      yield* registry.register(registration).pipe(Scope.provide(activation));
      const read = registry.readiness(nativePluginId);
      const pending = yield* read.pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      yield* Scope.close(activation, Exit.void);
      yield* registry.register(registration);
      yield* Deferred.succeed(resume, undefined);
      expect((yield* Fiber.join(pending)).code).toBe("unavailable");
      expect(yield* read).toEqual([{ permission: "screen-recording", granted: true }]);
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect(
    "checks the saved native input grant at open, capture and final input, and retires frames on any change",
    () =>
      Effect.gen(function* () {
        const access = yield* NativeInputAccess.NativeInputAccess;
        const registry = yield* FeaturePreviews.FeaturePreviews;
        let clicks = 0;
        let captures = 0;
        let callerLive = true;
        let during = Effect.void as Effect.Effect<void>;
        const activation = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(activation, Exit.void));
        yield* registry
          .register({
            pluginId: nativePluginId,
            nativeInputPreview: "window",
            releaseId: "v1",
            generation: "generation",
            isCurrent: () => true,
            implementation: {
              declaration: { localId: "window", title: "Mac Windows", version: "1" },
              capture: ({ authorize }) =>
                Effect.gen(function* () {
                  yield* during;
                  yield* authorize;
                  captures++;
                  return captured;
                }),
              click: ({ authorize }) =>
                Effect.gen(function* () {
                  yield* during;
                  yield* authorize;
                  clicks++;
                }),
              readiness: Effect.succeed([
                { permission: "screen-recording", granted: true },
                { permission: "accessibility", granted: false },
              ]),
            },
          })
          .pipe(Scope.provide(activation));
        let ordinal = 0;
        const observe = Effect.fn("test.nativeInputObserve")(function* () {
          const bound = yield* nativeInputRequest(
            registry,
            ++ordinal,
            Effect.sync(() => callerLive),
          );
          const handle = yield* bound.open("window", target);
          const { observation } = yield* bound.observe(handle);
          return { ...handle, environmentId, threadId, mediaId: observation.mediaId, x: 0, y: 0 };
        });
        const principal = { scopes: [AuthNativeInputScope], nativeInputSessionId: "agent" };
        const services = { access, previews: registry, installed: nativeInputInstallation };
        const enable = manageAccess(
          { action: "enable", environmentId, executionHost: "0".repeat(64) },
          services,
        );

        // Installing the companion grants nothing.
        expect(yield* Effect.flip(observe())).toMatchObject({
          code: "forbidden",
          reason: "access-off",
        });
        yield* enable;
        during = Effect.sync(() => {
          callerLive = false;
        });
        yield* Effect.flip(observe());
        expect(captures).toBe(0);
        callerLive = true;
        during = Effect.void;
        yield* registry.click(yield* observe(), principal);
        expect(clicks).toBe(1);

        // Observe only keeps capture and refuses input.
        const restricted = yield* manageAccess({ action: "set-level", level: "observe" }, services);
        expect(restricted).toMatchObject({
          access: { level: "observe" },
          os: { state: "missing", permissions: ["accessibility"] },
        });
        expect(yield* Effect.flip(registry.click(yield* observe(), principal))).toMatchObject({
          code: "forbidden",
          reason: "observe-only",
        });

        // Revocation between native preflight and dispatch stops the click.
        yield* manageAccess(
          {
            action: "set-level",
            level: "full",
            environmentId,
            executionHost: "0".repeat(64),
            grantId: restricted.access!.id,
          },
          services,
        );
        const pending = yield* observe();
        during = manageAccess({ action: "revoke" }, services).pipe(Effect.asVoid, Effect.orDie);
        yield* Effect.flip(registry.click(pending, principal));
        during = Effect.void;
        expect(clicks).toBe(1);
        expect((yield* Effect.flip(registry.frame(pending, reader))).code).toBe("ended");

        // Turning access back on never revives a frame from before the revocation.
        yield* enable;
        yield* Effect.flip(registry.click(pending, principal));
        yield* registry.click(yield* observe(), principal);
        expect(clicks).toBe(2);

        const outstanding = yield* observe();
        yield* NativeInputAccess.manageCompanions(
          { action: "disable", pluginId: nativePluginId },
          {
            ...services,
            installer: {
              ...noSavedSelection,
              overridden: false,
              manageCompanions: () =>
                Effect.succeed({
                  companions: [],
                  releases: [],
                  canRollback: true,
                  overridden: false,
                }),
            },
          },
        );
        expect(registry.nativeInputRequests(threadId)?.size ?? 0).toBe(0);
        expect((yield* Effect.flip(registry.frame(outstanding, reader))).code).toBe("ended");
        yield* Effect.flip(registry.click(outstanding, principal));
        expect(yield* Effect.flip(observe())).toMatchObject({ reason: "access-off" });
        expect(clicks).toBe(2);
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect.each([
    { action: "revoke", blocked: "marker" },
    { action: "disable", blocked: "marker" },
    { action: "rollback", blocked: "marker" },
    { action: "revoke", blocked: "raise" },
    { action: "disable", blocked: "installer" },
  ] as const)(
    "retires native frames and capture during preflight while I/O is blocked (%j)",
    ({ action, blocked }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const saving = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const stall = Deferred.succeed(saving, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
        );
        let raising = false;
        const access = yield* boot(baseDir, { environmentId }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              raising ? stall.pipe(Effect.andThen(fs.rename(from, to))) : fs.rename(from, to),
            writeFileString: (path, text, options) =>
              blocked === "marker" && path.endsWith("native-input-access.json.pending")
                ? stall.pipe(Effect.andThen(fs.writeFileString(path, text, options)))
                : fs.writeFileString(path, text, options),
          }),
        );
        const context = yield* Layer.build(
          layer(
            undefined,
            environmentId,
            undefined,
            Layer.succeed(NativeInputAccess.NativeInputAccess, access),
          ),
        );
        const registry = Context.get(context, FeaturePreviews.FeaturePreviews);
        const services = { access, previews: registry, installed: nativeInputInstallation };
        const host = (yield* access.executionHost)!;
        yield* manageAccess({ action: "enable", environmentId, executionHost: host.id }, services);
        if (blocked === "raise") {
          yield* manageAccess({ action: "set-level", level: "observe" }, services);
        }
        const entered = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let captures = 0;
        yield* registry.register({
          pluginId: nativePluginId,
          nativeInputPreview: "window",
          releaseId: "v1",
          generation: "generation",
          isCurrent: () => true,
          implementation: {
            declaration: { localId: "window", title: "Mac Windows", version: "1" },
            capture: ({ authorize }) =>
              Effect.gen(function* () {
                if (captures > 0) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(resume);
                }
                yield* authorize;
                captures++;
                return captured;
              }),
          },
        });
        const bound = yield* nativeInputRequest(registry, 1);
        const handle = yield* bound.open("window", target);
        const { observation } = yield* bound.observe(handle);
        const request = registry.nativeInputRequests(threadId)!.get(RunId.make("run:1"))!;
        const pending = yield* Effect.forkChild(Effect.result(bound.observe(handle)));
        yield* Deferred.await(entered);
        raising = blocked === "raise";
        const raise = raising
          ? yield* Effect.forkChild(
              Effect.result(
                manageAccess(
                  {
                    action: "set-level",
                    level: "full",
                    environmentId,
                    executionHost: host.id,
                    grantId: access.current()!.id,
                  },
                  services,
                ),
              ),
            )
          : undefined;
        if (raise) yield* Deferred.await(saving);
        const change =
          action === "revoke"
            ? manageAccess({ action }, services).pipe(Effect.asVoid)
            : NativeInputAccess.manageCompanions(
                action === "disable" ? { action, pluginId: nativePluginId } : { action },
                {
                  ...services,
                  installer: {
                    ...noSavedSelection,
                    overridden: false,
                    // This selection drops the plugin, so the installer revokes before it saves.
                    manageCompanions: (_input, revoke = Effect.void) =>
                      (blocked === "installer" ? stall : revoke).pipe(
                        Effect.as({
                          companions: [],
                          releases: [],
                          canRollback: true,
                          overridden: false,
                        }),
                      ),
                  },
                },
              ).pipe(Effect.asVoid);
        const changing = yield* Effect.forkChild(change, { startImmediately: true });
        yield* Effect.gen(function* () {
          yield* Deferred.await(saving);
          expect(access.current()).toBeUndefined();
          yield* Deferred.succeed(resume, undefined);
          expect((yield* Fiber.join(pending))._tag).toBe("Failure");
          expect(captures).toBe(1);
          expect(yield* Deferred.isDone(request.cancelled)).toBe(true);
          expect(registry.nativeInputRequests(threadId)).toBeUndefined();
          expect((yield* snapshot(registry)).sessions[0]).toMatchObject({
            status: "ended",
            observation: null,
          });
          const frame = { ...handle, environmentId, threadId, mediaId: observation.mediaId };
          expect((yield* Effect.flip(registry.frame(frame, reader))).code).toBe("ended");
          const denied = yield* Effect.flip(
            registry.click(
              { ...frame, x: 0, y: 0 },
              {
                scopes: [AuthNativeInputScope],
                nativeInputSessionId: "agent",
              },
            ),
          );
          expect(denied).toMatchObject({ code: "forbidden", reason: "access-off" });
        }).pipe(Effect.ensuring(Deferred.succeed(finish, undefined)));
        if (raise) expect((yield* Fiber.join(raise))._tag).toBe("Failure");
        yield* Fiber.join(changing);
        expect((yield* boot(baseDir, { environmentId })).current()).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "restores one environment's grant for every session after restart and revokes them together",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const local = {
          environmentId,
          baseDir: yield* fs.realPath(yield* fs.makeTempDirectoryScoped()),
        };
        const other = {
          environmentId: EnvironmentId.make("environment:other"),
          baseDir: yield* fs.realPath(yield* fs.makeTempDirectoryScoped()),
        };
        // Each start reads only what the previous one saved.
        const startHost = Effect.fn("test.startNativeInputHost")(function* (
          selected: typeof local,
        ) {
          const access = yield* boot(selected.baseDir, { environmentId: selected.environmentId });
          const context = yield* Layer.build(
            layer(
              (id) => ({ ...thread, id }),
              selected.environmentId,
              undefined,
              Layer.succeed(NativeInputAccess.NativeInputAccess, access),
            ),
          );
          const registry = Context.get(context, FeaturePreviews.FeaturePreviews);
          let clicks = 0;
          yield* registry.register({
            pluginId: nativePluginId,
            nativeInputPreview: "window",
            releaseId: "v1",
            generation: "generation",
            isCurrent: () => true,
            implementation: {
              declaration: { localId: "window", title: "Mac Windows", version: "1" },
              capture: ({ authorize }) => authorize.pipe(Effect.as(captured)),
              click: ({ authorize }) =>
                authorize.pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      clicks++;
                    }),
                  ),
                ),
            },
          });
          let ordinal = 0;
          const observe = Effect.fn("test.observeAs")(function* (name: string) {
            const callerScope = {
              ...scope,
              environmentId: selected.environmentId,
              threadId: ThreadId.make("thread:" + name),
            };
            const bound = yield* nativeInputRequest(registry, ++ordinal, undefined, {
              scope: callerScope,
              sessionId: name,
            });
            const handle = yield* bound.open("window", target);
            const { observation } = yield* bound.observe(handle);
            return {
              ...handle,
              environmentId: callerScope.environmentId,
              threadId: callerScope.threadId,
              mediaId: observation.mediaId,
              x: 0,
              y: 0,
            };
          });
          return {
            registry,
            host: (yield* access.executionHost)!,
            services: { access, previews: registry, installed: nativeInputInstallation },
            observe,
            clicks: () => clicks,
          };
        });
        const agent = (name: string) => ({
          scopes: [AuthNativeInputScope],
          nativeInputSessionId: name,
        });
        const accessOff = { code: "forbidden", reason: "access-off" };

        yield* Effect.gen(function* () {
          const first = yield* startHost(local);
          const second = yield* startHost(other);
          const enable = {
            action: "enable",
            environmentId,
            executionHost: first.host.id,
          } as const;
          yield* manageAccess(enable, first.services);
          yield* first.registry.click(yield* first.observe("one"), agent("one"));

          // The same Mac and user confer nothing on another environment.
          expect(yield* Effect.flip(second.observe("one"))).toMatchObject(accessOff);
          yield* Effect.flip(manageAccess(enable, second.services));
          expect(yield* Effect.flip(second.observe("one"))).toMatchObject(accessOff);
          yield* manageAccess(
            { ...enable, environmentId: other.environmentId, executionHost: second.host.id },
            second.services,
          );
        }).pipe(Effect.scoped);

        yield* Effect.gen(function* () {
          const restarted = yield* startHost(local);
          const names = ["one", "two"];
          for (const name of names)
            yield* restarted.registry.click(yield* restarted.observe(name), agent(name));
          expect(restarted.clicks()).toBe(2);

          const frames = yield* Effect.forEach(names, (name) => restarted.observe(name));
          // Sharing the grant does not share a session's frame.
          expect(
            yield* Effect.flip(restarted.registry.click(frames[0]!, agent("two"))),
          ).toMatchObject({ code: "forbidden" });
          yield* manageAccess({ action: "revoke" }, restarted.services);
          for (const [index, name] of names.entries()) {
            const frame = frames[index]!;
            expect(yield* Effect.flip(restarted.registry.frame(frame, reader))).toMatchObject({
              code: "ended",
            });
            expect(yield* Effect.flip(restarted.registry.click(frame, agent(name)))).toMatchObject(
              accessOff,
            );
          }
          expect(restarted.clicks()).toBe(2);
        }).pipe(Effect.scoped);

        yield* Effect.gen(function* () {
          const revoked = yield* startHost(local);
          for (const name of ["one", "two"])
            expect(yield* Effect.flip(revoked.observe(name))).toMatchObject(accessOff);
          const unaffected = yield* startHost(other);
          yield* unaffected.registry.click(yield* unaffected.observe("one"), agent("one"));
          expect(unaffected.clicks()).toBe(1);
        }).pipe(Effect.scoped);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("requires a fresh agent frame after the preview host restarts", () =>
    Effect.gen(function* () {
      const stale = yield* Effect.gen(function* () {
        const f = yield* start();
        const { observation } = yield* f.bound.observe(f.handle);
        return { ...f.input, mediaId: observation.mediaId, x: 0, y: 0 };
      }).pipe(Effect.provide(layer()), Effect.scoped);
      yield* Effect.gen(function* () {
        let attempts = 0;
        const f = yield* start(undefined, scope, () =>
          Effect.sync(() => {
            attempts++;
          }),
        );
        const principal = { scopes: [AuthNativeInputScope] };
        expect((yield* Effect.flip(f.registry.click(stale, principal))).code).toBe("invalid-scope");
        const { observation } = yield* f.bound.observe(f.handle);
        yield* f.registry.click(
          { ...f.input, mediaId: observation.mediaId, x: 0, y: 0 },
          principal,
        );
        expect(attempts).toBe(1);
      }).pipe(Effect.provide(layer()), Effect.scoped);
    }),
  );

  it.effect(
    "uses the agent capture for viewers while keeping opaque receipts and bytes out of metadata",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const adapterBytes = Buffer.from(png);
        const adapterGeometry = {
          ...captured.geometry!,
          origin: { ...captured.geometry!.origin },
          logicalSize: { ...captured.geometry!.logicalSize },
        };
        const f = yield* start(() =>
          Effect.sync(() => {
            calls++;
            return { ...captured, bytes: adapterBytes, geometry: adapterGeometry };
          }),
        );
        const observation = yield* f.bound.observe(f.handle);
        const frame = yield* f.registry.frame(f.input, reader);
        const state = yield* snapshot(f.registry);
        expect(calls).toBe(1);
        expect(frame.observation).toEqual(observation.observation);
        expect(observation.image.receipt).toBe(captured.receipt);
        expect(observation.image.geometry).toEqual(captured.geometry);
        expect(frame.bytes).toEqual(captured.bytes);
        observation.image.bytes[0] = 0;
        adapterBytes[0] = 0;
        adapterGeometry.origin.x = 999;
        expect(observation.image.geometry?.origin.x).toBe(-20);
        expect(frame.bytes[0]).toBe(137);
        expect(JSON.stringify(state)).not.toContain("receipt");
        expect(JSON.stringify(state)).not.toContain("bytes");
        expect(state.sessions[0]?.observation?.purpose).toBe("agent");
        expect(yield* f.bound.open("screen", target)).toEqual(f.handle);
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("enforces environment, thread, incarnation, generation and stop permission", () =>
    Effect.gen(function* () {
      const f = yield* start();
      for (const request of [
        { ...f.input, environmentId: EnvironmentId.make("other") },
        { ...f.input, threadId: ThreadId.make("other") },
        { ...f.input, incarnation: "stale" },
      ])
        expect((yield* Effect.flip(f.registry.frame(request, reader))).code).toBe("invalid-scope");
      expect((yield* Effect.flip(f.registry.frame(f.input, { scopes: [] }))).code).toBe(
        "forbidden",
      );
      expect((yield* Effect.flip(f.registry.stop(f.input, reader))).code).toBe("forbidden");
      const foreign = yield* f.registry.bind({
        pluginId: "fixture",
        generation: "stale",
        scope,
        operationId: "foreign",
      });
      expect((yield* Effect.flip(foreign.observe(f.handle))).code).toBe("invalid-scope");
      expect((yield* Effect.flip(foreign.open("screen", target))).code).toBe("unavailable");
      const siblingId = ThreadId.make("sibling");
      for (const owner of [
        { pluginId: "other" },
        { scope: { ...scope, threadId: siblingId } },
        { scope: { ...scope, projectId: ProjectId.make("other") } },
        { scope: { ...scope, environmentId: EnvironmentId.make("other") } },
      ]) {
        const other = yield* f.registry.bind({
          pluginId: "fixture",
          generation: "generation",
          scope,
          operationId: "other-owner",
          ...owner,
        });
        expect((yield* Effect.flip(other.observe(f.handle))).code).toBe("invalid-scope");
        expect((yield* Effect.flip(other.end(f.handle))).code).toBe("invalid-scope");
      }
      expect(
        (yield* Effect.flip(f.bound.observe({ ...f.handle, incarnation: "stale" }))).code,
      ).toBe("invalid-scope");
      const sibling = yield* f.registry.bind({
        pluginId: "fixture",
        generation: "generation",
        scope: { ...scope, threadId: siblingId },
        operationId: "sibling",
      });
      expect((yield* sibling.open("screen", target)).sessionId).not.toBe(f.handle.sessionId);
      const otherHost = yield* f.bound.open("screen", {
        ...target,
        executionHostId: "different-host",
      });
      const otherTarget = yield* f.bound.open("screen", {
        ...target,
        targetId: "different-target",
      });
      expect(new Set([f.handle.sessionId, otherHost.sessionId, otherTarget.sessionId]).size).toBe(
        3,
      );
      const reordered = yield* f.registry.bind({
        pluginId: "fixture",
        generation: "generation",
        scope: { threadId, projectId, environmentId },
        operationId: "reordered",
      });
      expect((yield* reordered.observe(f.handle)).observation.purpose).toBe("agent");
      yield* f.registry.stop(f.input, operator);
      expect((yield* Effect.flip(f.registry.frame(f.input, reader))).code).toBe("ended");
    }).pipe(Effect.provide(layer((id) => ({ ...thread, id }))), Effect.scoped),
  );

  it.effect("fences in-flight images and late opens after Stop, and permits a new invocation", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let finalized = false;
      const f = yield* start(() =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.void, () =>
            Effect.sync(() => {
              finalized = true;
            }),
          );
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return captured;
        }),
      );
      const pending = yield* Effect.forkChild(Effect.result(f.registry.frame(f.input, reader)));
      yield* Deferred.await(entered);
      yield* f.registry.stop(f.input, operator);
      expect(finalized).toBe(true);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(pending))._tag).toBe("Failure");
      expect((yield* snapshot(f.registry)).sessions[0]).toMatchObject({
        status: "ended",
        observation: null,
      });
      expect(
        yield* Effect.flip(f.bound.open("screen", { ...target, sourceSessionId: "late" })),
      ).toMatchObject({ code: "ended" });
      const next = yield* f.registry.bind({
        pluginId: "fixture",
        generation: "generation",
        scope,
        operationId: "next",
      });
      const reopened = yield* next.open("screen", target);
      expect(reopened.incarnation).not.toBe(f.handle.incarnation);
      expect(reopened.sessionId).not.toBe(f.handle.sessionId);
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("a disconnected viewer cannot cancel a capture still needed by an agent", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const completed: string[] = [];
      const f = yield* start(({ purpose }) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          completed.push(purpose);
          return captured;
        }),
      );
      const viewer = yield* Effect.forkChild(f.registry.frame(f.input, reader));
      yield* Deferred.await(entered);
      const agent = yield* Effect.forkChild(f.bound.observe(f.handle));
      yield* Fiber.interrupt(viewer);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(agent)).observation.purpose).toBe("agent");
      expect(completed).toEqual(["viewer", "agent"]);
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("revalidates project membership for media and metadata", () => {
    let currentThread: OrchestrationV2AppThread | null = thread;
    let readAvailable = true;
    return Effect.gen(function* () {
      const f = yield* start();
      yield* f.bound.observe(f.handle);
      readAvailable = false;
      expect((yield* Effect.flip(snapshot(f.registry))).code).toBe("internal");
      readAvailable = true;
      expect((yield* snapshot(f.registry)).sessions).toHaveLength(1);
      currentThread = { ...thread, projectId: ProjectId.make("moved") };
      expect((yield* Effect.flip(f.registry.frame(f.input, reader))).code).toBe("invalid-scope");
      expect((yield* snapshot(f.registry)).sessions).toEqual([]);
      currentThread = null;
      expect((yield* Effect.flip(f.bound.observe(f.handle))).code).toBe("invalid-scope");
    }).pipe(
      Effect.provide(
        layer(
          () => currentThread,
          undefined,
          () => readAvailable,
        ),
      ),
      Effect.scoped,
    );
  });

  it.effect("bounds a stalled adapter capture and allows a later retry", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      let stalled = true;
      const f = yield* start(() =>
        stalled
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed(captured),
      );
      const pending = yield* Effect.forkChild(Effect.flip(f.registry.frame(f.input, reader)));
      yield* Deferred.await(entered);
      yield* TestClock.adjust(10_000);
      expect((yield* Fiber.join(pending)).code).toBe("capture");
      stalled = false;
      expect((yield* f.registry.frame(f.input, reader)).bytes).toEqual(png);
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect(
    "rejects oversized, mislabeled and dimension-mismatched images without publishing them",
    () =>
      Effect.gen(function* () {
        let value = captured;
        const f = yield* start(() => Effect.succeed(value));
        for (const invalid of [
          { ...captured, bytes: new Uint8Array(PLUGIN_PREVIEW_MAX_FRAME_BYTES + 1) },
          { ...captured, bytes: new TextEncoder().encode("<svg></svg>") },
          { ...captured, width: 8192 },
        ]) {
          value = invalid;
          expect((yield* Effect.flip(f.bound.observe(f.handle))).code).toBe("capture");
          expect((yield* snapshot(f.registry)).sessions[0]?.observation).toBeNull();
        }
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );
  it.effect("at the session limit evicts ended sessions and never an active one", () =>
    Effect.gen(function* () {
      const f = yield* start();
      const ending = yield* f.bound.open("screen", { ...target, targetId: "ending" });
      for (let index = 2; index < 128; index++)
        yield* f.bound.open("screen", { ...target, targetId: `screen-${index}` });
      const extra = f.bound.open("screen", { ...target, targetId: "extra" });
      expect((yield* Effect.flip(extra)).code).toBe("limit");
      yield* f.bound.end(ending);
      yield* extra;
      expect((yield* f.bound.observe(f.handle)).observation.purpose).toBe("agent");
      expect((yield* Effect.flip(f.bound.observe(ending))).code).toBe("invalid-scope");
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );
  it.effect.each(["delivery close", "end", "stop"] as const)(
    "counts pending tool and viewer images until %s",
    (release) =>
      Effect.gen(function* () {
        const bytes = new Uint8Array(PLUGIN_PREVIEW_MAX_FRAME_BYTES);
        bytes.set(png);
        const f = yield* start(() => Effect.succeed({ ...captured, bytes }));
        const lifetime = yield* Scope.fork(yield* Effect.scope);
        const delivery = yield* f.registry.bindDelivery().pipe(Scope.provide(lifetime));
        const bound = yield* f.registry.bind({
          pluginId: "fixture",
          generation: "generation",
          scope,
          operationId: "budget",
          delivery,
        });
        for (let index = 0; index < 8; index++) {
          const handle =
            index === 0
              ? f.handle
              : yield* f.bound.open("screen", { ...target, targetId: `screen-${index}` });
          yield* bound.observe(handle);
          yield* bound.observe(handle);
          yield* TestClock.adjust(1_001);
          yield* f.registry.frame({ ...f.input, ...handle }, reader);
        }
        const next = yield* f.bound.open("screen", { ...target, targetId: "next" });
        expect((yield* Effect.flip(f.bound.observe(next))).code).toBe("limit");
        if (release === "delivery close") yield* Scope.close(lifetime, Exit.void);
        if (release === "end") yield* f.bound.end(f.handle);
        if (release === "stop") yield* f.registry.stopThread(threadId);
        const fresh = yield* f.registry.bind({
          pluginId: "fixture",
          generation: "generation",
          scope,
          operationId: "fresh",
        });
        const refill = (index: number) =>
          fresh
            .open("screen", { ...target, targetId: `refill-${index}` })
            .pipe(Effect.flatMap(fresh.observe));
        // Exactly the released buffers fit again, so a partly released capture fails.
        const released = { "delivery close": 8, end: 2, stop: 16 }[release];
        for (let index = 0; index < released; index++) yield* refill(index);
        expect((yield* Effect.flip(refill(released))).code).toBe("limit");
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect(
    "delivers overlapping observations to their own calls and accepts only the latest click",
    () =>
      Effect.gen(function* () {
        const f = yield* startPreviewTool();
        const other = { sessionId: "agent-b", ...reader };
        const click = (mediaId: string) =>
          f.registry.click({ ...f.input, mediaId, x: 0, y: 0 }, { scopes: [AuthNativeInputScope] });
        const first = yield* f.invoke("wait").pipe(Effect.forkChild);
        const initial = yield* Deferred.await(f.observed);
        const reuse = yield* Effect.result(f.invoke("reuse", other));
        yield* TestClock.adjust(1_001);
        expect((yield* f.registry.frame(f.input, reader)).observation.purpose).toBe("viewer");
        const second = yield* f.invoke("observe", other);
        expect(second.image?.bytes).toEqual(f.nextPng);
        const latest = (yield* snapshot(f.registry)).sessions[0]?.observation;
        expect(latest?.mediaId).not.toBe(initial.observation.mediaId);
        expect((yield* Effect.flip(click(initial.observation.mediaId))).code).toBe("unavailable");
        yield* click(latest!.mediaId);
        expect(f.receipts).toEqual(["receipt-2"]);

        yield* Deferred.succeed(f.returnObservation, undefined);
        const result = yield* Fiber.join(first);
        expect(result.value).toEqual(initial);
        expect(result.image).toEqual({
          bytes: png,
          mimeType: "image/png",
          geometry: captured.geometry,
        });
        expect(reuse).toMatchObject({ _tag: "Failure", failure: { code: "unavailable" } });
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect.each(["stop", "unload", "authorization", "click"] as const)(
    "revokes a pending tool image on %s",
    (revocation) =>
      Effect.gen(function* () {
        const f = yield* startPreviewTool();
        const principal = { sessionId: "agent-a", scopes: [...reader.scopes] };
        const pending = yield* f.invoke("wait", principal).pipe(Effect.flip, Effect.forkChild);
        const { observation } = yield* Deferred.await(f.observed);
        if (revocation === "stop") yield* f.registry.stopThread(threadId);
        if (revocation === "unload") yield* Scope.close(f.activation, Exit.void);
        if (revocation === "authorization") principal.scopes.length = 0;
        if (revocation === "click")
          yield* f.registry.click(
            { ...f.input, mediaId: observation.mediaId, x: 0, y: 0 },
            { scopes: [AuthNativeInputScope] },
          );
        yield* Deferred.succeed(f.returnObservation, undefined);
        expect((yield* Fiber.join(pending)).code).toBe("unavailable");
      }).pipe(Effect.provide(layer()), Effect.scoped),
  );
});
