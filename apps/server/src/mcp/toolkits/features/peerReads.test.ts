import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  OrchestratorMcpFailure,
  PluginOperationJson,
  RunId,
  EnvironmentId,
  EventId,
  ProviderInstanceId,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import { FeatureInvocation, implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { McpSchema, McpServer } from "effect/ai";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeMcpTestBaseLayer } from "../../../../testkit/McpToolkitSupport.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import { descriptorOf } from "../../../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as DomainCommit from "../../../plugins/DomainCommit.ts";
import * as DomainRegistry from "../../../plugins/DomainRegistry.ts";
import * as DomainStore from "../../../plugins/DomainStore.ts";
import * as FeatureRuntime from "../../../plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../../../plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../../../plugins/TaskRegistry.ts";
import { toolName } from "../../../plugins/featureToolNames.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";

const here = descriptorOf("feature-host-a", "Host A");
const there = descriptorOf("feature-host-b", "Host B");
const hereThread = liveThreadShell(ThreadId.make("thread:here"));
const thereThread = { ...hereThread, title: "Remote" };
const hereScope: McpInvocationContext.McpInvocationScope = {
  environmentId: here.environmentId,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "provider:here",
  linkedEnvironments: true,
  thread: {
    threadId: hereThread.id,
    providerSessionId: "provider:here",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
};
const thereScope: McpInvocationContext.McpInvocationScope = {
  ...hereScope,
  environmentId: there.environmentId,
  requestNamespace: "client:link",
  thread: undefined,
  client: { sessionId: "client:link", label: "Host A", access: "read-only", linked: true },
};
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "feature-peer-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "feature-peer-test", version: "1" },
  },
  getClient: Effect.die("Unexpected client request"),
});

const pluginId = "example/usage";
const read = defineFeatureOperation({
  localId: "activity",
  scope: "thread",
  access: "read",
  version: "1",
  input: Schema.Struct({}),
  output: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    count: Schema.Int,
    revision: Schema.Int,
    coverage: Schema.String,
  }),
  error: Schema.Never,
});
const compare = defineFeatureOperation({
  ...read,
  localId: "compare",
  output: PluginOperationJson,
});
const activity = {
  localId: "thread-activity",
  operationId: read.localId,
  title: "Read activity",
  description: "Report counts for this thread.",
  access: "read",
  linkedEnvironments: true,
} as const;
const summary = {
  localId: "summary",
  operationId: compare.localId,
  title: "Compare counts",
  description: "Compare thread counts.",
  access: "read",
} as const;
const target: Parameters<NonNullable<FeatureInvocation["Service"]["readPeer"]>>[0] = {
  environmentId: there.environmentId,
  threadId: thereThread.id,
  toolId: activity.localId,
  input: {},
};
const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ value: PluginOperationJson })),
);

const fixture = (
  options: {
    denyOrigin?: boolean;
    version?: string;
    operationId?: string;
    optOut?: boolean;
    pause?: boolean;
    otherPlugin?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const epoch = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const state = {
      source: hereThread,
      remote: thereThread,
      linked: true,
      linkedAt: epoch,
      refused: false,
      retained: undefined as FeatureInvocation["Service"] | undefined,
      target,
    };
    const reads: Array<{ host: EnvironmentId; peers: boolean; session: string }> = [];
    const buildRuntime = (host: ExecutionEnvironmentDescriptor) => {
      const remote = host === there;
      const definition = {
        ...read,
        localId: remote ? (options.operationId ?? read.localId) : read.localId,
        version: remote ? (options.version ?? read.version) : read.version,
      };
      const selected: FeaturePluginRelease = {
        format: 6,
        pluginId: remote && options.otherPlugin ? "example/other" : pluginId,
        releaseId: remote ? "release-there" : "release-here",
        hostApiVersion: FEATURE_PLUGIN_API_VERSION,
        effectVersion: effectPackageJson.version,
        reactVersion: "19.2.4",
        operations: [definition, compare],
        contributions: [],
        artifacts: {
          node: { entry: "https://example.invalid/usage/mf-manifest.json", expose: "./feature" },
        },
        tools: [
          remote && options.optOut
            ? { ...summary, localId: activity.localId, operationId: definition.localId }
            : { ...activity, operationId: definition.localId },
          summary,
        ],
      };
      const handlers = [
        implementFeatureOperation(definition, () =>
          Effect.gen(function* () {
            const invocation = yield* FeatureInvocation;
            const context = yield* invocation.readThreadContext;
            reads.push({
              host: context.environmentId,
              peers: !!(invocation.readPeer || invocation.listPeers),
              session: invocation.principal.sessionId,
            });
            if (options.pause) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(resume).pipe(
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              );
            }
            return {
              environmentId: context.environmentId,
              threadId: context.threadId,
              count: context.threadTitle === "Remote" ? 7 : 1,
              revision: 3,
              coverage: "complete",
            };
          }),
        ),
        implementFeatureOperation(compare, () =>
          Effect.gen(function* () {
            const invocation = yield* FeatureInvocation;
            state.retained = invocation;
            if (
              Option.isSome(yield* Effect.serviceOption(PeerForwarding.PeerForwarding)) ||
              Option.isSome(yield* Effect.serviceOption(PeerLinks.PeerLinks)) ||
              Option.isSome(yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext))
            )
              return "unexpected host access";
            if (!invocation.listPeers || !invocation.readPeer) return "no peer access";
            const peers = yield* invocation.listPeers();
            const value = yield* invocation.readPeer(state.target);
            return { peers, value };
          }),
        ),
      ];
      const shell = remote ? thereThread : hereThread;
      const base = makeMcpTestBaseLayer({ environmentDescriptor: host }).pipe(
        Layer.tap((context) => {
          const at = DateTime.formatIso(shell.createdAt);
          return Context.get(context, ProjectStore.ProjectStoreV2).apply({
            aggregateKind: "project",
            aggregateId: shell.projectId,
            occurredAt: at,
            sequence: 1,
            eventId: EventId.make("event:project:created"),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: shell.projectId,
              title: host.label,
              workspaceRoot: "/unused/test",
              defaultModelSelection: null,
              scripts: [],
              createdAt: at,
              updatedAt: DateTime.formatIso(shell.updatedAt),
            },
          });
        }),
      );
      return Layer.build(
        Layer.merge(
          DomainCommit.layer,
          FeatureRuntime.layerFromSelectionWithDomains(
            { format: 1, plugins: [{ enabled: true, release: selected }] },
            () =>
              Promise.resolve({
                featurePlugin: { ...selected, target: "node", activate: Effect.succeed(handlers) },
              }),
          ),
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(host.environmentId),
              }),
              Layer.effect(
                ProjectionStore.ProjectionStoreV2,
                Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
                  ...store,
                  findThread: (id) =>
                    Effect.sync(() =>
                      id === shell.id
                        ? idleThreadProjection(remote ? state.remote : state.source).thread
                        : null,
                    ),
                })),
              ),
              FeatureStateStore.layer,
              DomainStore.layer,
              DomainRegistry.layer,
              TaskRegistry.layer,
              SecureRandom.layerWebCrypto,
            ),
          ),
          Layer.provideMerge(base),
        ),
      ).pipe(
        Effect.map((context) => ({
          runtime: Context.get(context, FeatureRuntime.FeatureRuntime),
          services: Layer.succeedContext(
            Context.pick(
              DomainCommit.DomainCommit,
              ThreadManagement.ThreadManagementService,
            )(context),
          ),
          threads: Context.get(context, ThreadManagement.ThreadManagementService),
          links: Context.get(context, PeerLinks.PeerLinks),
        })),
      );
    };

    const register = (runtime: FeatureRuntime.FeatureRuntime["Service"]) =>
      McpHttpServer.layerFeatureToolkit.pipe(
        McpHttpServer.withFeatureRuntime,
        Layer.provide(Layer.succeed(FeatureRuntime.FeatureRuntime, runtime)),
        Layer.provide(SecureRandom.layerWebCrypto),

        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      );
    const call = (
      server: McpServer.McpServer["Service"],
      scope: McpInvocationContext.McpInvocationScope,
      name: string,
      args: Record<string, unknown>,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
    const parent = yield* Effect.scope;
    const remoteLifetime = yield* Scope.fork(parent);
    const localLifetime = yield* Scope.fork(parent);
    const remoteHost = yield* buildRuntime(there).pipe(Scope.provide(remoteLifetime));
    const remote = yield* Layer.build(
      register(remoteHost.runtime).pipe(Layer.provide(remoteHost.services)),
    );
    const remoteServer = Context.get(remote, McpServer.McpServer);
    const denied = new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Access refused.",
    });
    const client = Layer.succeed(PeerMcpClient.PeerMcpClient, {
      call: (input) =>
        Effect.gen(function* () {
          if (input.environmentId !== there.environmentId) return yield* denied;
          const response = yield* call(
            remoteServer,
            state.refused ? { ...thereScope, capabilities: new Set() } : thereScope,
            input.tool,
            input.arguments,
          ).pipe(
            Effect.provideService(FeatureRuntime.FeatureRuntime, remoteHost.runtime),
            Effect.mapError(() => denied),
          );
          if (response.isError) return yield* denied;
          const success = Schema.fromJsonString(input.success);
          return yield* Schema.decodeEffect(success)(textOf(response)).pipe(
            Effect.mapError(() => denied),
          );
        }),
    });
    const link = {
      environmentId: there.environmentId,
      label: there.label,
      urls: ["https://there.invalid"],
      access: "read-only" as const,
      expiresAt: DateTime.add(epoch, { years: 20 }),
      lastReachedAt: null,
      lastError: null,
    };
    const localHost = yield* buildRuntime(here).pipe(Scope.provide(localLifetime));
    const links = Layer.succeed(PeerLinks.PeerLinks, {
      ...localHost.links,
      disabled: options.denyOrigin ? "Disabled by policy" : undefined,
      names: Effect.sync(() => (state.linked ? [link] : [])),
      get: (id) =>
        Effect.sync(() =>
          state.linked && id === there.environmentId
            ? Option.some({ ...link, linkedAt: state.linkedAt })
            : Option.none(),
        ),
    });
    const threads = Layer.succeed(ThreadManagement.ThreadManagementService, {
      ...localHost.threads,
      getThreadShell: (id) => Effect.sync(() => (id === hereThread.id ? state.source : null)),
    });
    const forwarding = PeerForwarding.layer.pipe(
      Layer.provide(Layer.mergeAll(client, Digest.layerWebCrypto, threads, links)),
    );
    const host = yield* Layer.build(
      register(localHost.runtime).pipe(
        Layer.provide(Layer.mergeAll(forwarding, links, threads)),
        Layer.provide(localHost.services),
      ),
    );
    const run = (scope = hereScope) =>
      call(Context.get(host, McpServer.McpServer), scope, toolName(pluginId, summary.localId), {
        threadId: hereThread.id,
        input: {},
      });
    const direct = () =>
      call(
        Context.get(host, McpServer.McpServer),
        hereScope,
        toolName(pluginId, activity.localId),
        {
          environmentId: there.environmentId,
          threadId: thereThread.id,
          input: {},
        },
      );
    return {
      run,
      direct,
      reads,
      state,
      started,
      resume,
      interrupted,
      localLifetime,
      remoteLifetime,
    };
  });

it.effect("reads the opted-in operation there even when the project and thread IDs collide", () =>
  Effect.gen(function* () {
    const { run, state, reads } = yield* fixture();
    const result = yield* run();
    expect(decode(textOf(result)).value).toEqual({
      peers: [{ environmentId: there.environmentId, label: there.label }],
      value: {
        environmentId: there.environmentId,
        threadId: thereThread.id,
        count: 7,
        revision: 3,
        coverage: "complete",
      },
    });
    const retained = state.retained!;
    const stale = yield* retained.readPeer!(target).pipe(
      Effect.provideService(FeatureInvocation, retained),
      Effect.flip,
    );
    expect(stale.reason).toBe("unavailable");
    expect((yield* state.retained!.listPeers!().pipe(Effect.flip)).reason).toBe("unavailable");
    expect(reads).toEqual([
      { host: there.environmentId, peers: false, session: thereScope.client!.sessionId },
    ]);
  }),
);

it.effect("withholds the methods from a stale, linked or unrelated thread", () =>
  Effect.gen(function* () {
    const { run, state, reads } = yield* fixture();
    state.source = { ...hereThread, activeRunId: null };
    expect(decode(textOf(yield* run())).value).toBe("no peer access");
    state.source = {
      ...hereThread,
      linkOrigin: { sessionId: "link", label: "Other", access: "full-access" },
    };
    expect(decode(textOf(yield* run())).value).toBe("no peer access");
    state.source = hereThread;
    const other = {
      ...hereScope,
      thread: { ...hereScope.thread!, threadId: ThreadId.make("other") },
    };
    expect(decode(textOf(yield* run(other))).value).toBe("no peer access");
    const outside = {
      ...thereScope,
      environmentId: here.environmentId,
      client: { ...thereScope.client!, linked: false },
    };
    expect(decode(textOf(yield* run(outside))).value).toBe("no peer access");
    const denied = yield* fixture({ denyOrigin: true });
    expect(decode(textOf(yield* denied.run())).value).toBe("no peer access");
    expect(denied.reads).toEqual([]);
    expect(reads).toEqual([]);
  }),
);

it.effect("refuses local, missing, unapproved and revoked targets without a local fallback", () =>
  Effect.gen(function* () {
    const { run, state, reads, remoteLifetime } = yield* fixture();
    for (const request of [
      { ...target, environmentId: here.environmentId },
      { ...target, threadId: ThreadId.make("missing") },
      { ...target, threadId: "" },
      { ...target, environmentId: "" },
      { ...target, input: { excess: "x".repeat(65536) } },
      { ...target, toolId: summary.localId },
      { ...target, toolId: "t3_thread_read" },
      { ...target, pluginId: "example/other" },
    ]) {
      state.target = request;
      expect((yield* run()).isError).toBe(true);
    }
    state.target = target;
    state.linked = false;
    expect((yield* run()).isError).toBe(true);
    state.linked = true;
    state.refused = true;
    expect((yield* run()).isError).toBe(true);
    state.refused = false;
    yield* Scope.close(remoteLifetime, Exit.void);
    expect((yield* run()).isError).toBe(true);
    expect(reads).toEqual([]);
  }),
);

it.effect.each([
  { version: "2" },
  { operationId: "different" },
  { optOut: true },
  { otherPlugin: true },
])("refuses an incompatible peer before executing its read %j", (options) =>
  Effect.gen(function* () {
    const { run, reads } = yield* fixture(options);
    expect((yield* run()).isError).toBe(true);
    expect(reads).toEqual([]);
  }),
);

it.effect("reads the opted-in operation there through a direct linked call", () =>
  Effect.gen(function* () {
    const { direct, reads } = yield* fixture();
    const result = yield* direct();
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(decode(textOf(result)).value).toEqual({
      environmentId: there.environmentId,
      threadId: thereThread.id,
      count: 7,
      revision: 3,
      coverage: "complete",
    });
    expect(reads).toEqual([
      { host: there.environmentId, peers: false, session: thereScope.client!.sessionId },
    ]);
  }),
);

it.effect.each([
  { version: "2" },
  { operationId: "different" },
  { optOut: true },
  { otherPlugin: true },
])("refuses a direct linked call to an incompatible peer before executing its read %j", (options) =>
  Effect.gen(function* () {
    const { direct, reads } = yield* fixture(options);
    expect((yield* direct()).isError).toBe(true);
    expect(reads).toEqual([]);
  }),
);

it.effect("does not lend an active invocation's methods to a concurrent caller", () =>
  Effect.gen(function* () {
    const test = yield* fixture({ pause: true });
    const fiber = yield* Effect.forkChild(test.run());
    yield* Deferred.await(test.started);
    const borrowed = yield* test.state.retained!.listPeers!().pipe(Effect.flip);
    expect(borrowed.reason).toBe("unavailable");
    yield* Deferred.succeed(test.resume, undefined);
    expect((yield* Fiber.join(fiber)).isError).not.toBe(true);
  }),
);

it.effect.each(["caller", "remote", "link", "re-paired link"])(
  "drops a late result after losing the %s",
  (change) =>
    Effect.gen(function* () {
      const test = yield* fixture({ pause: true });
      const fiber = yield* Effect.forkChild(test.run());
      yield* Deferred.await(test.started);
      if (change === "caller")
        test.state.source = { ...hereThread, activeRunId: RunId.make("new-run") };
      if (change === "remote")
        test.state.remote = { ...thereThread, deletedAt: DateTime.makeUnsafe(0) };
      if (change === "link") test.state.linked = false;
      if (change === "re-paired link")
        test.state.linkedAt = DateTime.add(test.state.linkedAt, { seconds: 1 });
      yield* Deferred.succeed(test.resume, undefined);
      expect((yield* Fiber.join(fiber)).isError).toBe(true);
    }),
);

it.effect.each(["cancel", "deadline", "unload"])("interrupts a pending read on %s", (end) =>
  Effect.gen(function* () {
    const test = yield* fixture({ pause: true });
    const fiber = yield* Effect.forkChild(test.run());
    yield* Deferred.await(test.started);
    if (end === "cancel") yield* Fiber.interrupt(fiber);
    if (end === "deadline") {
      yield* TestClock.adjust(PLUGIN_OPERATION_DEFAULT_DEADLINE_MS);
      expect(textOf(yield* Fiber.join(fiber))).toContain("deadline");
    }
    if (end === "unload") yield* Scope.close(test.localLifetime, Exit.void);
    yield* Deferred.await(test.interrupted);
    expect((yield* test.state.retained!.listPeers!().pipe(Effect.flip)).reason).toBe("unavailable");
  }),
);
