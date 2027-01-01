import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "effect-rstest";
import { EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { PluginOperationJson } from "@t3tools/contracts/plugins";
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
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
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
import * as NativeInputAccess from "../../../plugins/NativeInputAccess.ts";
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
const plainSelection = {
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
};

interface Release {
  readonly enabled?: boolean;
  readonly releaseId?: string;
  readonly linkedEnvironments?: boolean;
}
/** The same plugin, as another host may run it. */
const selectionOf = ({ enabled = true, releaseId = "activity-1", linkedEnvironments }: Release) => {
  const { release } = plainSelection.plugins[0]!;
  const tool = release.tools[0]!;
  const { linkedEnvironments: _, ...ordinary } = tool;
  return decodeFeaturePluginSelection({
    format: 1,
    plugins: [
      {
        enabled,
        release: { ...release, releaseId, tools: [linkedEnvironments === false ? ordinary : tool] },
      },
    ],
  });
};

// The fixture supplies only the Node module. Both hosts admit and activate its release independently.
const runtimeFor = Effect.fn("test.pairedFeatureRuntime")(function* (
  host: ExecutionEnvironmentDescriptor,
  entered: (invocation: FeatureInvocation["Service"]) => Effect.Effect<void>,
  release: Release = {},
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
  const created = threadCreatedEvent(
    "created:thread",
    makeThread(thread.id, thread.createdAt, { projectId: thread.projectId }),
  );
  yield* Context.get(stores, ProjectionStore.ProjectionStoreV2).apply(created);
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
    FeatureRuntime.layerFromSelection(selectionOf(release), (selected) =>
      Promise.resolve({
        featurePlugin: {
          pluginId: selected.pluginId,
          releaseId: selected.releaseId,
          hostApiVersion: selected.hostApiVersion,
          target: "node",
          activate: Effect.succeed([handler]),
        },
      }),
    ).pipe(
      Layer.provide(FeatureStateStore.layer),
      Layer.provideMerge(FeaturePreviews.layer),
      Layer.provide(NativeInputAccess.layerTest(undefined)),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(host.environmentId),
        }),
      ),
      Layer.provide(Layer.succeedContext(stores)),
    ),
  );
  const runtime = Context.get(activation, FeatureRuntime.FeatureRuntime);
  expect(runtime.tools).toHaveLength(release.enabled === false ? 0 : 1);
  return {
    runtime,
    previews: Context.get(activation, FeaturePreviews.FeaturePreviews),
    commits: Context.get(stores, DomainCommit.DomainCommit),
    threads: Context.get(stores, ThreadManagement.ThreadManagementService),
    deleteThread: Context.get(stores, ProjectionStore.ProjectionStoreV2)
      .apply({
        ...created,
        id: EventId.make("deleted:thread"),
        type: "thread.deleted",
        payload: { ...created.payload, deletedAt: thread.createdAt },
      })
      .pipe(Effect.orDie),
  };
});

const registrations = (host: Effect.Success<ReturnType<typeof runtimeFor>>) =>
  McpHttpServer.layerInstalledFeatures.pipe(
    Layer.provide(Layer.succeed(FeaturePreviews.FeaturePreviews, host.previews)),
    Layer.provide(Layer.succeed(DomainCommit.DomainCommit, host.commits)),
    Layer.provide(Layer.succeed(FeatureRuntime.FeatureRuntime, host.runtime)),
    Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, host.threads)),
  );

/** Calls `tool` on the local host's `/mcp` as its provider would. */
const callTool = (tool: string, authorization: string, args: object) =>
  HttpClient.HttpClient.pipe(
    Effect.flatMap((http) =>
      http.post("/mcp", {
        headers: {
          authorization,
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
      }),
    ),
    Effect.flatMap((response) => response.json),
  );

it.live("serves the tools of a plugin that finishes starting after the server", () =>
  Effect.gen(function* () {
    const host = yield* runtimeFor(local, () => Effect.void);
    const tools: Array<(typeof host.runtime.tools)[number]> = [];
    const settled = yield* Deferred.make<void>();
    const registered = yield* Deferred.make<void>();
    // The second element is pulled only once the first has been handled.
    const catalogChanges = Stream.fromEffect(Deferred.await(settled)).pipe(
      Stream.concat(Stream.fromEffect(Deferred.succeed(registered, undefined))),
      Stream.as(host.runtime.catalog),
    );
    const services = yield* Layer.build(
      Layer.merge(
        PeerForwarding.layer,
        Layer.effect(McpSessionRegistry.McpSessionRegistry, McpSessionRegistry.__testing.make()),
      ).pipe(
        Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, host.threads)),
        Layer.provideMerge(layerLinkingEnvironment(local)),
      ),
    );
    const late = { ...host, runtime: { ...host.runtime, tools, catalogChanges } };
    yield* HttpRouter.serve(McpHttpServer.layerMcpTransport(registrations(late)), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provide(Layer.succeedContext(services)), Layer.build);
    const { config } = yield* Context.get(services, McpSessionRegistry.McpSessionRegistry).issue({
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
    });
    const call = callTool(host.runtime.tools[0]!.name, config.authorizationHeader, {
      input: { compare: false },
    });
    expect(yield* call).toMatchObject({ error: {} });
    tools.push(...host.runtime.tools);
    yield* Deferred.succeed(settled, undefined);
    yield* Deferred.await(registered);
    expect(yield* call).toMatchObject({
      result: { structuredContent: { value: { threadId: thread.id } } },
    });
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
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
      const { config } = yield* registry.issue({
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
      });
      const tool = host.runtime.tools[0]!.name;
      const call = (args: object = { input: { compare: true } }, credentials = config) =>
        callTool(tool, credentials.authorizationHeader, args);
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
      // While the read is in flight, its lent methods are useless outside that invocation.
      expect(yield* outgoing.at(-1)!.listPeers!().pipe(Effect.flip)).toMatchObject({
        reason: "unavailable",
      });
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
      // The destination thread is deleted while its read is in flight.
      const deleting = yield* Deferred.make<void>();
      const deleted = yield* Deferred.make<void>();
      during = Deferred.succeed(deleting, undefined).pipe(Effect.andThen(Deferred.await(deleted)));
      const orphaned = yield* Effect.forkChild(call(direct));
      yield* Deferred.await(deleting);
      yield* peerRuntime.deleteThread;
      yield* Deferred.succeed(deleted, undefined);
      expect(yield* Fiber.join(orphaned)).toMatchObject(failed);
      during = Effect.void;
      expect(yield* call(direct)).toMatchObject(failed);
      const seen = (yield* Ref.get(peer.bearers)).length;
      yield* Ref.set(peer.descriptor, descriptorOf("environment:another", "Another"));
      expect(yield* call(direct)).toMatchObject(failed);
      expect((yield* Ref.get(peer.bearers)).length).toBe(seen);
      yield* Scope.close(peerScope, Exit.void);
      expect(yield* call()).toMatchObject(failed);
      expect(yield* call(direct)).toMatchObject(failed);
      expect(incoming).toHaveLength(7);
      expect(outgoing).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

const target = {
  environmentId: remote.environmentId,
  projectId: thread.projectId,
  threadId: thread.id,
};
const failed = { result: { isError: true } };
const linksOff = {
  organization: "Example",
  lockedSettings: [],
  limits: { linkedEnvironments: false },
};

/** A provider credential on a local host paired read-only with a separately served peer. */
const pairHosts = Effect.fn("test.pairHosts")(function* (options: {
  readonly peerRelease?: Release;
  readonly peerPolicy?: typeof linksOff;
  readonly peerEntered?: Effect.Effect<void>;
  readonly hostLifetime?: Scope.Scope;
}) {
  const incoming: Array<FeatureInvocation["Service"]> = [];
  const outgoing: Array<FeatureInvocation["Service"]> = [];
  const peerRuntime = yield* runtimeFor(
    remote,
    (invocation) =>
      Effect.sync(() => incoming.push(invocation)).pipe(
        Effect.andThen(options.peerEntered ?? Effect.void),
      ),
    options.peerRelease,
  );
  const peer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((http) =>
      servePeer(remote, registrations(peerRuntime), Layer.empty, options.peerPolicy).pipe(
        Effect.provideContext(http),
      ),
    ),
  );
  const localRuntime = runtimeFor(local, (invocation) =>
    Effect.sync(() => outgoing.push(invocation)),
  );
  const host = yield* options.hostLifetime === undefined
    ? localRuntime
    : localRuntime.pipe(Scope.provide(options.hostLifetime));
  const services = yield* Layer.build(
    Layer.merge(
      PeerForwarding.layer,
      Layer.effect(McpSessionRegistry.McpSessionRegistry, McpSessionRegistry.__testing.make()),
    ).pipe(
      Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, host.threads)),
      Layer.provideMerge(layerLinkingEnvironment(local)),
    ),
  );
  // Pairing uses the peer's default settings; its `/mcp` reads `peerPolicy`.
  yield* linkTo(Context.get(services, PeerLinks.PeerLinks), peer, "read-only");
  yield* HttpRouter.serve(McpHttpServer.layerMcpTransport(registrations(host)), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(Layer.provide(Layer.succeedContext(services)), Layer.build);
  const { config } = yield* Context.get(services, McpSessionRegistry.McpSessionRegistry).issue({
    threadId: thread.id,
    providerInstanceId: thread.providerInstanceId,
  });
  const call = (args: object) =>
    callTool(host.runtime.tools[0]!.name, config.authorizationHeader, args);
  return { call, incoming, outgoing };
});

it.live.each([
  { label: "turns links off by policy", peerPolicy: linksOff },
  { label: "has the plugin disabled", peerRelease: { enabled: false } },
  { label: "runs the read without the opt-in", peerRelease: { linkedEnvironments: false } },
  { label: "runs another release of the plugin", peerRelease: { releaseId: "activity-2" } },
])("refuses a paired read where the destination $label, without a local fallback", (peerCase) =>
  Effect.gen(function* () {
    const { call, incoming, outgoing } = yield* pairHosts(peerCase);
    expect(yield* call({ ...target, input: { compare: false } })).toMatchObject(failed);
    // A direct call never ran the read here.
    expect(outgoing).toEqual([]);
    expect(yield* call({ input: { compare: true } })).toMatchObject(failed);
    // Only the comparing read ran here; its peer read did not become a local one.
    expect(outgoing).toHaveLength(1);
    expect(incoming).toEqual([]);
    // The same host still serves its own read.
    expect(yield* call({ input: { compare: false } })).toMatchObject({
      result: { structuredContent: { value: { ...target, environmentId: local.environmentId } } },
    });
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("interrupts the paired read and ends its methods when the calling host unloads", () =>
  Effect.gen(function* () {
    const hostLifetime = yield* Scope.fork(yield* Effect.scope);
    const waiting = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const { call, incoming, outgoing } = yield* pairHosts({
      hostLifetime,
      peerEntered: Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      ),
    });
    const pending = yield* Effect.forkChild(call({ input: { compare: true } }));
    yield* Deferred.await(waiting);
    const lent = outgoing[0]!;
    yield* Scope.close(hostLifetime, Exit.void);
    yield* Deferred.await(interrupted);
    // It ended with the unload, not at the deadline.
    const result = yield* Fiber.join(pending);
    expect(result).toMatchObject(failed);
    expect(JSON.stringify(result)).not.toContain("deadline");
    expect(
      yield* lent.listPeers!().pipe(Effect.provideService(FeatureInvocation, lent), Effect.flip),
    ).toMatchObject({ reason: "unavailable" });
    expect(incoming).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
