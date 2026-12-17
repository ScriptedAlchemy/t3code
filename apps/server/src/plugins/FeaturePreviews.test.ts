import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthNativeInputScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  CommandId,
  EnvironmentId,
  PLUGIN_PREVIEW_MAX_FRAME_BYTES,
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
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as FeatureToolkit from "../mcp/toolkits/features/toolkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PolicyProviderFixture from "../../testkit/PolicyProviderFixture.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as FeaturePreviews from "./FeaturePreviews.ts";
import * as FeatureRuntime from "./FeatureRuntime.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";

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
    Layer.provide(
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
      const { toolkit, handlers, content } = FeatureToolkit.make([
        {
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
          isCurrent: () => bindingCurrent,
        },
      ]);
      const mcp = yield* Layer.build(
        McpHttpServer.toolkitRegistration(toolkit, handlers, { content }).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(FeaturePreviews.FeaturePreviews, f.registry),
              FeatureRuntime.layerEmpty,
              SecureRandom.layerWebCrypto,
            ),
          ),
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

  it.effect("revokes an escaped facade without revoking the next invocation", () =>
    Effect.gen(function* () {
      const f = yield* start();
      const binding = {
        pluginId: "fixture",
        generation: "generation",
        scope,
        operationId: "escaped",
      };
      const escaped = yield* Effect.scoped(f.registry.bind(binding));
      const current = yield* f.registry.bind({ ...binding, operationId: "current" });

      expect((yield* Effect.flip(escaped.open("screen", target))).code).toBe("ended");
      expect((yield* Effect.flip(escaped.observe(f.handle))).code).toBe("ended");
      expect((yield* Effect.flip(escaped.end(f.handle))).code).toBe("ended");
      expect(yield* current.open("screen", target)).toEqual(f.handle);
      expect(yield* current.observe(f.handle)).toMatchObject({
        image: { bytes: captured.bytes },
      });
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("holds cancellation state only while an invocation is bound", () =>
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
            capture: () => Effect.succeed(captured),
          },
        })
        .pipe(Scope.provide(activation));
      // A thread that never bound an invocation keeps no state, however often it is stopped.
      for (let i = 0; i < 3; i++) yield* registry.stopThread(threadId);
      expect(registry.boundThreadCount()).toBe(0);
      // A bound invocation holds one entry for its thread, and releases it when its scope closes.
      const escaped = yield* Effect.scoped(
        Effect.gen(function* () {
          const bound = yield* registry.bind({
            pluginId: "fixture",
            generation: "generation",
            scope,
            operationId: "bounded",
          });
          expect(registry.boundThreadCount()).toBe(1);
          yield* registry.stopThread(threadId);
          expect(registry.boundThreadCount()).toBe(1);
          // Stop after binding fences the invocation that was bound before it.
          expect((yield* Effect.flip(bound.open("screen", target))).code).toBe("ended");
          return bound;
        }),
      );
      expect(registry.boundThreadCount()).toBe(0);
      expect((yield* Effect.flip(escaped.open("screen", target))).code).toBe("ended");
      // A fresh invocation after the old one closed is admitted again.
      const fresh = yield* registry.bind({
        pluginId: "fixture",
        generation: "generation",
        scope,
        operationId: "fresh",
      });
      expect(yield* fresh.open("screen", target)).toMatchObject({
        incarnation: expect.any(String),
      });
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("thread Stop ends the preview while replay leaves a new preview active", () =>
    Effect.gen(function* () {
      const f = yield* start();
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("preview:create"),
        threadId,
        projectId,
        createdBy: "user",
        creationSource: "web",
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: null,
        worktreePath: null,
      });
      expect((yield* f.registry.frame(f.input, reader)).bytes).toEqual(png);
      const stop = {
        type: "thread.stop",
        commandId: CommandId.make("preview:stop"),
        threadId,
      } as const;
      yield* orchestrator.dispatch(stop);
      expect((yield* Effect.flip(f.registry.frame(f.input, reader))).code).toBe("ended");
      const newInvocation = yield* f.registry.bind({
        pluginId: "fixture",
        generation: "generation",
        scope,
        operationId: "after-stop",
      });
      const reopened = yield* newInvocation.open("screen", target);
      yield* orchestrator.dispatch(stop);
      const reopenedInput = { ...reopened, environmentId, threadId };
      expect((yield* f.registry.frame(reopenedInput, reader)).bytes).toEqual(png);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("preview:delete"),
        threadId,
      });
      expect((yield* snapshot(f.registry)).sessions).toEqual([]);
      expect((yield* Effect.flip(f.registry.frame(reopenedInput, reader))).code).toBe(
        "invalid-scope",
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "preview-thread-lifecycle" },
          PolicyProviderFixture.layerProvider(thread.modelSelection.instanceId),
          { runEffectWorker: false },
        ).pipe(Layer.provideMerge(layer())),
      ),
      Effect.scoped,
    ),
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

  it.effect(
    "isolates live sources with reused target IDs across two threads and two environments",
    () =>
      Effect.gen(function* () {
        const otherThreadId = ThreadId.make("thread:other");
        const otherEnvironment = EnvironmentId.make("environment:other");
        const firstContext = yield* Layer.build(
          layer((id) =>
            id === threadId
              ? thread
              : id === otherThreadId
                ? { ...thread, id: otherThreadId }
                : null,
          ),
        );
        const secondContext = yield* Layer.build(layer(undefined, otherEnvironment));
        const first = yield* start().pipe(Effect.provide(firstContext));
        const otherBound = yield* first.registry.bind({
          pluginId: "fixture",
          generation: "generation",
          scope: { ...scope, threadId: otherThreadId },
          operationId: "other-thread",
        });
        const otherHandle = yield* otherBound.open("screen", target);
        const second = yield* start(undefined, { ...scope, environmentId: otherEnvironment }).pipe(
          Effect.provide(secondContext),
        );
        expect((yield* Effect.flip(first.bound.observe(otherHandle))).code).toBe("invalid-scope");
        expect((yield* Effect.flip(second.registry.frame(first.input, reader))).code).toBe(
          "invalid-scope",
        );
        expect((yield* Effect.flip(first.registry.frame(second.input, reader))).code).toBe(
          "invalid-scope",
        );
        yield* first.registry.stopThread(threadId);
        expect((yield* Effect.flip(first.registry.frame(first.input, reader))).code).toBe("ended");
        expect((yield* otherBound.observe(otherHandle)).observation.purpose).toBe("agent");
        expect((yield* second.registry.frame(second.input, reader)).observation.purpose).toBe(
          "viewer",
        );
        expect(
          new Set([first.handle.sessionId, otherHandle.sessionId, second.handle.sessionId]).size,
        ).toBe(3);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "coalesces slow viewer captures and takes a fresh agent observation after a viewer",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const purposes: string[] = [];
        const f = yield* start(({ purpose }) =>
          Effect.gen(function* () {
            purposes.push(purpose);
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return captured;
          }),
        );
        const first = yield* Effect.forkChild(f.registry.frame(f.input, reader));
        yield* Deferred.await(entered);
        const second = yield* Effect.forkChild(f.registry.frame(f.input, reader));
        const agent = yield* Effect.forkChild(f.bound.observe(f.handle));
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(first)).observation.mediaId).toBe(
          (yield* Fiber.join(second)).observation.mediaId,
        );
        expect((yield* Fiber.join(agent)).observation.purpose).toBe("agent");
        expect(purposes).toEqual(["viewer", "agent"]);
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

  it.effect("thread Stop fences frames without waiting for a slow adapter finalizer", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const cleanupEntered = yield* Deferred.make<void>();
      const releaseCleanup = yield* Deferred.make<void>();
      const f = yield* start(() =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.void, () =>
            Deferred.succeed(cleanupEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCleanup)),
            ),
          );
          yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
      );
      const pending = yield* Effect.forkChild(Effect.result(f.registry.frame(f.input, reader)));
      yield* Deferred.await(entered);
      yield* f.registry.stopThread(threadId);
      expect((yield* snapshot(f.registry)).sessions[0]).toMatchObject({
        status: "ended",
        observation: null,
      });
      expect((yield* Effect.flip(f.registry.frame(f.input, reader))).code).toBe("ended");
      yield* Deferred.await(cleanupEntered);
      yield* Deferred.succeed(releaseCleanup, undefined);
      expect((yield* Fiber.join(pending))._tag).toBe("Failure");
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("plugin deactivation cancels a pending capture and runs its resource finalizer", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      let finalized = false;
      const f = yield* start(() =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.void, () =>
            Effect.sync(() => {
              finalized = true;
            }),
          );
          yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
      );
      const pending = yield* Effect.forkChild(Effect.result(f.registry.frame(f.input, reader)));
      yield* Deferred.await(entered);
      yield* Scope.close(f.activation, Exit.void);
      expect(finalized).toBe(true);
      expect((yield* Fiber.join(pending))._tag).toBe("Failure");
      expect((yield* snapshot(f.registry)).sessions[0]).toMatchObject({
        status: "unavailable",
        observation: null,
      });
      yield* f.registry.stop(f.input, operator);
      expect((yield* snapshot(f.registry)).sessions[0]?.status).toBe("ended");
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("bounds capture admission until stopped sessions finish their scoped cleanup", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const cleanupReleased = yield* Deferred.make<void>();
      let starts = 0;
      let stalled = true;
      const f = yield* start(() =>
        Effect.gen(function* () {
          if (!stalled) return captured;
          yield* Effect.addFinalizer(() => Deferred.await(cleanupReleased));
          if (++starts === 16) yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
      );
      const captures = [];
      for (let index = 0; index < 16; index++) {
        const handle =
          index === 0
            ? f.handle
            : yield* f.bound.open("screen", { ...target, targetId: `screen-${index}` });
        captures.push(
          yield* Effect.forkChild(
            Effect.flip(f.registry.frame({ ...handle, environmentId, threadId }, reader)),
          ),
        );
      }
      yield* Deferred.await(entered);
      yield* f.registry.stopThread(threadId, true);
      const next = yield* f.registry.bind({
        pluginId: "fixture",
        generation: "generation",
        scope,
        operationId: "after-stop",
      });
      const handle = yield* next.open("screen", target);
      expect((yield* Effect.flip(next.observe(handle))).code).toBe("limit");
      stalled = false;
      yield* Deferred.succeed(cleanupReleased, undefined);
      for (const capture of captures) expect((yield* Fiber.join(capture)).code).toBe("ended");
      expect((yield* next.observe(handle)).observation.sequence).toBe(1);
      expect(starts).toBe(16);
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect("a disconnected viewer cannot cancel a capture still needed by an agent", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const f = yield* start(() =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(captured),
        ),
      );
      const viewer = yield* Effect.forkChild(f.registry.frame(f.input, reader));
      yield* Deferred.await(entered);
      const agent = yield* Effect.forkChild(f.bound.observe(f.handle));
      yield* Fiber.interrupt(viewer);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(agent)).observation.purpose).toBe("agent");
    }).pipe(Effect.provide(layer()), Effect.scoped),
  );

  it.effect(
    "stops without plugin code, fences thread Stop and removes deleted-thread metadata",
    () =>
      Effect.gen(function* () {
        const f = yield* start();
        yield* f.bound.observe(f.handle);
        yield* Scope.close(f.activation, Exit.void);
        expect((yield* snapshot(f.registry)).sessions[0]).toMatchObject({
          status: "unavailable",
          observation: null,
        });
        yield* f.registry.stop(f.input, operator);
        expect((yield* snapshot(f.registry)).sessions[0]?.status).toBe("ended");
        yield* f.registry.stopThread(threadId);
        expect((yield* Effect.flip(f.bound.open("screen", target))).code).toBe("unavailable");
        yield* f.registry.stopThread(threadId, true);
        expect((yield* snapshot(f.registry)).sessions).toEqual([]);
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
});
