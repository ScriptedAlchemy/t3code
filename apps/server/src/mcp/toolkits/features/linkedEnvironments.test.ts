import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  PeerLinkError,
  ProviderInstanceId,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
  type FeatureToolDeclaration,
} from "@t3tools/plugin-api/feature-release";
import { FeatureInvocation, implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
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
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../../McpSessionRegistry.testkit.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";

const here = descriptorOf("feature-host-a", "Host A");
const there = descriptorOf("feature-host-b", "Host B");
const hereThread = liveThreadShell(ThreadId.make("thread:here"));
const thereThread = liveThreadShell(ThreadId.make("thread:there"));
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

const operation = defineFeatureOperation({
  localId: "read-context",
  scope: "thread",
  access: "read",
  version: "1",
  input: Schema.Struct({ count: Schema.NumberFromString }),
  output: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    title: Schema.String,
    sessionId: Schema.String,
    count: Schema.Number,
  }),
  error: Schema.Never,
});
const readTool = {
  localId: "context",
  operationId: operation.localId,
  access: "read",
  title: "Read context",
  description: "Read the stored context for a thread.",
} as const;
const linkedTool = { ...readTool, linkedEnvironments: true } as const;
const localTool = { ...readTool, localId: "local-context" } as const;
const mediaTool = {
  ...readTool,
  localId: "observation",
  resultMedia: "preview-observation",
} as const;
const pluginId = "example/context";
const commandTool = {
  localId: "command",
  access: "command",
  title: "Record note",
  description: "Record a note in thread context.",
  domainId: "context",
  commandId: "record",
  commandVersion: "1",
  effects: "data",
} as const;
const release = (tools: ReadonlyArray<FeatureToolDeclaration>): FeaturePluginRelease => ({
  format: 6,
  pluginId,
  releaseId: "v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  reactVersion: "19.2.4",
  effectVersion: effectPackageJson.version,
  operations: [operation],
  contributions: [],
  artifacts: {
    node: { entry: "https://example.invalid/context/mf-manifest.json", expose: "./feature" },
  },
  ...(tools.length === 0 ? {} : { tools: [tools[0]!, ...tools.slice(1)] }),
});

type ReadResult = typeof operation.output.Type;
type Dispatch = {
  readonly environmentId: EnvironmentId;
  readonly scopes: FeatureRuntime.FeaturePrincipal["scopes"];
};
const buildRuntime = (
  host: ExecutionEnvironmentDescriptor,
  shell: typeof hereThread,
  tools: ReadonlyArray<FeatureToolDeclaration>,
  reads: Array<ReadResult>,
  beforeRead = Effect.void,
) => {
  const selected = release(tools);
  const handler = implementFeatureOperation(operation, ({ count }) =>
    Effect.gen(function* () {
      const { principal, readThreadContext } = yield* FeatureInvocation;
      const { environmentId, threadId, threadTitle } = yield* readThreadContext;
      yield* beforeRead;
      const result = {
        environmentId,
        threadId,
        title: threadTitle,
        sessionId: principal.sessionId,
        count,
      };
      reads.push(result);
      return result;
    }),
  );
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
        { format: 1, plugins: [{ enabled: tools.length > 0, release: selected }] },
        () =>
          Promise.resolve({
            featurePlugin: { ...selected, target: "node", activate: Effect.succeed([handler]) },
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
                Effect.succeed(id === shell.id ? idleThreadProjection(shell).thread : null),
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
        Context.pick(DomainCommit.DomainCommit, ThreadManagement.ThreadManagementService)(context),
      ),
      threads: Context.get(context, ThreadManagement.ThreadManagementService),
      links: Context.get(context, PeerLinks.PeerLinks),
    })),
  );
};

const registrations = (
  runtime: FeatureRuntime.FeatureRuntime["Service"],
  dispatches: Array<Dispatch>,
) =>
  McpHttpServer.layerFeatureToolkit.pipe(
    McpHttpServer.withFeatureRuntime,
    Layer.provide(
      Layer.succeed(FeatureRuntime.FeatureRuntime, {
        ...runtime,
        invokeTool: (request, principal) => {
          dispatches.push({ environmentId: request.environmentId, scopes: principal.scopes });
          return runtime.invokeTool(request, principal);
        },
      }),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );

const resultValue = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ value: operation.output })),
);
const failCode = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String })),
);
const textOf = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).join("");

const linkToken = "synthetic-peer-token";
const remoteUrl = "https://feature-host-b.invalid";
const fixture = (
  remoteTools: ReadonlyArray<FeatureToolDeclaration>,
  denied?: "origin" | "destination",
  beforeRemoteRead?: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const reads: Array<ReadResult> = [];
    const received: Array<unknown> = [];
    const toolSessions: Array<string | undefined> = [];
    const dispatches: Array<Dispatch> = [];
    const settingsContext = yield* Layer.build(
      ServerSettings.layerTest(
        {},
        denied === "destination"
          ? { organization: "Example", lockedSettings: [], limits: { linkedEnvironments: false } }
          : undefined,
      ),
    );
    const switchboard = {
      outgoingLink: true,
      revoked: false,
      remoteScope: thereScope,
      caller: hereThread,
    };
    const remoteLifetime = yield* Effect.scope.pipe(Effect.flatMap((scope) => Scope.fork(scope)));
    const remoteHost = yield* buildRuntime(
      there,
      thereThread,
      remoteTools,
      reads,
      beforeRemoteRead,
    ).pipe(Scope.provide(remoteLifetime));
    const template = remoteHost.runtime.tools[0];
    const remote = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          McpHttpServer.layerMcpTransport(
            registrations(
              template === undefined
                ? remoteHost.runtime
                : {
                    ...remoteHost.runtime,
                    tools: [
                      ...remoteHost.runtime.tools,
                      {
                        ...template,
                        name: toolName(pluginId, commandTool.localId),
                        declaration: commandTool,
                      },
                    ],
                  },
              dispatches,
            ).pipe(Layer.provide(remoteHost.services)),
          ).pipe(
            Layer.provide(Layer.succeedContext(settingsContext)),
            Layer.provide(McpSessionRegistryTestkit.layer),
            Layer.provide(
              Layer.succeed(McpHttpServer.McpClientAuthenticator, {
                authenticate: (request) =>
                  Effect.sync(() =>
                    request.headers.authorization === "Bearer " + linkToken && !switchboard.revoked
                      ? switchboard.remoteScope
                      : undefined,
                  ),
              }),
            ),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const http = HttpClient.make((request) =>
      Effect.promise(async () => {
        if (request.body._tag !== "Uint8Array") throw new Error("Expected an MCP JSON request");
        const body = new TextDecoder().decode(request.body.body);
        const rpc = JSON.parse(body) as { method: string; params: unknown };
        if (rpc.method === "tools/call") {
          received.push(rpc.params);
          toolSessions.push(request.headers["mcp-session-id"]);
        }
        const response = await remote.handler(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body,
          }),
        );
        return HttpClientResponse.fromWeb(request, response);
      }),
    );
    const epoch = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const localHost = yield* buildRuntime(here, hereThread, [linkedTool, localTool], reads);
    const links = Layer.succeed(PeerLinks.PeerLinks, {
      ...localHost.links,
      disabled: denied === "origin" ? "Disabled by policy" : undefined,
      resolve: (id) =>
        Effect.suspend(() =>
          switchboard.outgoingLink && id === there.environmentId
            ? Effect.succeed({
                url: remoteUrl,
                token: linkToken,
                capabilities: there.capabilities,
                link: {
                  environmentId: id,
                  label: there.label,
                  urls: [remoteUrl],
                  linkedAt: epoch,
                  expiresAt: DateTime.add(epoch, { years: 2 }),
                  access: "read-only",
                  lastReachedAt: null,
                  lastError: null,
                },
              })
            : Effect.fail(
                new PeerLinkError({ reason: "unknown_link", message: "Link is missing." }),
              ),
        ),
      recordOutcome: () => Effect.void,
      recordExpiry: () => Effect.void,
    });
    const callerThreads = Layer.succeed(ThreadManagement.ThreadManagementService, {
      ...localHost.threads,
      getThreadShell: (id) => Effect.sync(() => (id === hereThread.id ? switchboard.caller : null)),
    });
    const peer = yield* Layer.build(
      PeerMcpClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, http),
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(here.environmentId),
              getDescriptor: Effect.succeed(here),
            }),
            links,
          ),
        ),
      ),
    );
    const forwarding = PeerForwarding.layer.pipe(
      Layer.provide(
        Layer.mergeAll(Layer.succeedContext(peer), links, callerThreads, Digest.layerWebCrypto),
      ),
    );
    const host = yield* Layer.build(
      registrations(localHost.runtime, dispatches).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(callerThreads),
        Layer.provide(forwarding),
        Layer.provide(localHost.services),
      ),
    );
    const local = Context.get(host, McpServer.McpServer);
    const call = (
      args: Record<string, unknown>,
      scope = hereScope,
      localId: string = linkedTool.localId,
    ) =>
      local
        .callTool({ name: toolName(pluginId, localId), arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
    const callPeer = (name: string, args: Record<string, unknown>) =>
      Context.get(peer, PeerMcpClient.PeerMcpClient).call({
        environmentId: there.environmentId,
        tool: name,
        arguments: args,
        success: Schema.Unknown,
        limits: { runtimeMode: "full-access", interactionMode: "default" },
      });
    return {
      call,
      callPeer,
      reads,
      received,
      toolSessions,
      dispatches,
      switchboard,
      remoteLifetime,
    };
  });

const linkedArgs = {
  environmentId: there.environmentId,
  threadId: thereThread.id,
  input: { count: "7" },
};

it.effect("dispatches to the named host with a canonical thread and that host's principal", () =>
  Effect.gen(function* () {
    const test = yield* fixture([linkedTool]);
    const args = { input: linkedArgs.input };
    const local = yield* test.call(args);
    const explicitLocal = yield* test.call({ ...args, environmentId: here.environmentId });
    const linked = yield* test.call(linkedArgs);
    const localValue = {
      environmentId: here.environmentId,
      threadId: hereThread.id,
      title: hereThread.title,
      count: 7,
      sessionId: hereScope.thread!.providerSessionId,
    };
    const linkedValue = {
      environmentId: there.environmentId,
      threadId: thereThread.id,
      title: thereThread.title,
      count: 7,
      sessionId: thereScope.client!.sessionId,
    };
    expect(resultValue(textOf(local)).value).toEqual(localValue);
    expect(resultValue(textOf(explicitLocal)).value).toEqual(localValue);
    expect(resultValue(textOf(linked)).value).toEqual(linkedValue);
    expect(test.reads).toEqual([localValue, localValue, linkedValue]);
    expect(test.dispatches).toEqual([
      { environmentId: here.environmentId, scopes: [AuthOrchestrationReadScope] },
      { environmentId: here.environmentId, scopes: [AuthOrchestrationReadScope] },
      { environmentId: there.environmentId, scopes: [AuthOrchestrationReadScope] },
    ]);
    expect(test.received).toHaveLength(1);
    const sent = test.received[0] as {
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    };
    expect(sent.name).toBe(toolName(pluginId, linkedTool.localId));
    const { peerOperation, ...forwardedArgs } = sent.arguments;
    expect(typeof peerOperation).toBe("string");
    expect(peerOperation).not.toBe("");
    expect(forwardedArgs).toEqual(linkedArgs);
  }),
);

it.effect("rejects invalid input and unauthorized forwarding before reaching the peer", () =>
  Effect.gen(function* () {
    const test = yield* fixture([linkedTool]);
    const { call, switchboard } = test;
    expect(
      failCode(textOf(yield* call({ environmentId: there.environmentId, input: linkedArgs.input })))
        .code,
    ).toBe("invalid_request");
    const malformed = yield* call({ ...linkedArgs, input: { count: 7 } }).pipe(Effect.flip);
    expect(malformed).toBeInstanceOf(McpSchema.InvalidParams);
    const nonOptIn = yield* call(linkedArgs, hereScope, localTool.localId).pipe(Effect.flip);
    expect(nonOptIn).toBeInstanceOf(McpSchema.InvalidParams);
    expect(
      failCode(textOf(yield* call(linkedArgs, { ...hereScope, capabilities: new Set() }))).code,
    ).toBe("capability_denied");
    expect(
      failCode(textOf(yield* call(linkedArgs, { ...hereScope, thread: undefined }))).code,
    ).toBe("capability_denied");
    const linkedClient = {
      ...thereScope,
      environmentId: here.environmentId,
      client: { ...thereScope.client!, access: "full-access" as const },
    };
    expect(failCode(textOf(yield* call(linkedArgs, linkedClient))).code).toBe("capability_denied");
    switchboard.caller = {
      ...hereThread,
      linkOrigin: { sessionId: "another-link", label: "Third host", access: "full-access" },
    };
    expect(failCode(textOf(yield* call(linkedArgs))).code).toBe("capability_denied");
    switchboard.caller = { ...hereThread, activeRunId: null };
    expect(failCode(textOf(yield* call(linkedArgs))).code).toBe("parent_not_active");
    expect(test.received).toEqual([]);
    expect(test.reads).toEqual([]);
  }),
);

it.effect(
  "fails closed for an absent or revoked link, disabled host, foreign thread or unloaded plugin",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture([linkedTool]);
      const { call, switchboard } = test;
      const query = () =>
        call(linkedArgs).pipe(Effect.map((result) => failCode(textOf(result)).code));
      switchboard.outgoingLink = false;
      expect(yield* query()).toBe("invalid_request");
      switchboard.outgoingLink = true;
      const blocked = yield* fixture([linkedTool], "origin");
      expect(failCode(textOf(yield* blocked.call(linkedArgs))).code).toBe("capability_denied");
      expect(blocked.received).toEqual([]);
      expect(test.received).toEqual([]);
      switchboard.revoked = true;
      expect(yield* query()).toBe("capability_denied");
      switchboard.revoked = false;
      const denied = yield* fixture([linkedTool], "destination");
      expect(failCode(textOf(yield* denied.call(linkedArgs))).code).toBe("orchestration_error");
      expect(denied.reads).toEqual([]);
      expect(denied.dispatches).toEqual([]);
      switchboard.remoteScope = { ...thereScope, capabilities: new Set() };
      expect(yield* query()).toBe("capability_denied");
      switchboard.remoteScope = thereScope;
      const foreignThread = yield* call({ ...linkedArgs, threadId: hereThread.id });
      expect(foreignThread.isError).toBe(true);
      expect(textOf(foreignThread)).toContain("invalid-scope");
      yield* Scope.close(test.remoteLifetime, Exit.void);
      expect(yield* query()).toBe("invalid_request");
      expect(test.reads).toEqual([]);
      expect(test.dispatches).toEqual([
        { environmentId: there.environmentId, scopes: [AuthOrchestrationReadScope] },
      ]);
    }),
);

it.effect.each([
  { label: "missing the plugin", tools: [] },
  { label: "running the plugin without the opt-in", tools: [readTool] },
])("refuses a peer $label", ({ tools }) =>
  Effect.gen(function* () {
    const test = yield* fixture(tools);
    const result = yield* test.call(linkedArgs);
    expect(result.isError).toBe(true);
    expect(failCode(textOf(result)).code).toBe("invalid_request");
    expect(test.received).toHaveLength(1);
    expect(test.reads).toEqual([]);
  }),
);

it.effect("checks remote revocation at admission for each request on a reused session", () =>
  Effect.gen(function* () {
    const admitted = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const test = yield* fixture(
      [linkedTool],
      undefined,
      Deferred.succeed(admitted, undefined).pipe(Effect.andThen(Deferred.await(resume))),
    );
    const pending = yield* Effect.forkChild(test.call(linkedArgs));
    yield* Deferred.await(admitted);
    test.switchboard.revoked = true;
    yield* Deferred.succeed(resume, undefined);
    expect(resultValue(textOf(yield* Fiber.join(pending))).value.environmentId).toBe(
      there.environmentId,
    );
    expect(failCode(textOf(yield* test.call(linkedArgs))).code).toBe("capability_denied");
    const [session] = test.toolSessions;
    expect(session).toBeTruthy();
    expect(test.toolSessions).toEqual([session, session]);
    expect(test.reads).toHaveLength(1);
  }),
);

it.effect("limits an incoming full-access link to opted-in reads", () =>
  Effect.gen(function* () {
    const test = yield* fixture([linkedTool, localTool, mediaTool]);
    test.switchboard.remoteScope = {
      ...thereScope,
      client: { ...thereScope.client!, access: "full-access" },
    };
    const args = { threadId: thereThread.id, input: linkedArgs.input };
    const missing = yield* test
      .callPeer(toolName(pluginId, linkedTool.localId), args)
      .pipe(Effect.result);
    expect(missing._tag).toBe("Failure");
    const mismatched = yield* test
      .callPeer(toolName(pluginId, linkedTool.localId), {
        ...args,
        peerOperation: "different-operation-version",
      })
      .pipe(Effect.result);
    expect(mismatched._tag).toBe("Failure");
    expect(test.reads).toEqual([]);
    const direct = yield* test.call(linkedArgs);
    expect(resultValue(textOf(direct)).value).toMatchObject({
      environmentId: there.environmentId,
      threadId: thereThread.id,
    });
    const forwarded = test.received.at(-1) as { readonly arguments: Record<string, unknown> };
    expect(
      yield* test.callPeer(toolName(pluginId, linkedTool.localId), forwarded.arguments),
    ).toMatchObject({
      value: { environmentId: there.environmentId, threadId: thereThread.id },
    });
    const { environmentId: _destination, ...withoutDestination } = forwarded.arguments;
    const unspecified = yield* test
      .callPeer(toolName(pluginId, linkedTool.localId), withoutDestination)
      .pipe(Effect.result);
    expect(unspecified).toMatchObject({ _tag: "Failure", failure: { code: "invalid_request" } });
    const { threadId: _threadId, ...withoutThread } = forwarded.arguments;
    const missingThread = yield* test
      .callPeer(toolName(pluginId, linkedTool.localId), withoutThread)
      .pipe(Effect.result);
    expect(missingThread).toMatchObject({ _tag: "Failure", failure: { code: "invalid_request" } });
    const secondHop = yield* test
      .callPeer(toolName(pluginId, linkedTool.localId), {
        ...forwarded.arguments,
        environmentId: here.environmentId,
      })
      .pipe(Effect.result);
    expect(secondHop).toMatchObject({ _tag: "Failure", failure: { code: "capability_denied" } });
    for (const tool of [localTool, mediaTool, commandTool]) {
      const denied = yield* test
        .callPeer(toolName(pluginId, tool.localId), {
          ...args,
          ...(tool.access === "command" ? { commandId: "record-command" } : {}),
        })
        .pipe(Effect.result);
      expect(denied).toMatchObject({ _tag: "Failure", failure: { code: "invalid_request" } });
    }
    const preview = yield* test.callPeer("t3_feature_preview_click", {}).pipe(Effect.result);
    expect(preview).toMatchObject({ _tag: "Failure", failure: { code: "invalid_request" } });
    expect(test.reads).toHaveLength(2);
  }),
);

it.effect(
  "keeps a legacy peer from running its ordinary tool in response to a forwarded call",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture([readTool]);
      test.switchboard.remoteScope = {
        ...thereScope,
        client: { ...thereScope.client!, linked: false },
      };
      expect(
        yield* test.callPeer(toolName(pluginId, readTool.localId), {
          threadId: thereThread.id,
          input: linkedArgs.input,
        }),
      ).toMatchObject({ value: { environmentId: there.environmentId } });
      const result = yield* test.call(linkedArgs);
      expect(result.isError).toBe(true);
      expect(failCode(textOf(result)).code).toBe("invalid_request");
      expect(test.reads).toHaveLength(1);
    }),
);
