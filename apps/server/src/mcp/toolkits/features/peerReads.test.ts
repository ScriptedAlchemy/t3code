import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  PluginOperationJson,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  decodeFeaturePluginSelection,
  FEATURE_PLUGIN_API_VERSION,
} from "@t3tools/plugin-api/feature-release";
import { FeatureInvocation, implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  threadCreatedEvent,
} from "../../../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../../peer/PeerLinks.testkit.ts";
import * as DomainCommit from "../../../plugins/DomainCommit.ts";
import * as FeaturePreviews from "../../../plugins/FeaturePreviews.ts";
import * as PeekabooAccess from "../../../plugins/PeekabooAccess.ts";
import * as FeatureRuntime from "../../../plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../../../plugins/FeatureStateStore.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

import { layerCommits } from "./host.testkit.ts";

const local = descriptorOf("environment:local", "Local");
const remote = descriptorOf("environment:peer", "Peer");
const thread = liveThreadShell(ThreadId.make("thread:shared"));
const operation = defineFeatureOperation({
  localId: "activity",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ compare: Schema.Boolean }),
  output: PluginOperationJson,
  error: Schema.Never,
});
const selection = decodeFeaturePluginSelection({
  format: 1,
  plugins: [
    {
      enabled: true,
      release: {
        format: 29,
        pluginId: "example/paired",
        releaseId: "activity-1",
        hostApiVersion: FEATURE_PLUGIN_API_VERSION,
        effectVersion: effectPackageJson.version,
        reactVersion: "19.2.4",
        artifacts: {
          node: {
            entry: "https://plugins.example.test/activity/mf-manifest.json",
            expose: "./feature",
          },
        },
        contributions: [],
        operations: [
          {
            localId: operation.localId,
            version: operation.version,
            scope: operation.scope,
            access: operation.access,
          },
        ],
        tools: [
          {
            localId: "activity",
            operationId: operation.localId,
            title: "Activity",
            description: "Compare activity.",
            access: "read",
            linkedEnvironments: true,
          },
        ],
      },
    },
  ],
});

// The fixture supplies only the Node module. Both hosts admit and activate its release independently.
const runtimeFor = Effect.fn("test.pairedFeatureRuntime")(function* (
  host: ExecutionEnvironmentDescriptor,
  entered: (invocation: FeatureInvocation["Service"]) => Effect.Effect<void>,
) {
  const stores = yield* Layer.build(
    layerCommits(host).pipe(
      Layer.provideMerge(
        McpToolkitSupport.makeMcpTestBaseLayer({
          name: "paired-" + host.label,
          environmentDescriptor: host,
        }),
      ),
      Layer.fresh,
    ),
  );
  const at = DateTime.formatIso(thread.createdAt);
  yield* Context.get(stores, ProjectStore.ProjectStoreV2).apply({
    aggregateKind: "project",
    aggregateId: thread.projectId,
    occurredAt: at,
    sequence: 1,
    eventId: EventId.make("created:project"),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: thread.projectId,
      title: host.label,
      workspaceRoot: "/shared",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* Context.get(stores, ProjectionStore.ProjectionStoreV2).apply(
    threadCreatedEvent(
      "created:thread",
      makeThread(thread.id, thread.createdAt, { projectId: thread.projectId }),
    ),
  );
  const run = makeRun(thread.id, thread.activeRunId!, thread.createdAt, { status: "running" });
  yield* Context.get(stores, ProjectionStore.ProjectionStoreV2).apply({
    id: EventId.make("running"),
    type: "run.updated",
    threadId: thread.id,
    runId: run.id,
    occurredAt: thread.createdAt,
    payload: run,
  });
  const handler = implementFeatureOperation(operation, ({ compare }) =>
    Effect.gen(function* () {
      const invocation = yield* FeatureInvocation;
      yield* entered(invocation);
      if (!compare) return { ...invocation.scope };
      const peers = yield* invocation.listPeers!();
      const value = yield* invocation.readPeer!({
        environmentId: remote.environmentId,
        threadId: thread.id,
        toolId: "activity",
        input: { compare: false },
      });
      return { peers: peers.map((peer) => ({ ...peer })), value };
    }),
  );
  const activation = yield* Layer.build(
    FeatureRuntime.layerFromSelection(selection, (release) =>
      Promise.resolve({
        featurePlugin: {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          hostApiVersion: release.hostApiVersion,
          target: "node",
          activate: Effect.succeed([handler]),
        },
      }),
    ).pipe(
      Layer.provide(FeatureStateStore.layer),
      Layer.provideMerge(FeaturePreviews.layer),
      Layer.provide(PeekabooAccess.layerTest(undefined)),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(host.environmentId),
        }),
      ),
      Layer.provide(Layer.succeedContext(stores)),
    ),
  );
  const runtime = Context.get(activation, FeatureRuntime.FeatureRuntime);
  expect(runtime.tools).toHaveLength(1);
  return {
    runtime,
    previews: Context.get(activation, FeaturePreviews.FeaturePreviews),
    commits: Context.get(stores, DomainCommit.DomainCommit),
    threads: Context.get(stores, ThreadManagement.ThreadManagementService),
  };
});

const registrations = (host: Effect.Success<ReturnType<typeof runtimeFor>>) =>
  McpHttpServer.layerInstalledFeatures.pipe(
    Layer.provide(Layer.succeed(FeaturePreviews.FeaturePreviews, host.previews)),
    Layer.provide(Layer.succeed(DomainCommit.DomainCommit, host.commits)),
    Layer.provide(Layer.succeed(FeatureRuntime.FeatureRuntime, host.runtime)),
    Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, host.threads)),
  );

it.live(
  "pairs separate MCP hosts, drops revoked reads, and refuses an offline peer with colliding IDs",
  () =>
    Effect.gen(function* () {
      const incoming: Array<FeatureInvocation["Service"]> = [];
      const outgoing: Array<FeatureInvocation["Service"]> = [];
      let during = Effect.void as Effect.Effect<void>;
      const peerScope = yield* Scope.fork(yield* Effect.scope);
      const peerRuntime = yield* runtimeFor(remote, (invocation) => {
        incoming.push(invocation);
        return during;
      });
      const peer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
        Effect.flatMap((http) =>
          servePeer(remote, registrations(peerRuntime)).pipe(Effect.provideContext(http)),
        ),
        Scope.provide(peerScope),
      );
      const host = yield* runtimeFor(local, (invocation) => {
        outgoing.push(invocation);
        return Effect.void;
      });
      expect(host.runtime.tools[0]!.generation).not.toBe(peerRuntime.runtime.tools[0]!.generation);
      const services = yield* Layer.build(
        Layer.merge(
          PeerForwarding.layer,
          Layer.effect(McpSessionRegistry.McpSessionRegistry, McpSessionRegistry.__testing.make()),
        ).pipe(
          Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, host.threads)),
          Layer.provideMerge(layerLinkingEnvironment(local)),
        ),
      );
      const links = Context.get(services, PeerLinks.PeerLinks);
      const registry = Context.get(services, McpSessionRegistry.McpSessionRegistry);
      yield* linkTo(links, peer, "read-only");
      const [session] = yield* peer.linkedSessions;
      yield* HttpRouter.serve(McpHttpServer.layerMcpTransport(registrations(host)), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.provide(Layer.succeedContext(services)), Layer.build);
      const http = yield* HttpClient.HttpClient;
      const { config } = yield* registry.issue({
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
      });
      const tool = host.runtime.tools[0]!.name;
      const call = (args: object = { input: { compare: true } }, credentials = config) =>
        http
          .post("/mcp", {
            headers: {
              authorization: credentials.authorizationHeader,
              accept: "application/json, text/event-stream",
              "mcp-method": "tools/call",
              "mcp-name": tool,
              "mcp-protocol-version": "2026-07-28",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  name: tool,
                  arguments: args,
                  _meta: {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
                  },
                },
              }),
              "application/json",
            ),
          })
          .pipe(Effect.flatMap((response) => response.json));
      const target = {
        environmentId: remote.environmentId,
        projectId: thread.projectId,
        threadId: thread.id,
      };
      expect(yield* call()).toMatchObject({
        result: {
          structuredContent: {
            value: {
              peers: [{ environmentId: remote.environmentId, label: remote.label }],
              value: target,
            },
          },
        },
      });
      expect(outgoing[0]?.principal.sessionId).toBe(config.providerSessionId);
      expect(incoming[0]?.principal.sessionId).toBe(session!.sessionId);
      expect(incoming[0]?.listPeers).toBeUndefined();
      expect(incoming[0]?.readPeer).toBeUndefined();
      expect(incoming[0]?.queryProjectWorker).toBeUndefined();
      const direct = { ...target, input: { compare: false } };
      expect(yield* call(direct)).toMatchObject({
        result: { structuredContent: { value: target } },
      });
      const failed = { result: { isError: true } };
      expect(yield* call({ ...direct, threadId: "missing" })).toMatchObject(failed);
      expect(yield* call({ ...direct, projectId: "other" })).toMatchObject(failed);
      expect(incoming).toHaveLength(2);
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      during = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume)));
      const reading = yield* Effect.forkChild(call());
      yield* Deferred.await(started);
      yield* peer.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(reading)).toMatchObject(failed);
      expect(yield* call(direct)).toMatchObject(failed);
      expect(incoming).toHaveLength(3);
      yield* linkTo(links, peer, "read-only");
      const [replacement] = yield* peer.linkedSessions;
      const beforeRead = (yield* Ref.get(peer.bearers)).length;
      expect(replacement!.sessionId).not.toBe(session!.sessionId);
      expect(yield* call(direct)).toMatchObject({
        result: { structuredContent: { value: target } },
      });
      expect(incoming.at(-1)?.principal.sessionId).toBe(replacement!.sessionId);
      // A new credential opens its own transport session before calling the tool.
      expect((yield* Ref.get(peer.bearers)).length - beforeRead).toBe(3);
      const interrupted = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<void>();
      during = Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      );
      const cancelled = yield* Effect.forkChild(call());
      yield* Deferred.await(waiting);
      yield* Fiber.interrupt(cancelled);
      yield* Deferred.await(interrupted);

      const second = yield* registry.issue({
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
      });
      const providerReady = yield* Deferred.make<void>();
      const releaseProvider = yield* Deferred.make<void>();
      during = Deferred.succeed(providerReady, undefined).pipe(
        Effect.andThen(Deferred.await(releaseProvider)),
      );
      const expiring = yield* Effect.forkChild(call(direct, second.config));
      yield* Deferred.await(providerReady);
      yield* registry.revokeProviderSession(second.config.providerSessionId);
      yield* Deferred.succeed(releaseProvider, undefined);
      expect(yield* Fiber.join(expiring)).toMatchObject(failed);
      expect(yield* call(direct, second.config)).toMatchObject({ error: "invalid_mcp_credential" });
      const seen = (yield* Ref.get(peer.bearers)).length;
      yield* Ref.set(peer.descriptor, descriptorOf("environment:another", "Another"));
      expect(yield* call(direct)).toMatchObject(failed);
      expect((yield* Ref.get(peer.bearers)).length).toBe(seen);
      yield* Scope.close(peerScope, Exit.void);
      expect(yield* call()).toMatchObject(failed);
      expect(yield* call(direct)).toMatchObject(failed);
      expect(incoming).toHaveLength(6);
      expect(outgoing).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
