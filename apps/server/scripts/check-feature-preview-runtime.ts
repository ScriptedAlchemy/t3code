#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthNativeInputScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  PLUGIN_PREVIEW_OBSERVATION_HEADER,
} from "@t3tools/contracts/pluginPreview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { FeaturePreviews as PublicFeaturePreviews } from "@t3tools/plugin-api/feature-preview";
import { openPreview, previewRelease } from "@t3tools/plugin-thread-context/preview-metadata";
import * as Clock from "effect/Clock";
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
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- The proof only calls tools registered by McpHttpServer.
import * as McpServer from "effect/ai/McpServer";
import * as Context from "effect/Context";
import * as SqlClient from "effect/sql/SqlClient";
import { acquirePreviewArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import {
  createFakePeekaboo,
  fakeClickReply,
  fakeSeeReply,
  fakeWindowList,
  syntheticPng,
  type FakeScript,
} from "../../../examples/plugin-thread-context/src/peekabooFake.ts";
import {
  peekabooPoint,
  peekabooWindow,
} from "../../../examples/plugin-thread-context/src/peekabooWindow.ts";
import * as HttpRouter from "effect/http/HttpRouter";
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
import * as PeekabooAccess from "../src/plugins/PeekabooAccess.ts";
import { checkPairedViewer } from "./paired-preview-proof.ts";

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

// The proof is synthetic unless the operator opts in with a complete, exact window. Real input
// needs all three values; T3_PEEKABOO_PROOF_FAKE_CLI=1 instead scripts a disposable fake CLI so
// the same opt-in path is proven without a Mac, a display or a permission.
const fakeProof = { pid: 4242, windowId: 77, logical: { width: 320, height: 200 }, scale: 2 };
const fakePng = syntheticPng(640, 400);
const goodSee = {
  stdout: fakeSeeReply(fakeProof),
  png: fakePng,
};
const fakeScript = (captures: number): FakeScript => ({
  window: Array.from({ length: captures }, () => ({
    stdout: fakeWindowList(fakeProof.pid, [fakeProof.windowId]),
  })),
  see: Array.from({ length: captures }, () => goodSee),
});
// Flips the last byte of the image data's checksum, leaving the compressed stream intact.
const corrupt = (png: Uint8Array) => {
  const copy = Uint8Array.from(png);
  copy[copy.length - 13] = copy[copy.length - 13]! ^ 0xff;
  return copy;
};
const proofConfiguration = Effect.gen(function* () {
  // Read the raw variables: an empty value is a partial configuration, not an absent one.
  const { env } = process;
  const executable = env.T3_PEEKABOO_PROOF_EXECUTABLE;
  const pid = env.T3_PEEKABOO_PROOF_PID;
  const windowId = env.T3_PEEKABOO_PROOF_WINDOW_ID;
  const fake = env.T3_PEEKABOO_PROOF_FAKE_CLI;
  const click = env.T3_PEEKABOO_PROOF_CLICK_AT;
  const fakeRequested = fake !== undefined;
  const selection = yield* Effect.try({
    try: () => peekabooWindow({ executable, pid, windowId }),
    catch: (cause) => new PreviewProofError({ stage: "peekaboo-config", cause }),
  });
  if (fakeRequested && (fake !== "1" || selection !== undefined)) {
    return yield* new PreviewProofError({
      stage: "peekaboo-config",
      cause: "T3_PEEKABOO_PROOF_FAKE_CLI must be 1 and cannot be combined with a real window.",
    });
  }
  if (click !== undefined && selection === undefined && !fakeRequested)
    return yield* new PreviewProofError({
      stage: "peekaboo-config",
      cause: "An explicit click point requires an exact proof window or the disposable fake CLI.",
    });
  const clickAt =
    click === undefined
      ? undefined
      : yield* Effect.try({
          try: () => peekabooPoint(click),
          catch: (cause) => new PreviewProofError({ stage: "peekaboo-click-point", cause }),
        });
  return { selection, fakeRequested, clickAt };
});

const checkFeaturePreviewRuntime = Effect.gen(function* () {
  const proof = yield* proofConfiguration;
  const artifact = yield* acquirePreviewArtifacts(0);
  const release = previewRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preview-proof-" });
  const fakeDirectory = path.join(directory, "fake-peekaboo");
  const fake = proof.fakeRequested
    ? yield* fs
        .makeDirectory(fakeDirectory)
        .pipe(Effect.flatMap(() => Effect.promise(() => createFakePeekaboo(fakeDirectory))))
    : undefined;
  const peekabooConfiguration = fake
    ? {
        window: {
          executable: fake.executable,
          pid: String(fakeProof.pid),
          windowId: String(fakeProof.windowId),
        },
        options: { platform: "darwin", ...(proof.clickAt && { clickAt: proof.clickAt }) },
      }
    : proof.selection && {
        window: proof.selection,
        options: proof.clickAt ? { clickAt: proof.clickAt } : {},
      };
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
  const liveClock = yield* Clock.Clock;
  let previewTime = liveClock.currentTimeMillisUnsafe();
  const previewClock = proof.selection
    ? liveClock
    : { ...liveClock, currentTimeMillisUnsafe: () => previewTime };
  const previews = FeaturePreviews.layer.pipe(
    Layer.provide(Layer.succeed(Clock.Clock, previewClock)),
    Layer.provide(PeekabooAccess.layerTest(undefined)),
    Layer.provideMerge(infrastructure),
  );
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
      // The window is fixed before the plugin activates and cannot change afterwards.
      if (peekabooConfiguration)
        remote.configurePeekabooProof(peekabooConfiguration.window, peekabooConfiguration.options);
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
      NodeAssert.throws(
        () =>
          fixture.configurePeekabooProof({
            executable: path.join(directory, "unused"),
            pid: String(fakeProof.pid),
            windowId: String(fakeProof.windowId),
          }),
        /before activation/,
      );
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
    if (fake) yield* Effect.promise(() => fake.script(fakeScript(3)));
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
      Layer.provideMerge(ServerSecretStore.layer),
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
      if (peekabooConfiguration === undefined) {
        NodeAssert.equal(opened.observation.width, 1);
      } else {
        // The PNG header, the observation and both transports describe one frame of one window.
        NodeAssert.equal(Buffer.from(frame).readUInt32BE(16), opened.observation.width);
        NodeAssert.equal(Buffer.from(frame).readUInt32BE(20), opened.observation.height);
        NodeAssert.equal(
          snapshot.sessions[0]?.target.targetId,
          peekabooConfiguration.window.windowId,
        );
      }
      if (fake) NodeAssert.deepStrictEqual(frame, fakePng);
      NodeAssert.equal(fixture.runtimeIdentity.captures(), 1);
      NodeAssert.deepStrictEqual(snapshot.sessions[0]?.scope, scope);
      NodeAssert.equal(
        snapshot.sessions[0]?.target.executionHostId,
        peekabooConfiguration === undefined ? "fixture-host" : "peekaboo-proof-host",
      );
      NodeAssert.equal(JSON.stringify(snapshot).includes("receipt"), false);
      NodeAssert.equal(JSON.stringify(snapshot).includes("bytes"), false);
      NodeAssert.equal(events[0]?.count, 0);
    });
    if (peekabooConfiguration === undefined) {
      yield* checkPairedViewer(input, frame, opened.observation.mediaId, {
        sessionId: viewer.sessionId,
        mediaTicket: token,
      }).pipe(Effect.provide(Layer.merge(Layer.succeedContext(auth), NodeCrypto.layerDigest)));
      yield* Console.log(
        "The separate viewer CLI matched the source image over loopback with both a read-only pairing credential and a media ticket. The fixture rejected a wrong thread, stale incarnation and expired ticket.",
      );
    }
    if (proof.selection === undefined) {
      previewTime += 1_500;
      const refreshed = yield* registry.frame(input, principal);
      yield* assert("delayed-viewer-refresh", () => {
        NodeAssert.equal(refreshed.observation.purpose, "viewer");
        NodeAssert.equal(refreshed.observation.sequence, opened.observation.sequence + 1);
        NodeAssert.notEqual(refreshed.observation.mediaId, opened.observation.mediaId);
        NodeAssert.equal(fixture.runtimeIdentity.captures(), 2);
      });
    }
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
      NodeAssert.equal(fixture.runtimeIdentity.captures(), proof.selection ? 1 : 2);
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
    if (fake) {
      const calls = yield* Effect.promise(() => fake.calls());
      yield* assert("fake-cli-call-budget", () => {
        NodeAssert.deepStrictEqual(
          calls.map((call) => call.args[0]),
          ["window", "see", "window", "see", "window", "see"],
        );
      });
      const frameDirectory = (args: ReadonlyArray<string>) =>
        path.dirname(args[args.indexOf("--path") + 1]!);
      const failures: ReadonlyArray<{
        readonly name: string;
        readonly script: FakeScript;
        readonly calls: ReadonlyArray<string>;
      }> = [
        {
          name: "command failure",
          script: {
            window: [{ stdout: fakeWindowList(fakeProof.pid, [fakeProof.windowId]) }],
            see: [{ exit: 1, stdout: "{}", stderr: "denied $PATH" }],
          },
          calls: ["window", "see"],
        },
        {
          name: "malformed output",
          script: {
            window: [{ stdout: fakeWindowList(fakeProof.pid, [fakeProof.windowId]) }],
            see: [{ stdout: "{not json", png: fakePng }],
          },
          calls: ["window", "see"],
        },
        {
          name: "wrong capture receipt",
          script: {
            ...fakeScript(1),
            see: [
              {
                ...goodSee,
                stdout: fakeSeeReply({ ...fakeProof, pid: fakeProof.pid + 1 }),
              },
            ],
          },
          calls: ["window", "see"],
        },
        {
          name: "bad PNG checksum",
          script: {
            window: [{ stdout: fakeWindowList(fakeProof.pid, [fakeProof.windowId]) }],
            see: [{ ...goodSee, png: corrupt(fakePng) }],
          },
          calls: ["window", "see"],
        },
        {
          name: "oversized frame",
          script: {
            window: [{ stdout: fakeWindowList(fakeProof.pid, [fakeProof.windowId]) }],
            see: [
              {
                stdout: fakeSeeReply({
                  windowId: fakeProof.windowId,
                  logical: { width: 1100, height: 1100 },
                  scale: 1,
                }),
                png: syntheticPng(1100, 1100, true),
              },
            ],
          },
          calls: ["window", "see"],
        },
        {
          name: "another process owns the window",
          script: {
            window: [{ stdout: fakeWindowList(fakeProof.pid + 1, [fakeProof.windowId]) }],
            see: [goodSee],
          },
          calls: ["window"],
        },
        {
          name: "invalid selector reply",
          script: {
            window: [{ stdout: fakeWindowList(fakeProof.pid, [fakeProof.windowId + 1]) }],
            see: [goodSee],
          },
          calls: ["window"],
        },
      ];
      for (const failure of failures) {
        yield* Effect.promise(() => fake.script(failure.script));
        const failed = yield* callPreview("preview-" + failure.name.replaceAll(" ", "-"));
        const made = yield* Effect.promise(() => fake.calls());
        const text = failed.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
        const see = made.find((call) => call.args[0] === "see");
        const leftover = see ? yield* fs.exists(frameDirectory(see.args)) : false;
        yield* assert("fake-cli-failure:" + failure.name, () => {
          NodeAssert.equal(failed.isError, true);
          NodeAssert.equal(
            failed.content.some((block) => block.type === "image"),
            false,
          );
          // Exactly the scripted calls ran: no retry, and no CLI output reached the agent.
          NodeAssert.deepStrictEqual(
            made.map((call) => call.args[0]),
            failure.calls,
          );
          NodeAssert.equal(text.join("\n").includes(directory), false);
          NodeAssert.equal(text.join("\n").includes("denied"), false);
          NodeAssert.equal(leftover, false);
        });
      }

      // Interruption and Stop end a native capture's process and its temporary frame.
      yield* Effect.promise(() =>
        fake.script({
          window: [{ stdout: fakeWindowList(fakeProof.pid, [fakeProof.windowId]) }],
          see: [{ hang: true }],
        }),
      );
      const hung = fake.hung();
      const pending = yield* callPreview("preview-hung-source").pipe(Effect.forkScoped);
      const pid = yield* Effect.promise(() => hung);
      yield* registry.stopThread(threadId);
      const stopped = yield* Fiber.join(pending);
      const hungCalls = yield* Effect.promise(() => fake.calls());
      const hungFrames = frameDirectory(hungCalls.find((call) => call.args[0] === "see")!.args);
      const frameRemains = yield* fs.exists(hungFrames);
      const afterStop = yield* Effect.promise(() => fake.script(fakeScript(1))).pipe(
        Effect.flatMap(() => callPreview("preview-after-stop")),
      );
      yield* assert("fake-cli-interruption-and-stop", () => {
        NodeAssert.equal(stopped.isError, true);
        NodeAssert.equal(
          stopped.content.some((block) => block.type === "image"),
          false,
        );
        NodeAssert.throws(() => process.kill(pid, 0));
        NodeAssert.equal(frameRemains, false);
        NodeAssert.equal(
          afterStop.content.some((block) => block.type === "image"),
          true,
        );
      });
    }

    const point = peekabooConfiguration === undefined ? { x: 0, y: 0 } : proof.clickAt;
    if (point) {
      const source = "preview-input-source";
      const originalSnapshot = `ps1_${"a".repeat(32)}`;
      const viewerSnapshot = `ps1_${"b".repeat(32)}`;
      const originalOrigin = { x: -40.25, y: -12.5 };
      const viewerOrigin = { x: 10, y: 20 };
      const seeWithSnapshot = (snapshotId: string, origin: typeof originalOrigin) => ({
        ...goodSee,
        stdout: fakeSeeReply({ ...fakeProof, snapshotId, origin }),
      });
      if (fake) {
        yield* Effect.promise(() =>
          fake.script({
            ...fakeScript(5),
            see: [
              goodSee,
              seeWithSnapshot(originalSnapshot, originalOrigin),
              seeWithSnapshot(viewerSnapshot, viewerOrigin),
              goodSee,
              goodSee,
            ],
            click: [
              {
                stdout: fakeClickReply({
                  windowId: fakeProof.windowId,
                  ...point,
                  origin: originalOrigin,
                }),
              },
            ],
          }),
        );
      }
      const observe = Effect.gen(function* () {
        const result = yield* callPreview(source);
        const [text, image] = result.content;
        if (text?.type !== "text" || image?.type !== "image" || result.isError)
          return yield* new PreviewProofError({
            stage: "input-observation",
            cause: "No agent image.",
          });
        const { value } = yield* decodeOpenedPreview(text.text);
        yield* assert("private-input-receipt", () => {
          NodeAssert.equal(text.text.includes(originalSnapshot), false);
          NodeAssert.equal(text.text.includes("receipt"), false);
        });
        return value;
      });
      const operator = yield* sessionStore.issue({
        subject: "preview-input-operator",
        scopes: [AuthNativeInputScope],
      });
      const authorized = yield* sessionStore.verify(operator.token);
      const stale = yield* observe;
      const latest = yield* observe;
      const expectedSyntheticReceipt = "fixture-observation:" + fixture.runtimeIdentity.captures();
      const target = { ...latest.handle, environmentId, threadId };
      const request = { ...target, mediaId: latest.observation.mediaId, ...point };
      const denied = yield* Effect.flip(registry.click(request, principal));
      const superseded = yield* Effect.flip(
        registry.click({ ...request, mediaId: stale.observation.mediaId }, authorized),
      );
      if (proof.selection === undefined) {
        previewTime += 1_001;
        const refreshed = yield* registry.frame(target, principal);
        const viewerInput = yield* Effect.flip(
          registry.click({ ...request, mediaId: refreshed.observation.mediaId }, authorized),
        );
        yield* assert("viewer-refresh", () => {
          NodeAssert.equal(refreshed.observation.purpose, "viewer");
          NodeAssert.notEqual(refreshed.observation.mediaId, latest.observation.mediaId);
          NodeAssert.equal(viewerInput.code, "unavailable");
        });
      }
      yield* registry
        .click(request, authorized)
        .pipe(
          Effect.tapError((error) =>
            error.code === "input-uncertain"
              ? Console.error(
                  "Peekaboo click outcome is uncertain. Inspect the test window before taking any other action.",
                )
              : Effect.void,
          ),
        );
      const replay = yield* Effect.flip(registry.click(request, authorized));
      const after = yield* registry.frame(target, principal);
      const fresh = yield* observe;
      yield* assert("input-one-use-and-reobservation", () => {
        NodeAssert.equal(denied.code, "forbidden");
        NodeAssert.equal(superseded.code, "unavailable");
        NodeAssert.equal(replay.code, "unavailable");
        NodeAssert.equal(after.observation.purpose, "viewer");
        NodeAssert.notEqual(after.observation.mediaId, latest.observation.mediaId);
        NodeAssert.equal(fresh.observation.purpose, "agent");
        NodeAssert.notEqual(fresh.observation.mediaId, latest.observation.mediaId);
        if (peekabooConfiguration === undefined)
          NodeAssert.deepStrictEqual(fixture.runtimeIdentity.syntheticClicks(), [
            { receipt: expectedSyntheticReceipt, ...point },
          ]);
      });
      if (proof.selection === undefined) {
        previewTime += 10_001;
        const expired = yield* Effect.flip(
          registry.click({ ...request, mediaId: fresh.observation.mediaId }, authorized),
        );
        yield* assert("expired-input-receipt", () => NodeAssert.equal(expired.code, "unavailable"));
      }
      yield* sessionStore.revoke(operator.sessionId);
      if (fake) {
        const calls = yield* Effect.promise(() => fake.calls());
        yield* assert("fake-cli-original-snapshot-and-one-click", () => {
          NodeAssert.deepStrictEqual(
            calls.map(({ args }) => args[0]),
            [
              "window",
              "see",
              "window",
              "see",
              "window",
              "see",
              "click",
              "window",
              "see",
              "window",
              "see",
            ],
          );
          NodeAssert.deepStrictEqual(calls[6]?.args, [
            "click",
            "--pid",
            String(fakeProof.pid),
            "--window-id",
            String(fakeProof.windowId),
            "--snapshot",
            originalSnapshot,
            "--at",
            `${point.x},${point.y}`,
            "--json",
          ]);
        });
      }
      yield* Console.log(
        proof.selection
          ? "Scoped input passed denial, stale observation, single dispatch, replay rejection and fresh observation."
          : "Scoped input passed denial, stale and expired observations, single dispatch after a 1001 ms viewer refresh, replay rejection and fresh observation.",
      );
    }
  }).pipe(Effect.provide(runtime), Effect.scoped);
  yield* Console.log(
    "Independent preview artifact passed MCP/HTTP byte identity, SQLite scope, media authorization and revocation, metadata-only watch, cancellation and facade retirement.",
  );
  if (proof.fakeRequested) {
    yield* Console.log(
      "The opt-in exact-window path passed the same boundary with a fake CLI: bounded selection, command, protocol, image and checksum failures, no retry, interruption and Stop.",
    );
  }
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
