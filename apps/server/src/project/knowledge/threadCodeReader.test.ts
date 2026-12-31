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
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import { FeatureInvocation, implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as FeatureEvidenceHost from "../../plugins/FeatureEvidenceHost.ts";
import * as FeatureCheckoutIdentity from "../../plugins/FeatureCheckoutIdentity.ts";
import * as FeatureProjectRepositories from "../../plugins/FeatureProjectRepositories.ts";
import * as FeatureProjectWorkers from "../../plugins/FeatureProjectWorkers.ts";
import type { QueryProjectWorker } from "../../plugins/FeatureProjectWorkers.ts";
import * as FeatureRuntime from "../../plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../../plugins/FeatureStateStore.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { layerProjectCodeRpc } from "../../ws.ts";
import * as CodeIntelligence from "./CodeIntelligence.ts";
import * as FileHistory from "./FileHistory.ts";
import { selectedThreadCodeReader } from "./threadCodeReader.ts";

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

const workerDeclaration = { localId: "project", version: 1 };

/** Holds the fake plugin in its activation until `resume`. */
interface HeldStart {
  readonly reached: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}

/** The search text picks how the fake plugin behaves. */
const fakePlugin = Effect.fnUntraced(function* (
  options: {
    readonly otherVersion?: boolean;
    readonly held?: HeldStart;
    readonly worker?: QueryProjectWorker;
  } = {},
) {
  const started = yield* Deferred.make<void>();
  const answerSlow = yield* Deferred.make<void>();
  const version = options.otherVersion ? "2" : "1";
  const operation = defineFeatureOperation({
    localId: "code-query",
    version,
    scope: "thread",
    access: "read",
    input: ProjectCodeQuery,
    output: ProjectCodeQueryResult,
    error: Schema.Union([
      Schema.Struct({ code: Schema.String }),
      Schema.Struct({ reason: Schema.String }),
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
        case "linked": {
          const { readProjectWorktrees, queryProjectWorktree } = yield* FeatureServiceInvocation;
          if (!readProjectWorktrees || !queryProjectWorktree)
            return yield* Effect.fail({ reason: "unavailable" });
          const { worktrees } = yield* readProjectWorktrees.pipe(
            Effect.mapError(({ reason }) => ({ reason })),
          );
          const selected = worktrees.find((row) => row.branch === "topic");
          if (!selected) return yield* Effect.fail({ reason: "missing" });
          const value = yield* queryProjectWorktree(
            "project",
            "engine",
            { projectCode: { operation: "search", text: "linked" } },
            selected.id,
          ).pipe(Effect.mapError(({ reason }) => ({ reason })));
          return value as unknown as ProjectCodeQueryResult;
        }
        case "checkout": {
          const { queryProjectWorker } = yield* FeatureInvocation;
          const value = yield* queryProjectWorker!("project", "engine", { projectCode: {} }).pipe(
            Effect.mapError(({ reason }) => ({ reason })),
          );
          return value as unknown as ProjectCodeQueryResult;
        }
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
    operations: [{ localId: "code-query", version, scope: "thread", access: "read" }],
    contributions: [],
    ...(options.worker && {
      projectWorkers: [workerDeclaration],
      evidence: { version: "3", projectWorktrees: true },
    }),
    artifacts: {
      node: { entry: "https://plugins.example.test/mf-manifest.json", expose: "./feature" },
    },
  };
  const load: FeatureRuntime.FeatureRemoteLoader = () =>
    Promise.resolve({
      featurePlugin: {
        pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "node",
        ...(options.worker && {
          projectWorkers: [{ declaration: workerDeclaration, run: Effect.never }],
        }),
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

const seedThread = Effect.fnUntraced(function* (
  workspaceRoot = checkoutPath,
  projectId = ProjectId.make("project:code"),
  threadId = ThreadId.make("thread:code"),
  sequence = 1,
  options: {
    readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
    readonly worktreePath?: string;
  } = {},
) {
  const at = DateTime.formatIso(now);
  yield* (yield* ProjectStore.ProjectStoreV2).apply({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    sequence,
    eventId: EventId.make(`event:${projectId}`),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Code",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      ...(options.trackedFolders && { trackedFolders: options.trackedFolders }),
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* (yield* ProjectionStore.ProjectionStoreV2).apply(
    threadCreatedEvent(
      `event:${threadId}`,
      makeThread(threadId, now, {
        projectId,
        title: "Code",
        ...(options.worktreePath && { worktreePath: options.worktreePath }),
      }),
    ),
  );
});

interface Selected {
  readonly projectWorker?: FeatureRuntime.FeatureRuntime["Service"]["queryProjectRoot"];
  readonly beforeThreadDispatch?: Effect.Effect<void>;
  /** Null selects nothing. */
  readonly configured?: string | null;
  readonly enabled?: boolean;
  readonly otherVersion?: boolean;
  readonly held?: HeldStart;
  /** Runs the host's own repository and checkout checks around this worker. */
  readonly worker?: QueryProjectWorker;
  readonly workspaceRoot?: string;
  readonly seed?: Parameters<typeof seedThread>[4];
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
  const base = Layer.effectDiscard(
    seedThread(selected.workspaceRoot, undefined, undefined, undefined, selected.seed),
  ).pipe(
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
  const selection = FeatureRuntime.layerFromSelection(
    { format: 1, plugins: [{ enabled: selected.enabled ?? true, release: plugin.release }] },
    plugin.load,
  );
  const { worker } = selected;
  const features = worker
    ? selection.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(FeatureProjectWorkers.FeatureProjectWorkers, {
              register: () => Effect.succeed(worker),
              statuses: () => [],
            }),
            FeatureProjectRepositories.layer,
            FeatureCheckoutIdentity.layer,
            FeatureEvidenceHost.layer.pipe(Layer.provide(OrchestrationEventStore.layer)),
          ),
        ),
      )
    : selection;
  const { projectWorker, beforeThreadDispatch } = selected;
  const runtime =
    projectWorker || beforeThreadDispatch
      ? Layer.effect(
          FeatureRuntime.FeatureRuntime,
          Effect.map(FeatureRuntime.FeatureRuntime, (active) => ({
            ...active,
            queryProjectRoot: projectWorker ?? active.queryProjectRoot,
            invoke: beforeThreadDispatch
              ? (input, principal) =>
                  beforeThreadDispatch.pipe(Effect.andThen(active.invoke(input, principal)))
              : active.invoke,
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

  const mcp = (
    text: string,
    scopes: ReadonlyArray<AuthEnvironmentScope> = bothScopes,
    args: Record<string, unknown> = {},
    linkedSession?: Effect.Effect<boolean>,
  ) =>
    Context.get(context, McpServer.McpServer)
      .callTool({
        name: "t3_project_code_query",
        // A client leaves an undefined argument out.
        arguments: Object.fromEntries(
          Object.entries({ ...input(text), ...args }).filter(([, value]) => value !== undefined),
        ),
      })
      .pipe(
        Effect.map(({ content }) =>
          content.map((part) => (part.type === "text" ? part.text : "")).join(""),
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "client:code",
          thread: undefined,
          client: {
            sessionId: "code",
            label: "Agent",
            access: "full-access",
            ...(linkedSession && { linked: true }),
          },
          ...(linkedSession && { isSessionCurrent: linkedSession }),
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
    target: { readonly threadId?: ThreadId | undefined } = {},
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
    return yield* client[WS_METHODS.projectCodeQuery]({ ...input(text), ...target });
  });
  return {
    mcp,
    ws,
    warnings,
    started: plugin.started,
    answerSlow: plugin.answerSlow,
    runtime: Context.get(context, FeatureRuntime.FeatureRuntime),
    context,
  };
});

describe("code queries through a plugin", () => {
  it.effect(
    "only adds matching edit evidence from the selected thread and a live checkout grant",
    () =>
      Effect.gen(function* () {
        const { runtime, context } = yield* setup();
        const history = {
          path: "src/a.ts",
          relation: "present-at-checkpoint",
          entries: [],
          limitReached: false,
          index: { state: "complete", pendingCheckpoints: 0 },
        } as const;
        const input = { projectId, threadId, path: history.path };
        const principal = { sessionId: "session", scopes: bothScopes };
        let owner = threadId;
        let calls = 0;
        let rename = false;
        let queryingChild = false;
        const repositoryId = "child-repo";
        const reader = yield* selectedThreadCodeReader.pipe(
          Effect.provideService(FeatureRuntime.FeatureRuntime, {
            ...runtime,
            catalog: runtime.catalog.map((plugin) => ({
              ...plugin,
              operations: [
                ...plugin.operations,
                { localId: "code-lineage", version: "1", scope: "thread", access: "read" } as const,
              ],
            })),
            bindRepositories: () =>
              Effect.succeed({
                checkoutPath,
                list: () =>
                  Effect.succeed([
                    { id: repositoryId, name: "child", root: checkoutPath + "/child" },
                  ]),
                choices: Effect.undefined,
                query: () => Effect.die("unexpected worker query"),
              }),
            invoke: (request) => {
              calls++;
              expect(request.scope).toEqual({ environmentId, projectId, threadId });
              const repository = queryingChild ? { repository: repositoryId } : {};
              expect(request.input).toEqual({ filePath: history.path, ...repository });
              return Effect.succeed({
                requestId: request.requestId,
                value: {
                  ...repository,
                  revision: "core:2:3",
                  filePath: history.path,
                  sourceDigest: "0".repeat(64),
                  symbols: [
                    { id: "x", qualifiedName: "live" },
                    { id: "y", qualifiedName: "past" },
                  ],
                  coverage: { checkout: "verified", history: "partial", gaps: ["history-limit"] },
                  edits: [
                    {
                      itemId: "change",
                      owner: { threadId: owner },
                      filePath: rename ? "src/b.ts" : history.path,
                      previousPath: rename ? history.path : null,
                      run: { id: "run" },
                      action: rename ? "rename" : "update",
                      hunks: [
                        { state: "matched", symbolChanges: [{ symbolIds: ["x"] }] },
                        { state: "historical", symbolChanges: [{ symbolIds: ["y"] }] },
                      ],
                    },
                  ],
                },
              });
            },
          }),
          Effect.provide(context),
        );
        const read = () => reader.withLineage(history, input, environmentId, principal);
        const result = yield* read();
        expect(result.lineage?.edits[0]?.matchedSymbols).toEqual(["live"]);
        expect(result.lineage?.coverage).toBe("partial");
        expect(result.entries).toEqual([]);
        rename = true;
        expect((yield* read()).lineage?.edits[0]?.action).toBe("rename");
        rename = false;
        const nested = { ...history, path: "child/src/a.ts" };
        const selected = { ...input, repositoryId };
        expect(yield* reader.withLineage(history, selected, environmentId, principal)).toEqual(
          history,
        );
        expect(calls).toBe(2);
        queryingChild = true;
        const child = yield* reader.withLineage(
          nested,
          { ...selected, path: nested.path },
          environmentId,
          principal,
        );
        expect(child.lineage?.edits[0]?.matchedSymbols).toEqual(["live"]);
        expect(child.path).toBe(nested.path);
        queryingChild = false;
        owner = ThreadId.make("foreign");
        expect(yield* read()).toEqual(history);
        expect(
          yield* reader.withLineage(history, input, environmentId, {
            ...principal,
            scopes: [AuthOrchestrationReadScope],
          }),
        ).toEqual(history);
        expect(
          yield* reader.withLineage(
            history,
            input,
            environmentId,
            principal,
            Effect.succeed(false),
          ),
        ).toEqual(history);
        expect(calls).toBe(4);
      }).pipe(Effect.scoped),
  );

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
      "'example/typo' is not installed. Check Settings → Plugins",
    ],
    ["not-running", "any", { enabled: false }, `'${pluginId}' is installed but not running`],
    [
      "no-code-query",
      "any",
      { otherVersion: true },
      `'${pluginId}' has no compatible 'code-query' operation`,
    ],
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

  it.effect("points to plugin settings when no code search plugin is selected", () =>
    Effect.gen(function* () {
      const code = yield* setup({ configured: null });
      const filesOnly = [AuthFilesystemReadScope];
      expect(yield* code.mcp("any")).toContain(
        "No code search plugin is selected. Choose one in Settings → Plugins",
      );
      expect(yield* Effect.flip(code.ws("any", filesOnly))).toMatchObject({
        _tag: "analysis-failed",
        plugin: { id: "", failure: "not-installed" },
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

  it.effect("calls a plugin without an agent tool and gives only clients every digest", () =>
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
        projectWorker: (provider, scope, principal, current, worker, resource, input) =>
          Effect.gen(function* () {
            expect(provider.pluginId).toBe(pluginId);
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

describe("a project folder that only holds repositories", () => {
  const ids = (text: string) =>
    Object.fromEntries(
      [...text.matchAll(/^- (.+): ([a-f0-9]{64}\.[a-f0-9]{64})$/gm)].map(([, name, id]) => [
        name!,
        id!,
      ]),
    );
  /** `alpha` and `beta` sit in the folder, `sibling` is registered from outside it. */
  const folder = Effect.fnUntraced(function* (inTask = false, extraFolders = 0) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcs = yield* VcsProcess.VcsProcess;
    const tmp = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-code-repository-" }),
    );
    const root = path.join(tmp, "workspace");
    const taskRoot = path.join(tmp, "tasks", "one");
    const taskProject = path.join(taskRoot, "workspace");
    const sibling = path.join(tmp, "elsewhere", "sibling");
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      vcs.run({
        operation: "test.codeRepository",
        command: "git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
      });
    const extra = Array.from({ length: extraFolders }, (_, i) => path.join(root, `repo-${i}`));
    for (const cwd of [
      ...extra,
      ...["alpha", "beta", "theirs"].map((name) => path.join(root, name)),
      sibling,
    ]) {
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* git(cwd, "init", "--template=", "-b", "main");
      if (extraFolders) yield* fs.writeFileString(path.join(cwd, "index.ts"), path.basename(cwd));
    }
    const theirs = ProjectId.make("project:theirs");
    const reads: Array<string> = [];
    const code = yield* setup({
      workspaceRoot: root,
      seed: {
        trackedFolders: [{ path: sibling, name: "sibling" }],
        ...(inTask && { worktreePath: taskProject }),
      },
      worker: (project, worktreePath, workerId, resourceId, input, repositoryRoot) =>
        Effect.sync(() => {
          expect([workerId, resourceId]).toEqual(["project", "engine"]);
          const read =
            repositoryRoot ??
            worktreePath ??
            (project === theirs ? path.join(root, "theirs") : root);
          if (extraFolders) {
            expect(input).toEqual({ projectCode: { operation: "symbols", filePath: "index.ts" } });
          }
          reads.push(read);
          return {
            ...answer(1),
            operation: extraFolders ? "symbols" : "search",
            checkoutPath: read,
          } as unknown as Schema.Json;
        }),
    });
    const theirThread = ThreadId.make("thread:theirs");
    yield* seedThread(path.join(root, "theirs"), theirs, theirThread, 2).pipe(
      Effect.provide(code.context),
    );
    const checkouts: Record<string, string> = {
      alpha: path.join(root, "alpha"),
      beta: path.join(root, "beta"),
      sibling,
    };
    if (inTask) {
      yield* fs.makeDirectory(taskProject, { recursive: true });
      const repositories = [];
      for (const [name, worktreePath] of [
        ["alpha", path.join(taskProject, "alpha")],
        ["sibling", path.join(taskRoot, "sibling")],
      ] as const) {
        const repositoryPath = checkouts[name]!;
        yield* git(repositoryPath, "commit", "--allow-empty", "-m", "initial");
        yield* git(repositoryPath, "worktree", "add", "-b", "task", worktreePath);
        repositories.push({ repositoryPath, worktreePath, name });
      }
      yield* Context.get(code.context, TaskFolderStore.TaskFolderStore).put({
        root: taskRoot,
        projectId,
        projectRoot: root,
        anchor: path.dirname(taskRoot),
        projectPath: taskProject,
        projectIsWorktree: false,
        repositories,
      });
    }
    const query = (args: Record<string, unknown>, text = "checkout") =>
      code.mcp(text, bothScopes, args);
    return { checkouts, code, query, reads, root, taskRoot, theirs, theirThread, tmp, git };
  });
  const layer = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

  it.live("selects only an authorized linked checkout and refuses a withdrawn id", () =>
    Effect.gen(function* () {
      const { checkouts, code, query, reads, tmp, git } = yield* folder();
      const root = checkouts.sibling!;
      const linked = (yield* Path.Path).join(tmp, "linked");
      yield* git(root, "commit", "--allow-empty", "-m", "start");
      yield* git(root, "worktree", "add", "-b", "topic", linked);
      const list = { query: { operation: "worktrees" } };
      const page = JSON.parse(yield* query(list));
      expect(page.worktrees, JSON.stringify(page)).toMatchObject([
        { branch: "topic", name: "linked" },
      ]);
      expect(JSON.stringify(page)).not.toContain(tmp);
      const worktreeId = page.worktrees[0].id;
      // Native linked clients carry filesystem scopes. Incoming plugin peers do not.
      expect(
        JSON.parse(yield* code.mcp("test", bothScopes, list, Effect.succeed(true))).worktrees,
      ).toEqual(page.worktrees);
      expect(yield* code.mcp("test", bothScopes, { worktreeId }, Effect.succeed(false))).toContain(
        "capability_denied",
      );
      expect(yield* code.mcp("test", [AuthFilesystemReadScope], list)).toContain(
        "capability_denied",
      );
      expect(yield* query({ worktreeId, repositoryId: "other" })).toContain("invalid_request");
      for (const id of [undefined, threadId]) {
        expect(JSON.parse(yield* query({ threadId: id, worktreeId }))).toMatchObject({
          checkoutPath: linked,
          checkoutSource: "worktree",
          worktreeId,
        });
      }
      const { releaseId, generation } = code.runtime.catalog[0]!;
      const reply = yield* code.runtime.invoke(
        {
          pluginId,
          releaseId,
          generation: generation!,
          operationId: "code-query",
          operationVersion: "1",
          requestId: "linked-read",
          scope: { environmentId, projectId, threadId },
          input: { operation: "search", text: "linked" },
          deadlineMs: 18000,
        },
        { sessionId: "code", scopes: bothScopes },
      );
      expect(reply.value).toMatchObject({ checkoutPath: linked });
      yield* git(root, "worktree", "remove", linked);
      expect(yield* query({ worktreeId })).toContain("unavailable");
      expect(reads).toEqual([linked, linked, linked]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("pages through every linked checkout once at any limit", () =>
    Effect.gen(function* () {
      const { checkouts, query, tmp, git } = yield* folder();
      const root = checkouts.sibling!;
      const names = ["one", "three", "two"];
      yield* git(root, "commit", "--allow-empty", "-m", "start");
      for (const name of names) {
        yield* git(root, "worktree", "add", "-b", name, (yield* Path.Path).join(tmp, name));
      }
      const page = (limit?: number, offset?: number) =>
        query({
          query: {
            operation: "worktrees",
            ...(limit !== undefined && { limit }),
            ...(offset !== undefined && { offset }),
          },
        });
      for (const [limit, sizes] of [
        [1, [1, 1, 1]],
        [2, [2, 1]],
        [3, [3]],
        [200, [3]],
        [undefined, [3]],
      ] as const) {
        const pages: Array<Array<string>> = [];
        let offset: number | undefined;
        do {
          const { worktrees, nextOffset } = JSON.parse(yield* page(limit, offset));
          pages.push(worktrees.map(({ name }: { name: string }) => name));
          offset = nextOffset ?? undefined;
        } while (offset !== undefined && pages.length <= names.length);
        expect(
          pages.map((rows) => rows.length),
          `limit ${limit}`,
        ).toEqual(sizes);
        expect(pages.flat().toSorted(), `limit ${limit}`).toEqual(names);
      }
      for (const limit of [0, 201]) {
        expect((yield* Effect.exit(page(limit)))._tag, `limit ${limit}`).toBe("Failure");
      }
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live.each([
    ["project", undefined],
    ["thread", threadId],
  ] as const)("asks which repository a %s query means, then reads only that one", ([owner, id]) =>
    Effect.gen(function* () {
      const { checkouts, code, query, reads, tmp } = yield* folder();
      const ambiguous = yield* query({ threadId: id });
      expect(JSON.parse(ambiguous).code).toBe("invalid_request");
      const { message } = JSON.parse(ambiguous);
      expect(message).toContain(`The ${owner} folder is not a Git repository`);
      const listed = ids(message);
      expect(Object.keys(listed).toSorted()).toEqual(["alpha", "beta", "sibling"]);
      expect(message).not.toContain(tmp);
      // The app cannot send an id, so its users read which repositories to open instead.
      const shown = yield* Effect.flip(code.ws("checkout", bothScopes, { threadId: id }));
      expect(shown).toMatchObject({
        _tag: "analysis-failed",
        settingsProblem: expect.stringMatching(/not a Git repository.*alpha.*beta/),
      });
      expect(JSON.stringify(shown)).not.toContain(tmp);
      // Neither the plugin nor its worker ever hears about a folder that is no checkout.
      expect(yield* Deferred.isDone(code.started)).toBe(false);
      expect(reads).toEqual([]);

      for (const [name, checkout] of Object.entries(checkouts)) {
        const result = yield* query({ threadId: id, repositoryId: listed[name] });
        expect(JSON.parse(result).checkoutPath).toBe(checkout);
      }
      expect(reads).toEqual(Object.values(checkouts));
      const outside = {
        operation: "symbols",
        filePath: "../beta/index.ts",
      };
      expect(yield* query({ threadId: id, repositoryId: listed.alpha, query: outside })).toContain(
        "outside the registered project checkout",
      );
      expect(reads).toHaveLength(3);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("can select the 33rd repository only while it belongs to the requested scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { checkouts, query, reads, root, tmp } = yield* folder(false, 30);
      const choices = (text: string) => {
        const { message } = JSON.parse(text);
        expect(message).not.toContain(tmp);
        return ids(message);
      };
      const project = choices(yield* query({ threadId: undefined }));
      const thread = choices(yield* query({ repositoryId: "unknown" }));
      expect(Object.keys(project)).toHaveLength(33);
      expect(Object.keys(thread)).toHaveLength(33);
      const name = Object.keys(project).at(-1)!;
      const checkout = checkouts[name] ?? path.join(root, name);
      for (const [id, listed, other] of [
        [undefined, project, thread],
        [threadId, thread, project],
      ] as const) {
        const rejected = yield* query({ threadId: id, repositoryId: other[name] });
        expect(choices(rejected)).toEqual(listed);
        const selected = yield* query({
          threadId: id,
          repositoryId: listed[name],
          query: { operation: "symbols", filePath: "index.ts" },
        });
        expect(JSON.parse(selected).checkoutPath).toBe(checkout);
      }
      yield* fs.remove(path.join(checkout, ".git"), { recursive: true });
      expect(choices(yield* query({ repositoryId: thread[name] }))).not.toHaveProperty(name);
      expect(reads).toEqual([checkout, checkout]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("reads nothing for a path or an id from another project or scope", () =>
    Effect.gen(function* () {
      const { checkouts, code, query, reads, theirs, theirThread } = yield* folder();
      const message = (text: string): string => JSON.parse(text).message;
      const project = ids(message(yield* query({ threadId: undefined })));
      const thread = ids(message(yield* query({})));
      const foreign = ids(
        message(yield* query({ projectId: theirs, threadId: undefined, repositoryId: "unknown" })),
      );
      const [foreignId] = Object.values(foreign);
      expect(foreignId).toBeDefined();
      // Withholding other projects' repositories only ever takes away from what plugins may read.
      const repositories = Option.getOrThrow(
        Context.getOption(code.context, FeatureProjectRepositories.FeatureProjectRepositories),
      );
      const granted = (projectFolder: boolean) =>
        repositories
          .threadRepositories({
            scope: { environmentId, projectId, threadId },
            threadCheckoutOnly: false,
            projectFolder,
          })
          .pipe(Effect.map((rows) => rows.map(({ id }) => id)));
      const wide = yield* granted(false);
      const narrow = yield* granted(true);
      expect(wide).toEqual(expect.arrayContaining(narrow));
      expect(narrow.toSorted()).toEqual(Object.values(thread).toSorted());
      for (const args of [
        { threadId: undefined, repositoryId: checkouts.alpha },
        { threadId: undefined, repositoryId: "alpha" },
        { threadId: undefined, repositoryId: foreignId },
        { threadId: undefined, repositoryId: thread.alpha },
        { repositoryId: project.alpha },
        { repositoryId: foreignId },
      ]) {
        const refused = yield* query(args);
        expect(refused).toContain("Nothing was queried");
        expect(Object.keys(ids(message(refused))).toSorted()).toEqual(["alpha", "beta", "sibling"]);
      }
      // A thread of another project never lends its own scope.
      const mismatch = yield* query({ threadId: theirThread, repositoryId: project.alpha });
      expect(JSON.parse(mismatch).code).not.toBeUndefined();
      expect(ids(message(mismatch))).toEqual({});
      expect(reads).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("reads a task's own worktrees, never the checkouts they came from", () =>
    Effect.gen(function* () {
      const { query, reads, taskRoot } = yield* folder(true);
      const { message } = JSON.parse(yield* query({}));
      expect(message).toContain("The thread folder is not a Git repository");
      // The task never included beta, so its original checkout is not offered instead.
      const listed = ids(message);
      expect(Object.keys(listed).toSorted()).toEqual(["alpha", "sibling"]);
      const worktrees = {
        alpha: `${taskRoot}/workspace/alpha`,
        sibling: `${taskRoot}/sibling`,
      };
      for (const [name, worktree] of Object.entries(worktrees)) {
        const result = yield* query({ repositoryId: listed[name] });
        expect(JSON.parse(result).checkoutPath).toBe(worktree);
      }
      expect(reads).toEqual(Object.values(worktrees));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("keeps the default checkout for a project that is one repository", () =>
    Effect.gen(function* () {
      const { query, reads, root, theirs, theirThread } = yield* folder();
      const own = `${root}/theirs`;
      for (const id of [undefined, theirThread]) {
        const result = yield* query({ projectId: theirs, threadId: id });
        expect(JSON.parse(result).checkoutPath).toBe(own);
      }
      expect(reads).toEqual([own, own]);
      // Its own failure is not mistaken for an ambiguous folder.
      expect(yield* query({ projectId: theirs, threadId: theirThread }, "broken")).toContain(
        "failed to answer",
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});
