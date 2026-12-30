import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import {
  AuthNativeInputScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import { PEEKABOO_PLUGIN_ID } from "./Peekaboo.ts";
import * as PeekabooAccess from "./PeekabooAccess.ts";
import { boot } from "./PeekabooAccess.testkit.ts";
import { compileFeatureOperations, makeFeatureDispatch } from "./FeatureRuntime.ts";
import type { FeatureToolBinding, ToolDispatch } from "./FeatureToolDispatch.ts";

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
  access = PeekabooAccess.layerTest(undefined),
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
const snapshot = (registry: FeaturePreviews.FeaturePreviews["Service"]) =>
  registry.watch(environmentId, reader).pipe(Stream.runHead, Effect.map(Option.getOrThrow));

// Each committed user message admits one Peekaboo request.
const peekabooRequest = Effect.fn("test.peekabooRequest")(function* (
  registry: FeaturePreviews.FeaturePreviews["Service"],
  ordinal: number,
  isCurrent = Effect.succeed(true),
  caller = { scope, sessionId: "agent" },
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
  const admitted = registry.peekabooRequests(threadId)?.get(run.id);
  if (!admitted) return yield* Effect.die("Expected an admitted Peekaboo request");
  return yield* registry.bind({
    peekaboo: { request: admitted, sessionId: caller.sessionId, isCurrent },
    pluginId: PEEKABOO_PLUGIN_ID,
    generation: "generation",
    scope: caller.scope,
    operationId: "op",
  });
});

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

  it.effect("mirrors only the Peekaboo agent frame while a single-use click is pending", () =>
    Effect.gen(function* () {
      const registry = yield* FeaturePreviews.FeaturePreviews;
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let captures = 0;
      yield* registry.register({
        pluginId: PEEKABOO_PLUGIN_ID,
        releaseId: "v1",
        generation: "generation",
        isCurrent: () => true,
        implementation: {
          declaration: { localId: "window", title: "Peekaboo", version: "1" },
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
      const bound = yield* peekabooRequest(registry, 1);
      const handle = yield* bound.open("window", target);
      const input = { ...handle, environmentId, threadId };
      expect((yield* Effect.flip(registry.frame(input, reader))).code).toBe("capture");
      const { observation } = yield* bound.observe(handle);
      yield* TestClock.adjust(2000);
      expect((yield* registry.frame(input, reader)).observation).toEqual(observation);
      const principal = { scopes: [AuthNativeInputScope], peekabooSessionId: "agent" };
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
      Effect.provide(layer(undefined, undefined, undefined, PeekabooAccess.layerTest("full"))),
      Effect.scoped,
    ),
  );

  it.effect("discards readiness when the preview is replaced during the read", () =>
    Effect.gen(function* () {
      const registry = yield* FeaturePreviews.FeaturePreviews;
      const activation = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(activation, Exit.void));
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const registration = {
        pluginId: PEEKABOO_PLUGIN_ID,
        releaseId: "v1",
        generation: "generation",
        isCurrent: () => true,
        implementation: {
          declaration: { localId: "window", title: "Peekaboo", version: "1" },
          capture: () => Effect.succeed(captured),
          readiness: Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(resume);
            return [{ permission: "screen-recording", granted: true }] as const;
          }),
        },
      } as const;
      yield* registry.register(registration).pipe(Scope.provide(activation));
      const read = registry.readiness(PEEKABOO_PLUGIN_ID);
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
    "checks the saved Peekaboo grant at open, capture and final input, and retires frames on any change",
    () =>
      Effect.gen(function* () {
        const access = yield* PeekabooAccess.PeekabooAccess;
        const registry = yield* FeaturePreviews.FeaturePreviews;
        let clicks = 0;
        let captures = 0;
        let callerLive = true;
        let during = Effect.void as Effect.Effect<void>;
        const activation = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(activation, Exit.void));
        yield* registry
          .register({
            pluginId: PEEKABOO_PLUGIN_ID,
            releaseId: "v1",
            generation: "generation",
            isCurrent: () => true,
            implementation: {
              declaration: { localId: "window", title: "Peekaboo", version: "1" },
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
        const observe = Effect.fn("test.peekabooObserve")(function* () {
          const bound = yield* peekabooRequest(
            registry,
            ++ordinal,
            Effect.sync(() => callerLive),
          );
          const handle = yield* bound.open("window", target);
          const { observation } = yield* bound.observe(handle);
          return { ...handle, environmentId, threadId, mediaId: observation.mediaId, x: 0, y: 0 };
        });
        const principal = { scopes: [AuthNativeInputScope], peekabooSessionId: "agent" };
        const services = { access, previews: registry, installed: undefined };
        const enable = PeekabooAccess.manage(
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
        const restricted = yield* PeekabooAccess.manage(
          { action: "set-level", level: "observe" },
          services,
        );
        expect(restricted).toMatchObject({
          access: { level: "observe" },
          os: { state: "missing", permissions: ["accessibility"] },
        });
        expect(yield* Effect.flip(registry.click(yield* observe(), principal))).toMatchObject({
          code: "forbidden",
          reason: "observe-only",
        });

        // Revocation between native preflight and dispatch stops the click.
        yield* PeekabooAccess.manage(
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
        during = PeekabooAccess.manage({ action: "revoke" }, services).pipe(
          Effect.asVoid,
          Effect.orDie,
        );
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
        yield* PeekabooAccess.manageCompanions(
          { action: "disable", pluginId: PEEKABOO_PLUGIN_ID },
          {
            ...services,
            installer: {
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
        expect(registry.peekabooRequests(threadId)?.size ?? 0).toBe(0);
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
              blocked === "marker" && path.endsWith("peekaboo-access.json.pending")
                ? stall.pipe(Effect.andThen(fs.writeFileString(path, text, options)))
                : fs.writeFileString(path, text, options),
          }),
        );
        const context = yield* Layer.build(
          layer(
            undefined,
            environmentId,
            undefined,
            Layer.succeed(PeekabooAccess.PeekabooAccess, access),
          ),
        );
        const registry = Context.get(context, FeaturePreviews.FeaturePreviews);
        const services = { access, previews: registry, installed: undefined };
        const host = (yield* access.executionHost)!;
        yield* PeekabooAccess.manage(
          { action: "enable", environmentId, executionHost: host.id },
          services,
        );
        if (blocked === "raise") {
          yield* PeekabooAccess.manage({ action: "set-level", level: "observe" }, services);
        }
        const entered = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let captures = 0;
        yield* registry.register({
          pluginId: PEEKABOO_PLUGIN_ID,
          releaseId: "v1",
          generation: "generation",
          isCurrent: () => true,
          implementation: {
            declaration: { localId: "window", title: "Peekaboo", version: "1" },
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
        const bound = yield* peekabooRequest(registry, 1);
        const handle = yield* bound.open("window", target);
        const { observation } = yield* bound.observe(handle);
        const request = registry.peekabooRequests(threadId)!.get(RunId.make("run:1"))!;
        const pending = yield* Effect.forkChild(Effect.result(bound.observe(handle)));
        yield* Deferred.await(entered);
        raising = blocked === "raise";
        const raise = raising
          ? yield* Effect.forkChild(
              Effect.result(
                PeekabooAccess.manage(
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
            ? PeekabooAccess.manage({ action }, services).pipe(Effect.asVoid)
            : PeekabooAccess.manageCompanions(
                action === "disable" ? { action, pluginId: PEEKABOO_PLUGIN_ID } : { action },
                {
                  ...services,
                  installer: {
                    overridden: false,
                    // This selection drops Peekaboo, so the installer revokes before it saves.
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
          expect(registry.peekabooRequests(threadId)).toBeUndefined();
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
                peekabooSessionId: "agent",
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
        const startHost = Effect.fn("test.startPeekabooHost")(function* (selected: typeof local) {
          const access = yield* boot(selected.baseDir, { environmentId: selected.environmentId });
          const context = yield* Layer.build(
            layer(
              (id) => ({ ...thread, id }),
              selected.environmentId,
              undefined,
              Layer.succeed(PeekabooAccess.PeekabooAccess, access),
            ),
          );
          const registry = Context.get(context, FeaturePreviews.FeaturePreviews);
          let clicks = 0;
          yield* registry.register({
            pluginId: PEEKABOO_PLUGIN_ID,
            releaseId: "v1",
            generation: "generation",
            isCurrent: () => true,
            implementation: {
              declaration: { localId: "window", title: "Peekaboo", version: "1" },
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
            const bound = yield* peekabooRequest(registry, ++ordinal, undefined, {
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
            services: { access, previews: registry, installed: undefined },
            observe,
            clicks: () => clicks,
          };
        });
        const agent = (name: string) => ({
          scopes: [AuthNativeInputScope],
          peekabooSessionId: name,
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
          yield* PeekabooAccess.manage(enable, first.services);
          yield* first.registry.click(yield* first.observe("one"), agent("one"));

          // The same Mac and user confer nothing on another environment.
          expect(yield* Effect.flip(second.observe("one"))).toMatchObject(accessOff);
          yield* Effect.flip(PeekabooAccess.manage(enable, second.services));
          expect(yield* Effect.flip(second.observe("one"))).toMatchObject(accessOff);
          yield* PeekabooAccess.manage(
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
          yield* PeekabooAccess.manage({ action: "revoke" }, restarted.services);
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
