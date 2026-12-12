#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { FeaturePreviews as PublicFeaturePreviews } from "@t3tools/plugin-api/feature-preview";
import { openPreview, previewRelease } from "@t3tools/plugin-thread-context/preview-metadata";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- The proof only calls tools registered by McpHttpServer.
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as SqlClient from "effect/sql/SqlClient";
import { acquirePreviewArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeaturePreviews from "../src/plugins/FeaturePreviews.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { checkPairedViewer } from "./paired-preview-proof.ts";

const environmentId = EnvironmentId.make("preview-proof-environment");
const projectId = ProjectId.make("preview-proof-project");
const threadId = ThreadId.make("preview-proof-thread");
const scope = { environmentId, projectId, threadId };
const principal = { sessionId: "preview-proof-principal", scopes: [AuthOrchestrationReadScope] };
const decodePreviewOutput = Schema.decodeUnknownEffect(openPreview.output);
const decodeOpenedPreview = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ value: openPreview.output })),
);
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
class PreviewProofError extends Schema.TaggedError<PreviewProofError>()("PreviewProofError", {
  stage: Schema.String,
  cause: Schema.Defect(),
}) {}
const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new PreviewProofError({ stage, cause }) });

const checkFeaturePreviewRuntime = Effect.gen(function* () {
  const [executable, pid, windowId, clickPoint] = yield* Config.all([
    Config.option(Config.String("T3_PEEKABOO_PROOF_EXECUTABLE")),
    Config.option(Config.String("T3_PEEKABOO_PROOF_PID")),
    Config.option(Config.String("T3_PEEKABOO_PROOF_WINDOW_ID")),
    Config.option(Config.String("T3_PEEKABOO_PROOF_CLICK_AT")),
  ]);
  let peekabooWindow: { executable: string; pid: string; windowId: string } | undefined;
  if (Option.isSome(executable) && Option.isSome(pid) && Option.isSome(windowId)) {
    peekabooWindow = { executable: executable.value, pid: pid.value, windowId: windowId.value };
  } else if (Option.isSome(executable) || Option.isSome(pid) || Option.isSome(windowId)) {
    return yield* new PreviewProofError({
      stage: "peekaboo-config",
      cause: "Set the executable, PID and window ID together.",
    });
  }
  const point = Option.isSome(clickPoint) ? clickPoint.value.split(",") : undefined;
  if (
    point &&
    (!peekabooWindow ||
      point.length !== 2 ||
      !point.every((v) => /^(0|[1-9][0-9]{0,3})$/.test(v) && Number(v) <= 8191))
  )
    return yield* new PreviewProofError({
      stage: "click-config",
      cause: "Set the exact test window and provide bounded window-local x,y coordinates.",
    });
  const artifact = yield* acquirePreviewArtifacts(0);
  const release = previewRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preview-proof-" });
  let remote: typeof import("@t3tools/plugin-thread-context/preview-server") | undefined;
  const stores = Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    FeatureStateStore.layer,
    DomainStore.layer,
    EffectOutbox.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))));
  const infrastructure = Layer.mergeAll(
    stores,
    EventSink.layerFromStoresWithDomains.pipe(Layer.provide(stores)),
    DomainRegistry.layer,
    TaskRegistry.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
  const previews = FeaturePreviews.layer.pipe(Layer.provideMerge(infrastructure));
  const runtime = FeatureRuntime.layerFromSelectionWithDomains(
    { format: 1, plugins: [{ enabled: true, release }] },
    async (selected) => {
      const loaded = await loadNodePluginArtifact(
        {
          pluginId: selected.pluginId,
          releaseId: selected.releaseId,
          artifact: selected.artifacts.node,
        },
        featureNodeShares,
      );
      remote = loaded as typeof import("@t3tools/plugin-thread-context/preview-server");
      if (peekabooWindow !== undefined) remote.configurePeekabooProof(peekabooWindow);
      return loaded;
    },
  ).pipe(Layer.provideMerge(previews));
  const commands = DomainCommit.layer.pipe(Layer.provideMerge(runtime));

  yield* Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make("preview-project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(now),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preview proof",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    });
    yield* threads.apply({
      id: EventId.make("preview-thread-created"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        id: threadId,
        projectId,
        title: "Preview proof",
        createdBy: "user",
        creationSource: "web",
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
      },
    });
    const features = yield* FeatureRuntime.FeatureRuntime;
    const registry = yield* FeaturePreviews.FeaturePreviews;
    const sql = yield* SqlClient.SqlClient;
    yield* assert("identity-and-activation", () => {
      NodeAssert.equal(features.catalog[0]?.available, true);
      NodeAssert.equal(remote?.runtimeIdentity.FeaturePreviews, PublicFeaturePreviews);
      NodeAssert.equal(remote?.runtimeIdentity.dateTimeNow, DateTime.now);
      NodeAssert.equal(remote?.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(features.tools.length, 1);
      NodeAssert.equal(features.tools[0]?.isCurrent(), true);
    });
    const mcp = yield* Layer.build(
      McpHttpServer.layerFeatureToolkit.pipe(
        McpHttpServer.withFeatureRuntime,
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => threads.getThreadShell(id).pipe(Effect.orDie),
          }),
        ),
      ),
    );
    const clientInfo = { name: "preview-proof", version: "1" };
    const server = Context.get(mcp, McpServer.McpServer);
    const call = (
      name: string,
      input: Record<string, Schema.Json>,
      access: "read-only" | "full-access" = "read-only",
    ) =>
      server.callTool({ name, arguments: input }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
          requestNamespace: "preview-proof",
          thread: undefined,
          client: { sessionId: principal.sessionId, label: "Preview proof", access },
        }),
        Effect.provideService(
          McpSchema.McpServerClient,
          McpSchema.McpServerClient.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: {},
            clientInfo,
            initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
            getClient: Effect.die("The preview proof does not send client requests."),
          }),
        ),
      );
    const result = yield* call(features.tools[0]!.name, {
      threadId,
      input: { sourceSessionId: "preview-proof-source" },
    });
    const [text, image] = result.content;
    if (text?.type !== "text" || image?.type !== "image") {
      return yield* new PreviewProofError({
        stage: "mcp-image",
        cause: { isError: result.isError, contentTypes: result.content.map((block) => block.type) },
      });
    }
    const { value: opened } = yield* decodeOpenedPreview(text.text);
    const input = { ...opened.handle, environmentId, threadId };
    const frame = yield* registry.frame(input, principal);
    const snapshot = Option.getOrThrow(
      yield* registry.watch(environmentId, principal).pipe(Stream.runHead),
    );
    const events = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_events`;
    yield* assert("same-image-and-metadata-boundary", () => {
      NodeAssert.deepStrictEqual(frame.observation, opened.observation);
      NodeAssert.equal(image.mimeType, frame.contentType);
      NodeAssert.deepStrictEqual(image.data, frame.bytes);
      NodeAssert.deepStrictEqual(JSON.parse(text.text).geometry, frame.image.geometry);
      NodeAssert.equal(text.text.includes("receipt"), false);
      NodeAssert.equal(frame.bytes[0], 137);
      if (peekabooWindow === undefined) {
        NodeAssert.equal(frame.observation.width, 640);
      } else {
        NodeAssert.equal(snapshot.sessions[0]?.target.targetId, peekabooWindow.windowId);
      }
      NodeAssert.equal(remote?.runtimeIdentity.captures(), 1);
      NodeAssert.deepStrictEqual(snapshot.sessions[0]?.scope, scope);
      NodeAssert.equal(
        snapshot.sessions[0]?.target.executionHostId,
        peekabooWindow === undefined ? "fixture-host" : "peekaboo-proof-host",
      );
      NodeAssert.equal(JSON.stringify(snapshot).includes("receipt"), false);
      NodeAssert.equal(JSON.stringify(snapshot).includes("bytes"), false);
      NodeAssert.equal(events[0]?.count, 0);
    });
    // Native execution needs an explicitly chosen point. The ordinary CI fixture has no OS action.
    const coords = point ?? (peekabooWindow === undefined ? ["0", "0"] : undefined);
    if (coords) {
      const request = {
        ...opened.handle,
        threadId,
        mediaId: opened.observation.mediaId,
        x: Number(coords[0]),
        y: Number(coords[1]),
      };
      const denied = yield* call("t3_feature_preview_click", request);
      const clicked = yield* call("t3_feature_preview_click", request, "full-access");
      const replay = yield* call("t3_feature_preview_click", request, "full-access");
      const after = yield* registry.frame(input, principal);
      yield* assert("one-click-and-reobservation", () => {
        NodeAssert.equal(denied.isError, true);
        NodeAssert.notEqual(clicked.isError, true);
        NodeAssert.equal(replay.isError, true);
        NodeAssert.match(JSON.stringify(replay.content), /unavailable/);
        NodeAssert.notEqual(after.observation.mediaId, opened.observation.mediaId);
        NodeAssert.equal(after.observation.purpose, "viewer");
        NodeAssert.equal(after.bytes[0], 137);
        NodeAssert.equal(remote?.runtimeIdentity.clicks(), 1);
      });
    }
    const wrongThread = yield* Effect.flip(
      registry.frame({ ...input, threadId: ThreadId.make("other-thread") }, principal),
    );
    const readOnlyStop = yield* Effect.flip(registry.stop(input, principal));
    yield* registry.stop(input, { scopes: [AuthOrchestrationReadScope, AuthPreviewOperateScope] });
    const ended = yield* Effect.flip(registry.frame(input, principal));
    yield* assert("scope-and-host-owned-stop", () => {
      NodeAssert.equal(wrongThread.code, "invalid-scope");
      NodeAssert.equal(readOnlyStop.code, "forbidden");
      NodeAssert.equal(ended.code, "ended");
      NodeAssert.equal(remote?.runtimeIdentity.captures(), coords ? 2 : 1);
    });
    if (peekabooWindow === undefined) {
      const paired = yield* features.invokeTool(
        {
          name: features.tools[0]!.name,
          environmentId,
          threadId,
          requestId: "open-paired-proof",
          input: { sourceSessionId: "paired-source" },
        },
        principal,
      );
      const { handle } = yield* decodePreviewOutput(paired.value);
      const selected = { ...handle, environmentId, threadId };
      const source = yield* registry.frame(selected, principal);
      yield* checkPairedViewer(selected, source.bytes, directory);
      yield* registry.stop(selected, { scopes: [AuthPreviewOperateScope] });
    }
  }).pipe(Effect.provide(commands), Effect.scoped);
  yield* Console.log(
    "Independent preview artifact: exact host bindings, checked agent tool, real SQLite scope, shared agent/viewer image, bounded private media, metadata-only subscription and journal, authorization and code-independent Stop passed.",
  );
});
const command = Command.make("check-feature-preview-runtime", {}, () => checkFeaturePreviewRuntime);
if (import.meta.main)
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto)),
    NodeRuntime.runMain,
  );
