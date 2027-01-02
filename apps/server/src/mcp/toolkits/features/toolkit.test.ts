import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  type EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PluginOperationError,
  PluginOperationJson,
} from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { FeatureInvocation } from "@t3tools/plugin-api/feature-server";
import { expect, it } from "effect-rstest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import { descriptorOf } from "../../../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import { featureToolName as nameOf } from "../../../plugins/canonicalIdentity.ts";
import * as DomainCommit from "../../../plugins/DomainCommit.ts";
import { stableId } from "../../../plugins/DomainPlanner.ts";
import * as FeatureRuntime from "../../../plugins/FeatureRuntime.ts";
import type { FeatureToolBinding, ToolDispatch } from "../../../plugins/FeatureToolDispatch.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

import { layerCommits } from "./host.testkit.ts";

// Synthetic endpoints: each host serves the real feature toolkit and McpToolAccess routing over a
// stand-in ToolDispatch; hosts reach each other through the real PeerForwarding.

const here = descriptorOf("feature-host-a", "Host A");
const there = descriptorOf("feature-host-b", "Host B");
const beyond = descriptorOf("feature-host-c", "Host C");
// Colliding IDs: both hosts name the same project and thread.
const hereThread = liveThreadShell(ThreadId.make("thread:shared"));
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
const linkScope = (environmentId: EnvironmentId): McpInvocationContext.McpInvocationScope => ({
  ...hereScope,
  environmentId,
  requestNamespace: "client:link",
  thread: undefined,
  client: { sessionId: "client:link", label: "Host A", access: "read-only", linked: true },
});
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "feature-toolkit-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "feature-toolkit-test", version: "1" },
  },
  getClient: Effect.die("Unexpected client request"),
});

const pluginId = "example/usage";
const releaseId = "usage-1";
const operation = stableId(pluginId, releaseId, "1", "thread-activity", "activity", "1");
const activityName = nameOf(pluginId, "thread-activity");
const summaryName = nameOf(pluginId, "summary");
const noteName = nameOf(pluginId, "note");
const previewName = nameOf(pluginId, "preview");
const target = {
  environmentId: there.environmentId,
  threadId: hereThread.id,
  toolId: "thread-activity",
  input: {},
};
const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
const decodeRead = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ value: PluginOperationJson })),
);
const valueOf = (result: McpSchema.CallToolResult) => decodeRead(textOf(result)).value;

interface Options {
  readonly releaseId?: string;
  readonly hostApiVersion?: string;
  readonly version?: string;
  readonly operationId?: string;
  readonly optOut?: boolean;
  readonly otherPlugin?: boolean;
  readonly pause?: boolean;
  readonly linksDisabled?: boolean;
  readonly withoutCommits?: boolean;
  readonly graph?: boolean;
}

interface Invocation {
  readonly host: EnvironmentId;
  readonly tool: string;
  readonly peer: "incoming" | "outgoing" | undefined;
  readonly session: string;
  readonly scopes: ReadonlyArray<string>;
}

const fixture = (options: Options = {}) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const dropped = yield* Deferred.make<void>();
    const epoch = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const state = {
      source: hereThread,
      linked: true,
      pairingId: "initial",
      expiresAt: DateTime.add(epoch, { years: 20 }),
      refused: false,
      disconnected: false,
      current: true,
      target: target as unknown,
      retained: undefined as
        | Required<Pick<FeatureInvocation["Service"], "listPeers" | "readPeer">>
        | undefined,
      commands: [] as Array<{ readonly input: unknown; readonly scopes: ReadonlyArray<string> }>,
    };
    const invocations: Array<Invocation> = [];

    const bindingsFor = (host: ExecutionEnvironmentDescriptor): Array<FeatureToolBinding> => {
      const remote = host !== here;
      const plugin = remote && options.otherPlugin ? "example/other" : pluginId;
      const base = {
        pluginId: plugin,
        releaseId: remote ? (options.releaseId ?? releaseId) : releaseId,
        hostApiVersion: remote ? (options.hostApiVersion ?? "1") : "1",
        generation: remote ? "generation-there" : "generation-here",
        scope: "thread" as const,
        input: Schema.Struct({}) as unknown as Schema.Codec<unknown, unknown>,
        output: PluginOperationJson as unknown as Schema.Codec<unknown, unknown>,
        isCurrent: () => state.current,
      };
      return [
        ...(options.graph
          ? [
              {
                ...base,
                name: nameOf(plugin, "graph-search"),
                version: "1",
                declaration: {
                  localId: "graph-search",
                  operationId: "code-query",
                  title: "Graph",
                  description: "Query the graph.",
                  access: "read" as const,
                },
              },
            ]
          : []),
        {
          ...base,
          name: nameOf(plugin, "thread-activity"),
          version: remote ? (options.version ?? "1") : "1",
          declaration:
            remote && options.optOut
              ? {
                  localId: "thread-activity",
                  operationId: "activity",
                  title: "Read activity",
                  description: "Report counts for this thread.",
                  access: "read",
                }
              : {
                  localId: "thread-activity",
                  operationId: remote ? (options.operationId ?? "activity") : "activity",
                  title: "Read activity",
                  description: "Report counts for this thread.",
                  access: "read",
                  linkedEnvironments: true,
                },
        },
        {
          ...base,
          name: nameOf(plugin, "summary"),
          version: "1",
          declaration: {
            localId: "summary",
            operationId: "compare",
            title: "Compare counts",
            description: "Compare thread counts.",
            access: "read",
          },
        },
        {
          ...base,
          name: nameOf(plugin, "note"),
          version: "1",
          declaration: {
            localId: "note",
            title: "Write note",
            description: "Record a note.",
            access: "command",
            domainId: "notes",
            commandId: "write",
            commandVersion: "1",
            effects: "data",
          },
        },
        {
          ...base,
          name: nameOf(plugin, "preview"),
          version: "1",
          declaration: {
            localId: "preview",
            operationId: "observe",
            title: "Observe preview",
            description: "Observe a preview.",
            access: "read",
            resultMedia: "preview-observation",
          },
        },
      ];
    };

    const dispatchFor = (host: ExecutionEnvironmentDescriptor): ToolDispatch => {
      const tools = bindingsFor(host);
      return {
        tools,
        invokeTool: (input, principal) =>
          Effect.gen(function* () {
            const failure = (code: PluginOperationError["code"]) =>
              new PluginOperationError({ requestId: input.requestId, code, retryable: false });
            const tool = tools.find((entry) => entry.name === input.name);
            if (!tool?.isCurrent()) return yield* failure("unavailable");
            if (input.environmentId !== host.environmentId) return yield* failure("invalid-scope");
            if (
              tool.declaration.access !== "read" ||
              (input.peer?.mode === "incoming" && tool.declaration.linkedEnvironments !== true)
            )
              return yield* failure("forbidden");
            invocations.push({
              host: host.environmentId,
              tool: tool.declaration.localId,
              peer: input.peer?.mode,
              session: principal.sessionId,
              scopes: principal.scopes,
            });
            if (tool.declaration.localId === "thread-activity") {
              if (options.pause && host !== here) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(resume).pipe(
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                );
              }
              return {
                requestId: input.requestId,
                value: { environmentId: host.environmentId, threadId: input.threadId!, count: 7 },
              };
            }
            const peer = input.peer;
            if (peer?.mode !== "outgoing")
              return { requestId: input.requestId, value: "no peer access" };
            state.retained = peer.reads;
            const peers = yield* peer.reads
              .listPeers()
              .pipe(Effect.mapError(() => failure("unavailable")));
            const value = yield* peer.reads
              .readPeer(state.target as Parameters<typeof peer.reads.readPeer>[0])
              .pipe(Effect.mapError(() => failure("unavailable")));
            return { requestId: input.requestId, value: { peers, value } };
          }),
        invokeCommandTool: (input, principal) =>
          Effect.gen(function* () {
            yield* DomainCommit.DomainCommit;
            state.commands.push({ input: input.input, scopes: principal.scopes });
            return {
              requestId: input.requestId,
              commandId: input.commandId,
              value: { ok: true },
              revision: 1,
              replayed: false,
            };
          }),
      };
    };

    const empty = yield* FeatureRuntime.FeatureRuntime.pipe(
      Effect.provide(FeatureRuntime.layerEmpty),
    );
    const register = (dispatch: ToolDispatch) =>
      McpHttpServer.layerFeatureToolkit.pipe(
        Layer.provide(Layer.succeed(FeatureRuntime.FeatureRuntime, { ...empty, ...dispatch })),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      );
    const call = (
      server: McpServer.McpServer["Service"],
      scope: McpInvocationContext.McpInvocationScope,
      name: string,
      args: Record<string, unknown>,
    ) =>
      server.callTool({ name, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        // The request must use the receiving server's services, even for an in-process hop.
        Effect.updateContext<never, never>(
          Context.omit(
            ThreadManagement.ThreadManagementService,
            PeerLinks.PeerLinks,
            PeerForwarding.PeerForwarding,
          ),
        ),
        // Hidden or invalid calls are protocol errors; report them as failed results here.
        Effect.catch((error) =>
          Effect.succeed(
            new McpSchema.CallToolResult({
              isError: true,
              content: [{ type: "text", text: error.message }],
            }),
          ),
        ),
      );

    const remote = yield* Layer.build(register(dispatchFor(there)));
    const remoteServer = Context.get(remote, McpServer.McpServer);
    const denied = new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Access refused.",
    });
    const forwarded: Array<{ environmentId: EnvironmentId; arguments: Record<string, unknown> }> =
      [];
    const client = Layer.succeed(PeerMcpClient.PeerMcpClient, {
      call: (input) =>
        Effect.gen(function* () {
          expect(input.sender).toBeUndefined();
          forwarded.push({ environmentId: input.environmentId, arguments: input.arguments });
          if (input.environmentId !== there.environmentId || state.disconnected)
            return yield* denied;
          const scope = linkScope(there.environmentId);
          // The transport can drop while a call is in flight.
          const response = yield* call(
            remoteServer,
            state.refused ? { ...scope, capabilities: new Set() } : scope,
            input.tool,
            input.arguments,
          ).pipe(
            Effect.raceFirst(Deferred.await(dropped).pipe(Effect.andThen(Effect.fail(denied)))),
          );
          if (response.isError) return yield* denied;
          const success = input.success;
          return yield* Schema.decodeEffect(success)(response.structuredContent).pipe(
            Effect.mapError(() => denied),
          );
        }),
    });
    const link = {
      environmentId: there.environmentId,
      label: there.label,
      urls: ["https://there.invalid"],
      access: "read-only" as const,
      status: "reachable" as const,
      linkedAt: epoch,
      lastReachedAt: null,
      lastError: null,
    };
    const links = Layer.succeed(PeerLinks.PeerLinks, {
      ...(yield* PeerLinks.PeerLinks),
      disabled: options.linksDisabled ? "Disabled by policy" : undefined,
      list: Effect.sync(() =>
        state.linked
          ? [
              { ...link, expiresAt: state.expiresAt },
              {
                ...link,
                expiresAt: state.expiresAt,
                environmentId: here.environmentId,
                label: "Self",
              },
            ]
          : [],
      ),
      currentPairing: (id) =>
        Effect.map(DateTime.now, (now) =>
          state.linked && id === there.environmentId && DateTime.isGreaterThan(state.expiresAt, now)
            ? state.pairingId
            : undefined,
        ),
    });
    const threads = Layer.succeed(ThreadManagement.ThreadManagementService, {
      ...(yield* ThreadManagement.ThreadManagementService),
      getThreadShell: (id) => Effect.sync(() => (id === hereThread.id ? state.source : null)),
    });
    const forwarding = PeerForwarding.layer.pipe(
      Layer.provide(Layer.mergeAll(client, Digest.layerWebCrypto, threads, links)),
    );
    const host = yield* Layer.build(
      register(dispatchFor(here)).pipe(
        Layer.provide(
          options.withoutCommits
            ? Layer.mergeAll(forwarding, links, threads)
            : Layer.mergeAll(forwarding, links, threads, layerCommits(here)),
        ),
      ),
    );
    const hostServer = Context.get(host, McpServer.McpServer);
    const run = (scope = hereScope) =>
      call(hostServer, scope, summaryName, { threadId: hereThread.id, input: {} });
    const direct = (scope = hereScope, environmentId = there.environmentId) =>
      call(hostServer, scope, activityName, {
        environmentId,
        threadId: hereThread.id,
        input: {},
      });
    const visible = (
      server: McpServer.McpServer["Service"],
      scope: McpInvocationContext.McpInvocationScope,
    ) =>
      Effect.sync(() =>
        server.tools
          .filter(({ annotations }) => {
            const enabled = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
            return enabled === undefined || enabled(mcpClient.initializePayload);
          })
          .map(({ tool }) => tool.name)
          .toSorted(),
      ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
    return {
      run,
      direct,
      call,
      visible,
      hostServer,
      remoteServer,
      invocations,
      forwarded,
      state,
      started,
      resume,
      interrupted,
      dropped,
    };
  });

const remoteValue = { environmentId: there.environmentId, threadId: hereThread.id, count: 7 };
const remoteRead: Invocation = {
  host: there.environmentId,
  tool: "thread-activity",
  peer: "incoming",
  session: "client:link",
  scopes: [AuthOrchestrationReadScope],
};
const localSummary: Invocation = {
  host: here.environmentId,
  tool: "summary",
  peer: "outgoing",
  session: "provider:here",
  scopes: [AuthOrchestrationReadScope],
};

it.layer(
  McpToolkitSupport.makeMcpTestBaseLayer({
    name: "feature-toolkit",
    environmentDescriptor: here,
  }),
)("feature toolkit", (it) => {
  it.effect("serves declared tools only where they are current and opted in", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const local = yield* test.visible(test.hostServer, hereScope);
      expect(local).toEqual([activityName, noteName, summaryName].toSorted());
      expect(local).not.toContain(previewName);
      const linked = linkScope(there.environmentId);
      expect(yield* test.visible(test.remoteServer, linked)).toEqual([activityName]);
      expect(
        yield* test.visible(test.remoteServer, { ...linked, linkedEnvironments: false }),
      ).toEqual([]);
      test.state.current = false;
      expect(yield* test.visible(test.hostServer, hereScope)).toEqual([]);
    }),
  );

  it.effect("finds a plugin's tools by its public ID", () =>
    Effect.gen(function* () {
      const { hostServer } = yield* fixture();
      const exposure = McpToolExposure.make(
        () =>
          hostServer.tools.map(({ tool }) => ({
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
          })),
        () => Effect.void,
      );
      const found = yield* exposure.search("session", pluginId);
      expect(found.tools.map(({ name }) => name).toSorted()).toEqual(
        [activityName, noteName, summaryName].toSorted(),
      );
    }),
  );

  it.effect("only the selected graph provider leaves code-query to the native toolkit", () =>
    Effect.gen(function* () {
      for (const selected of [pluginId, "another/plugin"]) {
        const test = yield* fixture({ graph: true }).pipe(
          Effect.provideService(HostProcess.Environment, { T3CODE_PROJECT_CODE_PLUGIN: selected }),
        );
        const names = yield* test.visible(test.hostServer, hereScope);
        expect(names.includes(nameOf(pluginId, "graph-search"))).toBe(selected !== pluginId);
        expect(names).toContain(activityName);
      }
    }),
  );

  it.effect("registers nothing without a feature runtime or served tools", () =>
    Effect.gen(function* () {
      const empty = yield* Layer.build(
        McpHttpServer.layerFeatureToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        ),
      );
      expect(Context.get(empty, McpServer.McpServer).tools).toEqual([]);
      const withoutTools = yield* Layer.build(
        McpHttpServer.layerFeatureToolkit.pipe(
          Layer.provide(FeatureRuntime.layerEmpty),
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        ),
      );
      expect(Context.get(withoutTools, McpServer.McpServer).tools).toEqual([]);
    }),
  );

  it.effect("forwards an active caller's filesystem capability only to its own local read", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const scope = {
        ...hereScope,
        capabilities: new Set(["orchestration", "project-code"] as const),
      };
      const call = (threadId: ThreadId) =>
        test.call(test.hostServer, scope, activityName, { threadId, input: {} });
      expect(valueOf(yield* call(hereThread.id))).toEqual({
        environmentId: here.environmentId,
        threadId: hereThread.id,
        count: 7,
      });
      expect(test.invocations.at(-1)?.scopes).toEqual([
        AuthOrchestrationReadScope,
        AuthFilesystemReadScope,
      ]);
      yield* call(ThreadId.make("another-thread"));
      expect(test.invocations.at(-1)?.scopes).toEqual([AuthOrchestrationReadScope]);
      yield* test.direct(scope);
      expect(test.invocations.at(-1)).toEqual(remoteRead);
    }),
  );

  it.effect("lends one hop of linked reads to the calling turn, even when IDs collide", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const result = yield* test.run();
      expect(result.isError, textOf(result)).not.toBe(true);
      expect(valueOf(result)).toEqual({
        peers: [
          {
            environmentId: there.environmentId,
            label: there.label,
            status: "reachable",
            access: "read-only",
          },
        ],
        value: remoteValue,
      });
      // The destination ran it as an incoming read under the link's own session, without peer access.
      expect(test.invocations).toEqual([localSummary, remoteRead]);
      expect(test.forwarded).toHaveLength(1);
      expect(test.forwarded[0]!.arguments).toEqual({
        threadId: hereThread.id,
        environmentId: there.environmentId,
        input: {},
        peerOperation: operation,
      });
      // Methods kept past the call are dead.
      const retained = test.state.retained!;
      expect((yield* retained.listPeers().pipe(Effect.flip)).reason).toBe("unavailable");
      expect((yield* retained.readPeer(target).pipe(Effect.flip)).reason).toBe("unavailable");
      expect(test.forwarded).toHaveLength(1);
    }),
  );

  it.effect("withholds peer reads from stale, linked, unrelated and outside callers", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      test.state.source = { ...hereThread, activeRunId: null };
      expect(valueOf(yield* test.run())).toBe("no peer access");
      test.state.source = {
        ...hereThread,
        linkOrigin: { sessionId: "link", label: "Other", access: "full-access" },
      };
      expect(valueOf(yield* test.run())).toBe("no peer access");
      test.state.source = hereThread;
      const other = {
        ...hereScope,
        thread: { ...hereScope.thread!, threadId: ThreadId.make("other") },
      };
      expect(
        valueOf(
          yield* test.call(test.hostServer, other, summaryName, {
            threadId: hereThread.id,
            input: {},
          }),
        ),
      ).toBe("no peer access");
      const outside = {
        ...linkScope(here.environmentId),
        client: { sessionId: "client:cli", label: "CLI", access: "full-access" as const },
      };
      expect(valueOf(yield* test.run(outside))).toBe("no peer access");
      expect(valueOf(yield* test.run({ ...hereScope, linkedEnvironments: false }))).toBe(
        "no peer access",
      );
      const disabled = yield* fixture({ linksDisabled: true });
      expect(valueOf(yield* disabled.run())).toBe("no peer access");
      expect(disabled.forwarded).toEqual([]);
      expect(test.forwarded).toEqual([]);
    }),
  );

  it.effect("refuses local, missing, unopted and refused targets without a local fallback", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      for (const request of [
        { ...target, environmentId: here.environmentId },
        { ...target, environmentId: beyond.environmentId },
        { ...target, threadId: "" },
        { ...target, environmentId: "" },
        { ...target, toolId: "summary" },
        { ...target, toolId: "note" },
        { ...target, toolId: "preview" },
        { ...target, toolId: "t3_thread_read" },
        { ...target, pluginId: "example/other" },
      ]) {
        test.state.target = request;
        expect((yield* test.run()).isError, JSON.stringify(request)).toBe(true);
      }
      test.state.target = target;
      test.state.linked = false;
      expect((yield* test.run()).isError).toBe(true);
      test.state.linked = true;
      // The test clock starts at the epoch.
      test.state.expiresAt = DateTime.makeUnsafe(0);
      expect((yield* test.run()).isError).toBe(true);
      test.state.expiresAt = DateTime.makeUnsafe("2046-01-01T00:00:00.000Z");
      test.state.refused = true;
      expect((yield* test.run()).isError).toBe(true);
      test.state.refused = false;
      test.state.disconnected = true;
      expect((yield* test.run()).isError).toBe(true);
      expect(test.invocations.filter(({ tool }) => tool === "thread-activity")).toEqual([]);
    }),
  );

  it.effect.each<Options>([
    { releaseId: "usage-other" },
    { hostApiVersion: "2" },
    { version: "2" },
    { operationId: "different" },
    { optOut: true },
    { otherPlugin: true },
  ])("refuses an incompatible peer before it runs the read %j", (options) =>
    Effect.gen(function* () {
      const test = yield* fixture(options);
      expect((yield* test.run()).isError).toBe(true);
      expect((yield* test.direct()).isError).toBe(true);
      expect(test.invocations.filter(({ host }) => host === there.environmentId)).toEqual([]);
    }),
  );

  it.effect("forwards a direct agent call to the named environment with the agreed operation", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const result = yield* test.direct();
      expect(result.isError, textOf(result)).not.toBe(true);
      expect(valueOf(result)).toEqual(remoteValue);
      expect(test.invocations).toEqual([remoteRead]);
      // No thread there: the destination thread must be named.
      const missingThread = yield* test.call(test.hostServer, hereScope, activityName, {
        environmentId: there.environmentId,
        input: {},
      });
      expect(missingThread.isError).toBe(true);
      expect(
        (yield* test.call(test.hostServer, hereScope, activityName, {
          environmentId: there.environmentId,
          threadId: hereThread.id,
          peerOperation: operation,
          input: {},
        })).isError,
      ).toBe(true);
      // Links turned off here by policy.
      expect((yield* test.direct({ ...hereScope, linkedEnvironments: false })).isError).toBe(true);
      test.state.source = { ...hereThread, activeRunId: null };
      expect((yield* test.direct()).isError).toBe(true);
      expect(test.forwarded).toHaveLength(1);
    }),
  );

  it.effect("never takes a second hop from an incoming linked call", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const linked = linkScope(there.environmentId);
      const callThere = (name: string, args: Record<string, unknown>) =>
        test.call(test.remoteServer, linked, name, args);

      // A linked caller cannot relay onward.
      const relay = yield* callThere(activityName, {
        environmentId: beyond.environmentId,
        threadId: hereThread.id,
        peerOperation: operation,
        input: {},
      });
      expect(relay.isError).toBe(true);
      expect(textOf(relay)).toContain("cannot forward a feature tool to a further environment");
      // Only opted-in reads with the agreed operation are open to it.
      expect((yield* callThere(summaryName, { threadId: hereThread.id, input: {} })).isError).toBe(
        true,
      );
      expect((yield* callThere(activityName, { threadId: hereThread.id, input: {} })).isError).toBe(
        true,
      );
      expect(
        (yield* callThere(noteName, {
          threadId: hereThread.id,
          input: {},
          commandId: "command-1",
        })).isError,
      ).toBe(true);
      expect(
        (yield* callThere(activityName, { peerOperation: operation, input: {} })).isError,
      ).toBe(true);
      // A local caller cannot pose as a forwarded read.
      const posing = yield* test.call(test.hostServer, hereScope, activityName, {
        threadId: hereThread.id,
        peerOperation: operation,
        input: {},
      });
      expect(posing.isError).toBe(true);
      expect(test.invocations).toEqual([]);
      expect(
        (yield* callThere(activityName, {
          threadId: hereThread.id,
          peerOperation: operation,
          input: {},
        })).isError,
      ).toBe(true);
      const admitted = yield* callThere(activityName, {
        environmentId: there.environmentId,
        threadId: hereThread.id,
        peerOperation: operation,
        input: {},
      });
      expect(admitted.isError, textOf(admitted)).not.toBe(true);
      expect(test.invocations).toEqual([remoteRead]);
      expect(test.forwarded).toEqual([]);
    }),
  );

  it.effect("cancels the remote read with its caller and ends the lent methods", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ pause: true });
      const fiber = yield* Effect.forkChild(test.run());
      yield* Deferred.await(test.started);
      const borrowed = test.state.retained!;
      yield* Fiber.interrupt(fiber);
      yield* Deferred.await(test.interrupted);
      expect((yield* borrowed.listPeers().pipe(Effect.flip)).reason).toBe("unavailable");
      expect(test.forwarded).toHaveLength(1);
    }),
  );

  it.effect.each(["lent", "direct"])("ends a %s paired read at its deadline", (path) =>
    Effect.gen(function* () {
      const test = yield* fixture({ pause: true });
      const fiber = yield* Effect.forkChild(path === "direct" ? test.direct() : test.run());
      yield* Deferred.await(test.started);
      yield* TestClock.adjust(PLUGIN_OPERATION_DEFAULT_DEADLINE_MS);
      expect((yield* Fiber.join(fiber)).isError).toBe(true);
      yield* Deferred.await(test.interrupted);
      expect(test.invocations.filter(({ tool }) => tool === "thread-activity")).toEqual([
        remoteRead,
      ]);
    }),
  );

  it.effect.each([
    "turn",
    "link",
    "re-paired link",
    "binding",
    "direct turn",
    "direct project",
    "direct mode",
    "direct session",
    "session",
  ])("drops a late reply after losing the %s", (change) =>
    Effect.gen(function* () {
      const test = yield* fixture({ pause: true });
      let authorized = true;
      const scope = { ...hereScope, isSessionCurrent: Effect.sync(() => authorized) };
      const fiber = yield* Effect.forkChild(
        change.startsWith("direct") ? test.direct(scope) : test.run(scope),
      );
      yield* Deferred.await(test.started);
      if (change.endsWith("session")) authorized = false;
      if (change.endsWith("turn"))
        test.state.source = { ...hereThread, activeRunId: RunId.make("run:next") };
      if (change === "direct project")
        test.state.source = { ...hereThread, projectId: ProjectId.make("project:next") };
      if (change === "direct mode") test.state.source = { ...hereThread, interactionMode: "plan" };
      if (change === "link") test.state.linked = false;
      if (change === "re-paired link") test.state.pairingId = "replacement";
      if (change === "binding") test.state.current = false;
      yield* Deferred.succeed(test.resume, undefined);
      expect((yield* Fiber.join(fiber)).isError).toBe(true);
    }),
  );

  it.effect("fails a read whose link drops mid-flight without reading locally", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ pause: true });
      const fiber = yield* Effect.forkChild(test.run());
      yield* Deferred.await(test.started);
      test.state.disconnected = true;
      yield* Deferred.succeed(test.dropped, undefined);
      expect((yield* Fiber.join(fiber)).isError).toBe(true);
      // The destination's read stopped with the transport.
      yield* Deferred.await(test.interrupted);
      expect((yield* test.direct()).isError).toBe(true);
      expect(test.invocations.filter(({ host }) => host === here.environmentId)).toEqual([
        localSummary,
      ]);
    }),
  );

  it.effect("runs a declared command with a retry ID under operate scope", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const missingId = yield* test.call(test.hostServer, hereScope, noteName, {
        threadId: hereThread.id,
        input: {},
      });
      expect(missingId.isError).toBe(true);
      const result = yield* test.call(test.hostServer, hereScope, noteName, {
        threadId: hereThread.id,
        input: {},
        commandId: CommandId.make("command-1"),
      });
      expect(result.isError, textOf(result)).not.toBe(true);
      expect(test.state.commands).toEqual([{ input: {}, scopes: [AuthOrchestrationOperateScope] }]);
    }),
  );

  it.effect("reports a command unavailable where commits are not wired", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ withoutCommits: true });
      const result = yield* test.call(test.hostServer, hereScope, noteName, {
        threadId: hereThread.id,
        input: {},
        commandId: CommandId.make("command-1"),
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("unavailable");
      expect(test.state.commands).toEqual([]);
    }),
  );
});
