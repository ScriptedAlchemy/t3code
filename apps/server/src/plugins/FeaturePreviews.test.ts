import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthNativeInputScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  EnvironmentId,
  PLUGIN_PREVIEW_MAX_FRAME_BYTES,
  PluginOperationError,
  PluginCommandError,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import type {
  FeaturePreviewCapture,
  FeaturePreviewImplementation,
} from "@t3tools/plugin-api/feature-preview";
import { FEATURE_PLUGIN_API_VERSION } from "@t3tools/plugin-api/feature-release";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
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
import {
  makeToolDispatch,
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
) {
  return FeaturePreviews.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SecureRandom.layerWebCrypto,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(selectedEnvironment),
        }),
        Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (real) => ({
            ...real,
            get: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          })),
        ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(SqlitePersistence.layerMemory)),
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

const previewTool = (isCurrent: () => boolean = () => true): FeatureToolBinding => ({
  pluginId: "fixture",
  releaseId: "v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  generation: "generation",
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
        const readAgentFrame = (mediaId: string) =>
          f.registry.agentFrame(
            {
              session: f.input,
              pluginId: "fixture",
              generation: "generation",
              requestId: "op",
              mediaId,
            },
            reader,
          );
        const delivered = yield* readAgentFrame(observation.mediaId);
        expect(delivered.observation).toEqual(observation);
        expect(delivered.bytes).toEqual(captured.bytes);
        expect(
          (yield* Effect.flip(f.registry.click(click(refreshed.observation.mediaId), authorized)))
            .code,
        ).toBe("unavailable");
        expect((yield* Effect.flip(f.registry.click(request, operator))).code).toBe("forbidden");
        yield* f.registry.click(request, authorized);
        expect((yield* Effect.flip(readAgentFrame(observation.mediaId))).code).toBe(
          "invalid-scope",
        );
        expect((yield* Effect.flip(f.registry.click(request, authorized))).code).toBe(
          "unavailable",
        );
        expect(attempts).toBe(1);

        const expired = yield* f.bound.observe(f.handle);
        yield* TestClock.adjust(10_001);
        yield* f.registry.frame(f.input, reader);
        expect(
          (yield* Effect.flip(f.registry.click(click(expired.observation.mediaId), authorized)))
            .code,
        ).toBe("unavailable");
        const replaced = yield* f.bound.observe(f.handle);
        const replacement = yield* f.bound.observe(f.handle);
        expect((yield* Effect.flip(readAgentFrame(replaced.observation.mediaId))).code).toBe(
          "invalid-scope",
        );
        expect(
          (yield* Effect.flip(f.registry.click(click(replaced.observation.mediaId), authorized)))
            .code,
        ).toBe("unavailable");
        yield* f.registry.click(click(replacement.observation.mediaId), authorized);
        expect(attempts).toBe(2);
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
    }).pipe(Effect.provide(layer()), Effect.scoped),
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
  it.effect("counts retained agent and viewer images against the shared media budget", () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array(PLUGIN_PREVIEW_MAX_FRAME_BYTES);
      bytes.set(png);
      const f = yield* start(() => Effect.succeed({ ...captured, bytes }));
      for (let index = 0; index < 8; index++) {
        const handle =
          index === 0
            ? f.handle
            : yield* f.bound.open("screen", { ...target, targetId: `screen-${index}` });
        yield* f.bound.observe(handle);
        yield* TestClock.adjust(1_001);
        yield* f.registry.frame({ ...f.input, ...handle }, reader);
      }
      const next = yield* f.bound.open("screen", { ...target, targetId: "next" });
      expect((yield* Effect.flip(f.bound.observe(next))).code).toBe("limit");
      yield* f.bound.end(f.handle);
      yield* f.bound.observe(next);
      yield* TestClock.adjust(1_001);
      yield* f.registry.frame({ ...f.input, ...next }, reader);
      const blocked = yield* f.bound.open("screen", { ...target, targetId: "blocked" });
      expect((yield* Effect.flip(f.bound.observe(blocked))).code).toBe("limit");
      yield* f.registry.stopThread(threadId);
      const fresh = yield* f.registry.bind({
        pluginId: "fixture",
        generation: "generation",
        scope,
        operationId: "fresh",
      });
      const reopened = yield* fresh.open("screen", target);
      expect((yield* fresh.observe(reopened)).observation.purpose).toBe("agent");
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("returns exactly the agent frame a preview tool observed", () =>
    Effect.gen(function* () {
      const f = yield* start();
      const projects = yield* ProjectStore.ProjectStoreV2;
      const threads = yield* ProjectionStore.ProjectionStoreV2;
      let forge = false;
      const dispatch = makeToolDispatch(
        [previewTool()],
        environmentId,
        projects,
        threads,
        (request) =>
          Effect.gen(function* () {
            const bound = yield* f.registry.bind({
              pluginId: request.pluginId,
              generation: request.generation,
              scope,
              operationId: request.requestId,
            });
            const { observation } = yield* bound.observe(f.handle);
            return {
              requestId: request.requestId,
              value: {
                handle: f.handle,
                observation: forge ? { ...observation, mediaId: "forged" } : observation,
              },
            };
          }).pipe(Effect.scoped, Effect.orDie),
        f.registry,
      );
      const call = {
        name: "fixture_preview",
        environmentId,
        threadId,
        requestId: "request",
        input: {},
      };
      const result = yield* dispatch.invokeTool(call, { sessionId: "agent", ...reader });
      expect(result.image).toMatchObject({ mimeType: "image/png", geometry: captured.geometry });
      expect(result.image?.bytes).toEqual(png);
      forge = true;
      expect(
        (yield* Effect.flip(dispatch.invokeTool(call, { sessionId: "agent", ...reader }))).code,
      ).toBe("unavailable");
      const withoutHost = makeToolDispatch([previewTool()], environmentId, projects, threads, () =>
        Effect.die("A preview tool needs a preview host"),
      );
      expect(
        (yield* Effect.flip(withoutHost.invokeTool(call, { sessionId: "agent", ...reader }))).code,
      ).toBe("unavailable");
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );
});
