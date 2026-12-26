import { describe, expect, it } from "effect-rstest";
import {
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { FEATURE_PLUGIN_STARTUP_TIMEOUT_MS } from "@t3tools/contracts/plugins";
import { ProjectCodeQuery, ProjectCodeQueryResult } from "@t3tools/contracts/projectCode";
import { WS_METHODS, WsProjectCodeRpcGroup } from "@t3tools/contracts/rpc";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import { implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../../../testkit/PersistenceFixtures.ts";
import type * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ProjectCodeHandlers from "../../mcp/toolkits/projectCode/handlers.ts";
import { ProjectCodeToolkit } from "../../mcp/toolkits/projectCode/tools.ts";
import * as RpcInstrumentation from "../../observability/RpcInstrumentation.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import migrateFeatureState from "../../persistence/FederationMigrations/134_FeaturePluginState.ts";
import { FeatureServiceError } from "@t3tools/plugin-api/feature-services";
import * as IntelligencePlugins from "../../plugins/IntelligencePlugins.ts";
import * as FeatureRuntime from "../../plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../../plugins/FeatureStateStore.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { layerProjectCodeRpc } from "../../ws.ts";
import * as CodeIntelligence from "./CodeIntelligence.ts";
import * as FileHistory from "./FileHistory.ts";

const environmentId = EnvironmentId.make("environment:code");
const projectId = ProjectId.make("project:code");
const threadId = ThreadId.make("thread:code");
const checkoutPath = process.cwd();
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const pluginId = "example/code";
const bothScopes = [AuthFilesystemReadScope, AuthOrchestrationReadScope];

const answer = (cited: number): ProjectCodeQueryResult => ({
  operation: "search",
  checkoutPath,
  matches: [],
  nodes: [],
  edges: [],
  files: [],
  unresolvedReferences: [],
  selection: { state: "not-required", candidates: [] },
  sourceDigests: Array.from({ length: cited }, (_, index) => ({
    path: `src/file-${index}.ts`,
    digest: "a".repeat(64),
    verified: index !== 0,
  })),
  stats: null,
  coverage: {
    state: "partial",
    catalogRevision: "1",
    relationSemantics: "static-candidates",
    columnEncoding: "utf16-code-units",
    languages: [],
    filesListed: 1,
    filesIndexed: 1,
    filesSkipped: 0,
    filesUnsupported: 0,
    filesFailed: 0,
    pendingReferences: 0,
    resultLimitReached: false,
    limitations: ["The search ran out of time."],
  },
});

/** Holds the fake plugin in its activation until `resume`. */
interface HeldStart {
  readonly reached: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}

/** The search text picks how the fake plugin behaves. */
const fakePlugin = Effect.fnUntraced(function* (
  options: { readonly tool?: boolean; readonly held?: HeldStart } = {},
) {
  const started = yield* Deferred.make<void>();
  const answerSlow = yield* Deferred.make<void>();
  const operation = defineFeatureOperation({
    localId: "code-query",
    version: "1",
    scope: "thread",
    access: "read",
    input: ProjectCodeQuery,
    output: ProjectCodeQueryResult,
    error: Schema.Union([
      Schema.Struct({ code: Schema.String }),
      Schema.Struct({
        state: Schema.Literal("unavailable"),
        cause: Schema.String,
        retryable: Schema.Boolean,
      }),
    ]),
  });
  const handler = implementFeatureOperation(operation, (query) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined);
      switch (query.operation === "search" ? query.text : "") {
        case "slow":
          return yield* Deferred.await(answerSlow).pipe(Effect.as(answer(1)));
        case "hang":
          return yield* Effect.never;
        case "large": {
          const result = answer(1);
          const limitations = Array.from({ length: 16 }, () => "x".repeat(2048));
          const files = Array.from({ length: 17 }, () => ({ path: "x".repeat(2048) }));
          return { ...result, files, coverage: { ...result.coverage, limitations } };
        }
        case "changed":
          return yield* Effect.fail({
            state: "unavailable" as const,
            cause: "stale",
            retryable: true,
          });
        case "broken":
          return yield* Effect.fail({ code: "index-corrupt" });
        case "worker-large":
          return yield* new FeatureResourceError({ code: "output-limit" });
        case "worker-broken":
          return yield* new FeatureResourceError({ code: "process" });
        default:
          return answer(200);
      }
    }),
  );
  const release: FeaturePluginRelease = {
    format: 29,
    pluginId,
    releaseId: "v1",
    hostApiVersion: FEATURE_PLUGIN_API_VERSION,
    effectVersion: effectPackageJson.version,
    reactVersion: "19.2.4",
    operations: [{ localId: "code-query", version: "1", scope: "thread", access: "read" }],
    contributions: [],
    artifacts: {
      node: { entry: "https://plugins.example.test/mf-manifest.json", expose: "./feature" },
    },
    ...(options.tool !== false && {
      tools: [
        {
          localId: "code-query",
          title: "Code",
          description: "Query code.",
          operationId: "code-query",
          access: "read",
        },
      ],
    }),
  };
  const load: FeatureRuntime.FeatureRemoteLoader = () =>
    Promise.resolve({
      featurePlugin: {
        pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "node",
        activate: Effect.gen(function* () {
          if (options.held) {
            yield* Deferred.succeed(options.held.reached, undefined);
            yield* Deferred.await(options.held.resume);
          }
          return [handler];
        }),
      },
    });
  return { release, load, started, answerSlow };
});

const seedThread = Effect.gen(function* () {
  const at = DateTime.formatIso(now);
  yield* (yield* ProjectStore.ProjectStoreV2).apply({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    sequence: 1,
    eventId: EventId.make("event:project"),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Code",
      workspaceRoot: checkoutPath,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* (yield* ProjectionStore.ProjectionStoreV2).apply(
    threadCreatedEvent("event:thread", makeThread(threadId, now, { projectId, title: "Code" })),
  );
});

interface Selected {
  readonly projectWorker?: FeatureRuntime.FeatureRuntime["Service"]["queryProjectRoot"];
  readonly beforeThreadDispatch?: Effect.Effect<void>;
  /** Null selects nothing. */
  readonly configured?: string | null;
  readonly enabled?: boolean;
  readonly tool?: boolean;
  readonly held?: HeldStart;
}

const setup = Effect.fnUntraced(function* (selected: Selected = {}) {
  const plugin = yield* fakePlugin(selected);
  const warnings: Array<unknown> = [];
  const environment = HostProcess.Environment.of({
    ...(!selected.projectWorker &&
      selected.configured !== null && {
        T3CODE_PROJECT_CODE_PLUGIN: selected.configured ?? pluginId,
      }),
  });
  const base = Layer.effectDiscard(seedThread).pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        environmentDescriptor: {
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        },
      }),
    ),
  );
  const services = Layer.mergeAll(
    FileHistory.layer,
    PeerForwarding.layer,
    Layer.succeed(HostProcess.Environment, environment),
    Layer.succeed(IntelligencePlugins.AtStartup, selected.projectWorker ? { code: pluginId } : {}),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
    Logger.layer([Logger.make(({ message }) => warnings.push(message))]),
  ).pipe(
    Layer.provideMerge(FeatureStateStore.layer),
    Layer.provideMerge(Layer.effectDiscard(migrateFeatureState)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(base),
  );
  const features = FeatureRuntime.layerFromSelection(
    { format: 1, plugins: [{ enabled: selected.enabled ?? true, release: plugin.release }] },
    plugin.load,
  );
  const { projectWorker, beforeThreadDispatch } = selected;
  const runtime =
    projectWorker || beforeThreadDispatch
      ? Layer.effect(
          FeatureRuntime.FeatureRuntime,
          Effect.map(FeatureRuntime.FeatureRuntime, (active) => ({
            ...active,
            queryProjectRoot: projectWorker ?? active.queryProjectRoot,
            invokeTool: beforeThreadDispatch
              ? (input, principal) =>
                  beforeThreadDispatch.pipe(Effect.andThen(active.invokeTool(input, principal)))
              : active.invokeTool,
          })),
        ).pipe(Layer.provide(features))
      : features;
  const context = yield* Layer.build(
    McpHttpServer.toolkitRegistration(ProjectCodeToolkit, ProjectCodeHandlers.layer).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(CodeIntelligence.layer),
      Layer.provideMerge(runtime),
      Layer.provideMerge(services),
    ),
  );
  const input = (text: string) => ({
    projectId,
    ...(!selected.projectWorker && { threadId }),
    query: { operation: "search" as const, text },
  });

  const mcp = (text: string, scopes: ReadonlyArray<AuthEnvironmentScope> = bothScopes) =>
    Context.get(context, McpServer.McpServer)
      .callTool({ name: "t3_project_code_query", arguments: input(text) })
      .pipe(
        Effect.map(({ content }) =>
          content.map((part) => (part.type === "text" ? part.text : "")).join(""),
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "client:code",
          thread: undefined,
          client: { sessionId: "code", label: "Agent", access: "full-access" },
          capabilities: new Set(
            scopes.includes(AuthOrchestrationReadScope)
              ? (["orchestration", "project-code"] as const)
              : (["project-code"] as const),
          ),
          issuedAt: 0,
        }),
        Effect.provideService(
          McpSchema.McpServerClient,
          McpSchema.McpServerClient.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: {},
            clientInfo: { name: "code", version: "1" },
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "code", version: "1" },
            },
            getClient: Effect.die("unused"),
          }),
        ),
      );

  const ws = Effect.fnUntraced(function* (
    text: string,
    scopes: ReadonlyArray<AuthEnvironmentScope> = bothScopes,
  ) {
    const session = {
      sessionId: AuthSessionId.make("session:code"),
      scopes,
    } as unknown as EnvironmentAuth.AuthenticatedSession;
    const client = yield* RpcTest.makeClient(
      WsProjectCodeRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerProjectCodeRpc(session),
          RpcAuthorization.layer(scopes),
          RpcInstrumentation.makeRpcInstrumentationLayer({
            userAgent: undefined,
            surface: undefined,
          }),
        ).pipe(Layer.provide(Layer.succeedContext(context))),
      ),
    );
    return yield* client[WS_METHODS.projectCodeQuery](input(text));
  });
  return {
    mcp,
    ws,
    warnings,
    started: plugin.started,
    answerSlow: plugin.answerSlow,
    runtime: Context.get(context, FeatureRuntime.FeatureRuntime),
  };
});

describe("code queries through a plugin", () => {
  it.effect.each(["mcp", "ws"] as const)("accepts an answer after 12 seconds on %s", (transport) =>
    Effect.gen(function* () {
      const code = yield* setup();
      const reply = yield* Effect.forkChild(code[transport]("slow"));
      yield* Deferred.await(code.started);
      yield* TestClock.adjust("12 seconds");
      yield* Deferred.succeed(code.answerSlow, undefined);
      const result = yield* Fiber.join(reply);
      expect(typeof result === "string" ? JSON.parse(result) : result).toMatchObject({
        operation: "search",
        coverage: { limitations: ["The search ran out of time."] },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("ends a hung query before PR Lens stops waiting for it", () =>
    Effect.gen(function* () {
      const agent = yield* setup();
      const mcp = yield* Effect.forkChild(agent.mcp("hang"));
      yield* Deferred.await(agent.started);
      yield* TestClock.adjust("18 seconds");
      const dispatchStarted = yield* Deferred.make<void>();
      const client = yield* setup({
        beforeThreadDispatch: Deferred.succeed(dispatchStarted, undefined).pipe(
          Effect.andThen(Effect.never),
        ),
      });
      const ws = yield* Effect.forkChild(Effect.flip(client.ws("hang")));
      yield* Deferred.await(dispatchStarted);
      yield* TestClock.adjust("18 seconds");
      expect(yield* Fiber.join(mcp)).toContain(`'${pluginId}' did not answer in time`);
      expect(yield* Fiber.join(ws)).toMatchObject({
        _tag: "analysis-failed",
        reason: "worker-failed",
        plugin: { id: pluginId, failure: "timed-out" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["too-large", "large", {}, "Retry with a lower limit"],
    ["too-large", "worker-large", {}, "Retry with a lower limit"],
    ["plugin-error", "broken", {}, `'${pluginId}' failed to answer`],
    ["plugin-error", "worker-broken", {}, `'${pluginId}' failed to answer`],
    [
      "not-installed",
      "any",
      { configured: "example/typo" },
      "need the 'example/typo' plugin. Install it",
    ],
    ["not-running", "any", { enabled: false }, `'${pluginId}' is installed but not running`],
    ["no-code-query", "any", { tool: false }, `'${pluginId}' has no compatible 'code-query' tool`],
  ] as const)("says a query failed as %s (%s)", ([failure, text, selected, message]) =>
    Effect.gen(function* () {
      const code = yield* setup(selected);
      const configured = "configured" in selected ? selected.configured : pluginId;
      expect(yield* code.mcp(text)).toContain(message);
      expect(yield* Effect.flip(code.ws(text))).toMatchObject({
        _tag: "analysis-failed",
        reason: "worker-failed",
        plugin: { id: configured, failure },
      });
      const unusable = text === "any";
      expect(
        code.warnings.filter((warning) => String(warning).includes("Code queries will fail")),
      ).toEqual(unusable ? [expect.anything()] : []);
      if (unusable) expect(String(code.warnings)).toContain(message);
    }).pipe(Effect.scoped),
  );

  it.effect("asks for TraceDecay when no plugin is selected", () =>
    Effect.gen(function* () {
      const code = yield* setup({ configured: null });
      const filesOnly = [AuthFilesystemReadScope];
      expect(yield* code.mcp("any")).toContain(
        "need the 'tracedecay/workspace' plugin. Install it on this server",
      );
      expect(yield* Effect.flip(code.ws("any", filesOnly))).toMatchObject({
        _tag: "analysis-failed",
        plugin: { id: "tracedecay/workspace", failure: "not-installed" },
      });
      expect(code.warnings).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects an answer for another checkout or operation", () =>
    Effect.gen(function* () {
      for (const invalid of [
        { ...answer(1), checkoutPath: "/elsewhere" },
        { ...answer(1), operation: "status" },
      ]) {
        const code = yield* setup({ projectWorker: () => Effect.succeed(invalid) });
        expect(yield* Effect.flip(code.ws("greet"))).toMatchObject({ reason: "invalid-result" });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("answers once a slow plugin has started, without a restart", () =>
    Effect.gen(function* () {
      const held = { reached: yield* Deferred.make<void>(), resume: yield* Deferred.make<void>() };
      const pending = yield* Effect.forkChild(setup({ held }));
      yield* Deferred.await(held.reached);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const code = yield* Fiber.join(pending);
      expect(yield* code.mcp("any")).toContain("still starting");
      expect(String(code.warnings)).not.toContain("Code queries will fail");
      yield* Deferred.succeed(held.resume, undefined);
      yield* code.runtime.catalogChanges.pipe(
        Stream.filter(([plugin]) => plugin?.available === true),
        Stream.runHead,
      );
      expect(JSON.parse(yield* code.mcp("any"))).toMatchObject({ operation: "search" });
      expect(yield* code.ws("any")).toMatchObject({ operation: "search" });
    }).pipe(Effect.scoped),
  );

  it.effect("names the missing permission", () =>
    Effect.gen(function* () {
      const code = yield* setup();
      const filesOnly = [AuthFilesystemReadScope];
      const denied = yield* code.mcp("any", filesOnly);
      expect(denied).toContain("capability_denied");
      expect(denied).toContain("This credential cannot control threads.");
      expect(yield* Effect.flip(code.ws("any", filesOnly))).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationReadScope,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("gives agents only the cited files that changed, and clients every digest", () =>
    Effect.gen(function* () {
      const code = yield* setup();
      const agent = yield* code.mcp("any");
      expect(JSON.parse(agent).sourceDigests).toEqual([
        { path: "src/file-0.ts", digest: "", verified: false },
      ]);
      const client = yield* code.ws("any");
      expect(client.sourceDigests).toEqual(answer(200).sourceDigests);
    }).pipe(Effect.scoped),
  );
});

it.effect(
  "routes drafts from MCP and WebSocket through the saved project worker with the caller's scopes",
  () =>
    Effect.gen(function* () {
      const sessions: Array<string> = [];
      const code = yield* setup({
        projectWorker: (tool, scope, principal, current, worker, resource, input) =>
          Effect.gen(function* () {
            expect(tool.pluginId).toBe(pluginId);
            expect(scope).toEqual({ type: "project", environmentId, projectId });
            expect(yield* current).toBe(true);
            expect([worker, resource]).toEqual(["project", "engine"]);
            expect(input).toEqual({ projectCode: { operation: "search", text: "greet" } });
            sessions.push(principal.sessionId);
            return answer(1);
          }),
      });
      expect(JSON.parse(yield* code.mcp("greet")).checkoutPath).toBe(checkoutPath);
      expect(yield* code.ws("greet")).toEqual(answer(1));
      expect(yield* code.mcp("greet", [AuthFilesystemReadScope])).toContain("capability_denied");
      expect(yield* Effect.flip(code.ws("greet", [AuthFilesystemReadScope]))).toMatchObject({
        requiredPermission: AuthOrchestrationReadScope,
      });
      expect(sessions).toEqual(["code", "session:code"]);
    }).pipe(Effect.scoped),
);

it.effect.each(["mcp", "ws"] as const)("bounds a draft worker read on %s", (transport) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    const code = yield* setup({
      projectWorker: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(released, undefined)),
        ),
    });
    const query = transport === "mcp" ? code.mcp("hang") : Effect.flip(code.ws("hang"));
    const pending = yield* Effect.forkChild(query);
    yield* Deferred.await(started);
    yield* TestClock.adjust("18 seconds");
    const result = yield* Fiber.join(pending);
    if (transport === "mcp") {
      expect(result).toContain(`'${pluginId}' did not answer in time`);
    } else {
      expect(result).toMatchObject({ plugin: { id: pluginId, failure: "timed-out" } });
    }
    expect(yield* Deferred.isDone(released)).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect.each([
  [
    "plugin-error",
    "failed to answer",
    Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
  ],
  ["plugin-error", "failed to answer", Effect.succeed({ state: "unavailable" })],
  [
    "plugin-error",
    "failed to answer",
    Effect.succeed({ state: "unavailable", cause: "/private/file", retryable: true }),
  ],
  [
    "timed-out",
    "did not answer in time",
    Effect.succeed({ state: "unavailable", cause: "timeout" }),
  ],
  ["too-large", "Retry with a lower limit", Effect.succeed({ oversized: "x".repeat(65536) })],
] as const)(
  "refuses a draft worker response with %s on both transports (%s)",
  ([failure, message, reply]) =>
    Effect.gen(function* () {
      const code = yield* setup({ projectWorker: () => reply });
      expect(yield* code.mcp("greet")).toContain(message);
      expect(yield* Effect.flip(code.ws("greet"))).toMatchObject({
        plugin: { id: pluginId, failure },
      });
    }).pipe(Effect.scoped),
);

it.effect.each(["draft", "thread"] as const)(
  "preserves a safe %s failure on both transports",
  (scope) =>
    Effect.gen(function* () {
      const detail = { cause: "stale", retryable: true };
      const code = yield* setup(
        scope === "draft"
          ? { projectWorker: () => Effect.succeed({ state: "unavailable", ...detail }) }
          : {},
      );
      expect(yield* code.mcp("changed")).toContain("Retry when edits have settled");
      expect(yield* Effect.flip(code.ws("changed"))).toMatchObject({
        plugin: { id: pluginId, failure: "plugin-error", detail },
      });
    }).pipe(Effect.scoped),
);
