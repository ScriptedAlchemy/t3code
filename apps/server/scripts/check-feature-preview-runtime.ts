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
  PLUGIN_PREVIEW_MEDIA_PATH,
  PLUGIN_PREVIEW_OBSERVATION_HEADER,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { FeaturePreviews as PublicFeaturePreviews } from "@t3tools/plugin-api/feature-preview";
import { openPreview, previewRelease } from "@t3tools/plugin-thread-context/preview-metadata";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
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
import { acquirePreviewArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import { HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as FeaturePreviewHttp from "../src/plugins/FeaturePreviewHttp.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeaturePreviews from "../src/plugins/FeaturePreviews.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";

const environmentId = EnvironmentId.make("preview-proof-environment");
const projectId = ProjectId.make("preview-proof-project");
const threadId = ThreadId.make("preview-proof-thread");
const scope = { environmentId, projectId, threadId };
const principal = { sessionId: "preview-proof-principal", scopes: [AuthOrchestrationReadScope] };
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
  const artifact = yield* acquirePreviewArtifacts(0);
  const release = previewRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preview-proof-" });
  let remote:
    | typeof import("../../../examples/plugin-thread-context/src/previewServer.ts")
    | undefined;
  const database = SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"));
  const stores = Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    FeatureStateStore.layer,
    DomainStore.layer,
  ).pipe(Layer.provideMerge(database));
  const infrastructure = Layer.mergeAll(
    stores,
    DomainRegistry.layer,
    TaskRegistry.layer,
    SecureRandom.layerWebCrypto,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const previews = FeaturePreviews.layer.pipe(Layer.provideMerge(infrastructure));
  const runtime = FeatureRuntime.layerFromSelection(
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
      remote =
        loaded as typeof import("../../../examples/plugin-thread-context/src/previewServer.ts");
      return loaded;
    },
  ).pipe(Layer.provideMerge(previews));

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
    if (!remote || !features.tools[0]) {
      return yield* new PreviewProofError({ stage: "activation", cause: features.catalog });
    }
    const fixture = remote;
    yield* assert("identity-and-activation", () => {
      NodeAssert.equal(features.catalog[0]?.available, true);
      NodeAssert.equal(fixture.runtimeIdentity.FeaturePreviews, PublicFeaturePreviews);
      NodeAssert.equal(fixture.runtimeIdentity.dateTimeNow, DateTime.now);
      NodeAssert.equal(fixture.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(features.tools.length, 1);
      NodeAssert.equal(features.tools[0]?.isCurrent(), true);
    });
    const mcp = yield* Layer.build(
      McpHttpServer.layerFeatureToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      ),
    );
    const clientInfo = { name: "preview-proof", version: "1" };
    const callPreview = (sourceSessionId: string) =>
      Context.get(mcp, McpServer.McpServer)
        .callTool({
          name: features.tools[0]!.name,
          arguments: { threadId, input: { sourceSessionId } },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId,
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 0,
            requestNamespace: "preview-proof",
            thread: undefined,
            client: { sessionId: principal.sessionId, label: "Preview proof", access: "read-only" },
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
    const result = yield* callPreview("preview-proof-source");
    const [text, image] = result.content;
    if (text?.type !== "text" || image?.type !== "image") {
      return yield* new PreviewProofError({
        stage: "mcp-image",
        cause: { isError: result.isError, contentTypes: result.content.map((block) => block.type) },
      });
    }
    const { value: opened } = yield* decodeOpenedPreview(text.text);
    const input = { ...opened.handle, environmentId, threadId };
    const authLayer = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerConfig.layerTest(directory, directory)),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const services = yield* Effect.context<
      | FeaturePreviews.FeaturePreviews
      | SqlClient.SqlClient
      | ServerEnvironment.ServerEnvironmentIdentity
    >();
    const auth = yield* Layer.build(authLayer.pipe(Layer.provide(Layer.succeedContext(services))));
    const sessionStore = Context.get(auth, SessionStore.SessionStore);
    const viewer = yield* sessionStore.issue({
      subject: "preview-viewer",
      scopes: [AuthOrchestrationReadScope],
    });
    const { token } = yield* sessionStore.issueWebSocketToken(viewer.sessionId, {
      audience: "media",
    });
    const app = HttpRouter.toWebHandler(
      FeaturePreviewHttp.layer.pipe(
        Layer.provideMerge(Layer.succeedContext(Context.merge(services, auth))),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(app.dispose));
    const viewerFrame = (request: typeof input, ticket?: string) =>
      Effect.promise(() => {
        const query = new URLSearchParams(request);
        if (ticket !== undefined) query.set("wsTicket", ticket);
        return app.handler(
          new Request(`https://preview.example${PLUGIN_PREVIEW_MEDIA_PATH}/frame?${query}`),
        );
      });
    const anonymous = yield* viewerFrame(input);
    const wrongThread = yield* viewerFrame(
      { ...input, threadId: ThreadId.make("other-thread") },
      token,
    );
    const response = yield* viewerFrame(input, token);
    const frame = new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()));
    const header = response.headers.get(PLUGIN_PREVIEW_OBSERVATION_HEADER);

    const snapshot = Option.getOrThrow(
      yield* registry.watch(environmentId, principal).pipe(Stream.runHead),
    );
    const events = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_events`;
    yield* assert("same-image-and-metadata-boundary", () => {
      NodeAssert.equal(anonymous.status, 401, "anonymous viewer");
      NodeAssert.equal(wrongThread.status, 404, "wrong thread");
      NodeAssert.equal(response.status, 200, "paired viewer");
      NodeAssert.equal(response.headers.get("cache-control"), "no-store, no-transform");
      NodeAssert.deepStrictEqual(JSON.parse(decodeURIComponent(header!)), opened.observation);
      NodeAssert.equal(image.mimeType, response.headers.get("content-type"));
      NodeAssert.deepStrictEqual(image.data, frame);
      NodeAssert.equal(frame[0], 137);
      NodeAssert.equal(opened.observation.width, 1);
      NodeAssert.equal(fixture.runtimeIdentity.captures(), 1);
      NodeAssert.deepStrictEqual(snapshot.sessions[0]?.scope, scope);
      NodeAssert.equal(snapshot.sessions[0]?.target.executionHostId, "fixture-host");
      NodeAssert.equal(JSON.stringify(snapshot).includes("receipt"), false);
      NodeAssert.equal(JSON.stringify(snapshot).includes("bytes"), false);
      NodeAssert.equal(events[0]?.count, 0);
    });
    const readOnlyStop = yield* Effect.flip(registry.stop(input, principal));
    const endedFacade = yield* fixture.runtimeIdentity.lateOpen().pipe(Effect.flip);
    yield* sessionStore.revoke(viewer.sessionId);
    const revoked = yield* viewerFrame(input, token);
    yield* registry.stop(input, { scopes: [AuthOrchestrationReadScope, AuthPreviewOperateScope] });
    const ended = yield* Effect.flip(registry.frame(input, principal));
    yield* assert("scope-and-host-owned-stop", () => {
      NodeAssert.equal(readOnlyStop.code, "forbidden");
      NodeAssert.equal(endedFacade.code, "ended");
      NodeAssert.equal(revoked.status, 401, "revoked viewer");
      NodeAssert.equal(ended.code, "ended");
      NodeAssert.equal(fixture.runtimeIdentity.captures(), 1);
    });

    const blocked = yield* Deferred.make<void>();
    const cleaned = yield* Deferred.make<void>();
    fixture.runtimeIdentity.blockNextCapture({ blocked, cleaned });
    const pending = yield* callPreview("preview-blocked-source").pipe(Effect.forkScoped);
    yield* Deferred.await(blocked);
    yield* registry.stopThread(threadId);
    const cancelled = yield* Fiber.join(pending);
    yield* Deferred.await(cleaned);
    const stoppedFacade = yield* fixture.runtimeIdentity.lateOpen().pipe(Effect.flip);
    const fresh = yield* callPreview("preview-fresh-source");
    yield* assert("interrupted-capture-and-facade-revocation", () => {
      NodeAssert.equal(cancelled.isError, true);
      NodeAssert.equal(
        cancelled.content.some((block) => block.type === "image"),
        false,
      );
      NodeAssert.equal(stoppedFacade.code, "ended");
      NodeAssert.equal(
        fresh.content.some((block) => block.type === "image"),
        true,
      );
    });
  }).pipe(Effect.provide(runtime), Effect.scoped);
  yield* Console.log(
    "Independent preview artifact passed MCP/HTTP byte identity, SQLite scope, media authorization and revocation, metadata-only watch, cancellation and facade retirement.",
  );
});
const command = Command.make("check-feature-preview-runtime", {}, () =>
  checkFeaturePreviewRuntime.pipe(Effect.timeout("90 seconds")),
);
if (import.meta.main)
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(NodeServices.layer, Layer.mock(ThreadManagement.ThreadManagementService)({})),
    ),
    NodeRuntime.runMain,
  );
