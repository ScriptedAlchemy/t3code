import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "effect-rstest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { PluginOperationJson } from "@t3tools/contracts/plugins";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import {
  decodeFeaturePluginSelection,
  FEATURE_PLUGIN_API_VERSION,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureHostResources,
  FeatureInvocation,
  implementFeatureOperation,
} from "@t3tools/plugin-api/feature-server";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import effectPackageJson from "effect/package.json" with { type: "json" };
import * as SqlClient from "effect/sql/SqlClient";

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
import * as FeatureRuntime from "../../../plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../../../plugins/FeatureStateStore.ts";
import * as NativeInputAccess from "../../../plugins/NativeInputAccess.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

import { layerCommits } from "./host.testkit.ts";

const local = descriptorOf("environment:local", "Studio");
const remote = descriptorOf("environment:peer", "Peer");
const thread = liveThreadShell(ThreadId.make("thread:local"));
const remoteThread = ThreadId.make("thread:remote");
const pluginId = "example/load";

const Read = Schema.Struct({
  toolId: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
});
const survey = defineFeatureOperation({
  localId: "survey",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ read: Schema.optionalKey(Read) }),
  output: PluginOperationJson,
  error: Schema.Never,
});
const load = defineFeatureOperation({
  localId: "load",
  version: "1",
  scope: "environment",
  access: "read",
  input: Schema.Struct({}),
  output: PluginOperationJson,
  error: Schema.Never,
});
const activity = defineFeatureOperation({
  localId: "activity",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: PluginOperationJson,
  error: Schema.Never,
});

interface Release {
  /** A release that declares none of the hooks. */
  readonly plain?: true;
  readonly enabled?: boolean;
  readonly releaseId?: string;
  readonly linkedEnvironments?: false;
}
const selectionOf = ({
  plain,
  enabled = true,
  releaseId = "load-1",
  linkedEnvironments,
}: Release) => {
  const operations = [survey, activity, ...(plain ? [] : [load])];
  return decodeFeaturePluginSelection({
    format: 1,
    plugins: [
      {
        enabled,
        release: {
          format: 29,
          pluginId,
          releaseId,
          hostApiVersion: FEATURE_PLUGIN_API_VERSION,
          effectVersion: effectPackageJson.version,
          reactVersion: "19.2.4",
          artifacts: {
            node: {
              entry: "https://plugins.example.test/load/mf-manifest.json",
              expose: "./feature",
            },
          },
          contributions: [],
          ...(!plain && { hostResources: "1" }),
          operations: operations.map(({ localId, version, scope, access }) => ({
            localId,
            version,
            scope,
            access,
          })),
          tools: operations.map(({ localId }) => ({
            localId,
            operationId: localId,
            title: localId,
            description: `Runs ${localId}.`,
            access: "read",
            ...(localId !== "survey" &&
              linkedEnvironments !== false && { linkedEnvironments: true }),
          })),
        },
      },
    ],
  });
};

const snapshotOf = (host: ExecutionEnvironmentDescriptor) => ({
  sampledAt: 1,
  cpuUtilization: 0.25,
  cpuCount: host === remote ? 112 : 8,
  availableMemoryBytes: 3_000,
  totalMemoryBytes: 4_000,
  diskFreeBytes: 500,
  diskTotalBytes: 900,
  disks: [{ mount: "/private/mount", freeBytes: 500, totalBytes: 900 }],
});
const layerHostServices = (host: ExecutionEnvironmentDescriptor) =>
  Layer.merge(
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(host.environmentId),
      getDescriptor: Effect.succeed(host),
    }),
    Layer.succeed(HostResources.HostResources, {
      read: Effect.succeed(snapshotOf(host)),
      pressure: Stream.empty,
      readPressure: Effect.succeed({
        ...CALM_HOST_PRESSURE,
        cpu: "severe" as const,
        unmeasured: ["io" as const],
      }),
    }),
  );

interface Seen {
  readonly sessionId: string;
  readonly hasInvocation: boolean;
  readonly projectRecords: string;
}

const runtimeFor = Effect.fn("test.loadRuntime")(function* (
  host: ExecutionEnvironmentDescriptor,
  release: Release = {},
  options: { readonly onLoad?: Effect.Effect<void>; readonly withoutServices?: boolean } = {},
) {
  const threadId = host === remote ? remoteThread : thread.id;
  const stores = yield* Layer.build(
    layerCommits(host).pipe(
      Layer.provideMerge(
        McpToolkitSupport.makeMcpTestBaseLayer({
          name: "load-" + host.label,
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
  const projections = Context.get(stores, ProjectionStore.ProjectionStoreV2);
  yield* projections.apply(
    threadCreatedEvent(
      "created:thread",
      makeThread(threadId, thread.createdAt, { projectId: thread.projectId }),
    ),
  );
  const run = makeRun(threadId, thread.activeRunId!, thread.createdAt, { status: "running" });
  yield* projections.apply({
    id: EventId.make("running"),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: thread.createdAt,
    payload: run,
  });
  const served: Array<Seen> = [];
  const handlers = [
    implementFeatureOperation(survey, ({ read }) =>
      Effect.gen(function* () {
        const invocation = yield* FeatureInvocation;
        const resources = yield* FeatureHostResources;
        if (read !== undefined) {
          if (invocation.readPeer === undefined) return { readPeer: "absent" };
          return yield* invocation
            .readPeer({ environmentId: remote.environmentId, input: {}, ...read })
            .pipe(
              Effect.map((value) => ({ value })),
              Effect.catchTags({
                FeatureDomainReadError: ({ reason, peerFailure }) =>
                  Effect.succeed({ reason, peerFailure: peerFailure ?? null }),
              }),
            );
        }
        return {
          environment: invocation.readEnvironment
            ? { ...(yield* invocation.readEnvironment) }
            : "absent",
          peers: invocation.listPeers
            ? (yield* invocation.listPeers()).map((peer) => ({ ...peer }))
            : "absent",
          cpuCount: resources ? (yield* resources.pipe(Effect.orDie)).cpuCount : "absent",
        };
      }),
    ),
    implementFeatureOperation(activity, () =>
      Effect.map(FeatureInvocation, ({ scope }) => ({ ...scope })),
    ),
    ...(release.plain
      ? []
      : [
          implementFeatureOperation(load, () =>
            Effect.gen(function* () {
              const { principal, scope } = yield* FeatureServiceInvocation;
              const storage = yield* FeatureProjectStorage;
              const resources = yield* FeatureHostResources;
              served.push({
                sessionId: "sessionId" in principal ? principal.sessionId : "",
                hasInvocation: Option.isSome(yield* Effect.serviceOption(FeatureInvocation)),
                projectRecords: yield* storage
                  .read("records", "any")
                  .pipe(Effect.match({ onSuccess: () => "read", onFailure: () => "refused" })),
              });
              yield* options.onLoad ?? Effect.void;
              const figures = resources ? yield* resources.pipe(Effect.orDie) : undefined;
              return {
                scope: scope.type,
                load: figures ? { ...figures, pressure: { ...figures.pressure } } : null,
              };
            }),
          ),
        ]),
  ];
  const activation = yield* Layer.build(
    FeatureRuntime.layerFromSelection(selectionOf(release), (selected) =>
      Promise.resolve({
        featurePlugin: {
          pluginId: selected.pluginId,
          releaseId: selected.releaseId,
          hostApiVersion: selected.hostApiVersion,
          target: "node",
          activate: Effect.succeed(handlers),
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
      Layer.provide(options.withoutServices ? Layer.empty : layerHostServices(host)),
      Layer.provide(
        Layer.succeedContext(
          options.withoutServices
            ? Context.omit(ServerEnvironment.ServerEnvironment, HostResources.HostResources)(stores)
            : stores,
        ),
      ),
    ),
  );
  return {
    served,
    runtime: Context.get(activation, FeatureRuntime.FeatureRuntime),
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

/** Calls a plugin tool on `url`'s `/mcp`, by default the local host's, as its caller would. */
const callTool = (localId: string, authorization: string, args: object, url = "") => {
  const name = `t3_p_example__load_${localId}`;
  return HttpClient.HttpClient.pipe(
    Effect.flatMap((http) =>
      http.post(`${url}/mcp`, {
        headers: {
          authorization,
          accept: "application/json, text/event-stream",
          "mcp-method": "tools/call",
          "mcp-name": name,
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name,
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
};
const answer = (value: unknown) => ({ result: { structuredContent: { value } } });
const failed = { result: { isError: true } };

const linksOff = {
  organization: "Example",
  lockedSettings: [],
  limits: { linkedEnvironments: false },
};

const pairHosts = Effect.fn("test.pairLoadHosts")(function* (
  options: {
    readonly release?: Release;
    readonly peerRelease?: Release;
    readonly peerPolicy?: typeof linksOff;
    readonly onLoad?: Effect.Effect<void>;
    readonly access?: AuthMcpClientAccess;
  } = {},
) {
  const peerLifetime = yield* Scope.fork(yield* Effect.scope);
  const peerHost = yield* runtimeFor(
    remote,
    options.peerRelease,
    options.onLoad ? { onLoad: options.onLoad } : {},
  );
  const peer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((http) =>
      servePeer(remote, registrations(peerHost), Layer.empty, options.peerPolicy).pipe(
        Effect.provideContext(http),
      ),
    ),
    Scope.provide(peerLifetime),
  );
  const host = yield* runtimeFor(local, options.release);
  const services = yield* Layer.build(
    Layer.merge(
      PeerForwarding.layer,
      Layer.effect(McpSessionRegistry.McpSessionRegistry, McpSessionRegistry.__testing.make()),
    ).pipe(
      Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, host.threads)),
      Layer.provideMerge(layerLinkingEnvironment(local)),
    ),
  );
  yield* linkTo(Context.get(services, PeerLinks.PeerLinks), peer, options.access ?? "read-only");
  yield* HttpRouter.serve(McpHttpServer.layerMcpTransport(registrations(host)), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(Layer.provide(Layer.succeedContext(services)), Layer.build);
  const { config } = yield* Context.get(services, McpSessionRegistry.McpSessionRegistry).issue({
    threadId: thread.id,
    providerInstanceId: thread.providerInstanceId,
  });
  return {
    peer,
    peerLifetime,
    sql: Context.get(services, SqlClient.SqlClient),
    served: peerHost.served,
    peerTools: peerHost.runtime.tools,
    call: (localId: string, args: object) => callTool(localId, config.authorizationHeader, args),
    survey: (read?: typeof Read.Type) =>
      callTool("survey", config.authorizationHeader, { input: read ? { read } : {} }),
  };
});

it.live.each<{ readonly access: AuthMcpClientAccess }>([
  { access: "read-only" },
  { access: "approval-required" },
  { access: "full-access" },
])("reads its own copy on a linked machine without a thread over a $access link", ({ access }) =>
  Effect.gen(function* () {
    const { survey, call, served, peer } = yield* pairHosts({ access });
    const value = {
      scope: "environment",
      load: {
        sampledAt: 1,
        cpuUtilization: 0.25,
        cpuCount: 112,
        availableMemoryBytes: 3_000,
        totalMemoryBytes: 4_000,
        diskFreeBytes: 500,
        diskTotalBytes: 900,
        pressure: { memory: "none", cpu: "severe", io: "unknown", disk: "none" },
      },
    };
    const read = yield* survey({ toolId: "load" });
    expect(read).toMatchObject(answer({ value }));
    expect(JSON.stringify(read)).not.toContain("mount");
    // An agent can name the machine itself, also without a thread.
    expect(yield* call("load", { environmentId: remote.environmentId, input: {} })).toMatchObject(
      answer(value),
    );
    const [session] = yield* peer.linkedSessions;
    const incoming = {
      sessionId: session!.sessionId,
      hasInvocation: false,
      projectRecords: "refused",
    };
    expect(served).toEqual([incoming, incoming]);
    // A thread read still needs its thread, and reads it.
    expect(yield* survey({ toolId: "activity", threadId: remoteThread })).toMatchObject(
      answer({ value: { environmentId: remote.environmentId, threadId: remoteThread } }),
    );
    for (const misused of [
      { toolId: "activity" },
      { toolId: "load", threadId: remoteThread },
      { toolId: "survey" },
    ])
      expect(yield* survey(misused)).toMatchObject(
        answer({ reason: "unavailable", peerFailure: null }),
      );
    expect(served).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("lists each link's status and this machine's own name", () =>
  Effect.gen(function* () {
    const { survey, sql, peerLifetime } = yield* pairHosts({ access: "auto" });
    const peer = { environmentId: remote.environmentId, label: "Peer", access: "auto" };
    const listed = (status: string) =>
      answer({
        environment: { environmentId: local.environmentId, label: "Studio" },
        peers: [{ ...peer, status }],
        cpuCount: 8,
      });
    expect(yield* survey()).toMatchObject(listed("reachable"));
    yield* Scope.close(peerLifetime, Exit.void);
    expect(yield* survey()).toMatchObject(listed("unreachable"));
    expect(yield* survey({ toolId: "load" })).toMatchObject(
      answer({ reason: "unavailable", peerFailure: "unreachable" }),
    );
    yield* sql`UPDATE peer_environment_links SET expires_at = '2020-01-01T00:00:00.000Z'`;
    expect(yield* survey()).toMatchObject(listed("expired"));
    expect(yield* survey({ toolId: "load" })).toMatchObject(
      answer({ reason: "unavailable", peerFailure: "expired" }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live.each([
  { label: "has the plugin off", options: { peerRelease: { enabled: false } }, is: "not-enabled" },
  {
    label: "does not serve the tool to links",
    options: { peerRelease: { linkedEnvironments: false as const } },
    is: "not-enabled",
  },
  {
    label: "runs another release",
    options: { peerRelease: { releaseId: "load-2" } },
    is: "other-version",
  },
  { label: "turns links off by policy", options: { peerPolicy: linksOff }, is: "refused" },
  { label: "does not finish", options: { onLoad: Effect.never }, is: "timed-out" },
])("says why when the linked machine $label", ({ options, is }) =>
  Effect.gen(function* () {
    const { survey } = yield* pairHosts(options);
    expect(yield* survey({ toolId: "load" })).toMatchObject(
      answer({ reason: "unavailable", peerFailure: is }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("says that a thread is gone, and tells a revoked link nothing about plugins", () =>
  Effect.gen(function* () {
    const { survey, peer, served } = yield* pairHosts();
    expect(yield* survey({ toolId: "activity", threadId: "thread:gone" })).toMatchObject(
      answer({ reason: "unavailable", peerFailure: "thread-not-found" }),
    );
    const [session] = yield* peer.linkedSessions;
    yield* peer.auth.revokeSession(session!.sessionId);
    // Revoked, so an absent plugin and a present one look the same.
    for (const read of [{ toolId: "load" }, { toolId: "activity", threadId: "thread:gone" }])
      expect(yield* survey(read)).toMatchObject(
        answer({ reason: "unavailable", peerFailure: "refused" }),
      );
    expect(served).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("withholds the answer when the link ends there during an environment read", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const { survey, peer, served } = yield* pairHosts({
      onLoad: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume))),
    });
    const reading = yield* Effect.forkChild(survey({ toolId: "load" }));
    yield* Deferred.await(started);
    const [session] = yield* peer.linkedSessions;
    yield* peer.auth.revokeSession(session!.sessionId);
    yield* Deferred.succeed(resume, undefined);
    expect(yield* Fiber.join(reading)).toMatchObject(
      answer({ reason: "unavailable", peerFailure: "refused" }),
    );
    expect(served).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("gives a link's own credential only the agreed read on that machine", () =>
  Effect.gen(function* () {
    const { survey, peer, peerTools, served } = yield* pairHosts({ access: "full-access" });
    expect(yield* survey({ toolId: "load" })).toMatchObject({ result: {} });
    expect(served).toHaveLength(1);
    const bearer = (yield* Ref.get(peer.bearers)).at(-1)!;
    const direct = (localId: string, args: object) =>
      callTool(localId, bearer, args, peer.url).pipe(Effect.provide(FetchHttpClient.layer));
    const named = { environmentId: remote.environmentId, input: {} };
    expect(yield* direct("load", named)).toMatchObject(failed);
    expect(yield* direct("load", { input: {} })).toMatchObject(failed);
    expect(yield* direct("load", { ...named, peerOperation: "guess" })).toMatchObject(failed);
    // A further machine: the call stops here.
    expect(yield* direct("load", { ...named, environmentId: "environment:third" })).toMatchObject(
      failed,
    );
    expect(peerTools.map(({ name }) => name)).toContain("t3_p_example__load_survey");
    expect(yield* direct("survey", { input: {} })).toMatchObject({
      error: { message: "Tool 't3_p_example__load_survey' not found" },
    });
    expect(served).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("still serves thread reads to a plugin that declares none of the hooks", () =>
  Effect.gen(function* () {
    const plain = { plain: true } as const;
    const { survey } = yield* pairHosts({ release: plain, peerRelease: plain });
    expect(yield* survey()).toMatchObject(
      answer({ peers: [{ label: remote.label }], cpuCount: "absent" }),
    );
    expect(yield* survey({ toolId: "activity", threadId: remoteThread })).toMatchObject(
      answer({ value: { environmentId: remote.environmentId, threadId: remoteThread } }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("runs on a host that supplies none of the hooks", () =>
  Effect.gen(function* () {
    const host = yield* runtimeFor(local, {}, { withoutServices: true });
    const services = yield* Layer.build(
      Layer.effect(McpSessionRegistry.McpSessionRegistry, McpSessionRegistry.__testing.make()).pipe(
        Layer.provideMerge(layerLinkingEnvironment(local)),
      ),
    );
    yield* HttpRouter.serve(McpHttpServer.layerMcpTransport(registrations(host)), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provide(Layer.succeedContext(services)), Layer.build);
    const { config } = yield* Context.get(services, McpSessionRegistry.McpSessionRegistry).issue({
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
    });
    const call = (input: object) => callTool("survey", config.authorizationHeader, { input });
    expect(yield* call({})).toMatchObject(
      answer({ environment: "absent", peers: "absent", cpuCount: "absent" }),
    );
    expect(yield* call({ read: { toolId: "load" } })).toMatchObject(answer({ readPeer: "absent" }));
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
