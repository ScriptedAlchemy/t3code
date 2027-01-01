import { expect, it } from "effect-rstest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProjectCodeQueryResult } from "@t3tools/contracts/projectCode";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import type * as Tool from "effect/ai/Tool";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as FeatureRuntime from "../../plugins/FeatureRuntime.ts";
import * as CodeIntelligence from "../../project/knowledge/CodeIntelligence.ts";
import * as FileHistory from "../../project/knowledge/FileHistory.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { liveThreadShell } from "../McpToolAccess.testkit.ts";
import * as ProjectCodeHandlers from "./projectCode/handlers.ts";
import { ProjectCodeToolkit } from "./projectCode/tools.ts";

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const caller = (
  access: McpInvocationContext.McpClientCaller["access"] = "full-access",
): McpInvocationContext.McpInvocationScope => ({
  environmentId: here,
  requestNamespace: "client:intelligence-test",
  thread: undefined,
  client: { sessionId: "intelligence-test", label: "Agent", access },
  capabilities: new Set(["orchestration", "project-code"]),
  issuedAt: 0,
});
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "intelligence-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "intelligence-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

interface Forwarded {
  readonly tool: string;
  readonly environmentId: EnvironmentId;
  readonly input: unknown;
}
const registration = Layer.mergeAll(
  McpHttpServer.toolkitRegistration(ProjectCodeToolkit, ProjectCodeHandlers.layer),
).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer));

const server = (
  forwarded: Array<Forwarded>,
  code = Layer.mock(CodeIntelligence.CodeIntelligence)({}),
  peerAnswer?: ProjectCodeQueryResult,
) =>
  registration.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        code,
        Layer.mock(FileHistory.FileHistory)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        }),
      ),
    ),
    Layer.provide(
      Layer.mock(PeerForwarding.PeerForwarding)({
        call: (_scope, tool, environmentId, input) => {
          forwarded.push({ tool: tool.name, environmentId, input });
          if (peerAnswer && tool.name === "t3_project_code_query")
            return Effect.succeed(peerAnswer as Tool.Success<typeof tool>);
          // No local domain service should execute for a remote request.
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "invalid_request", message: "forwarded" }),
          );
        },
      }),
    ),
  );

const call = (name: string, input: Record<string, unknown>, scope = caller()) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((service) => service.callTool({ name, arguments: input })),
    Effect.map(({ content }) =>
      content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

it.effect.each([
  [
    "t3_project_code_query",
    {
      projectId: "project",
      threadId: "thread",
      repositoryId: `${"a".repeat(64)}.${"b".repeat(64)}`,
      query: { operation: "status" },
    },
  ],
  ["t3_project_code_query", { projectId: "project", query: { operation: "status" } }],
  ["t3_project_file_history", { projectId: "project", path: "src/cache.ts" }],
] as const)("routes %s to its selected environment before reading local ids", ([tool, input]) =>
  Effect.gen(function* () {
    const forwarded: Array<Forwarded> = [];
    const args = { ...input, environmentId: there };
    const result = yield* call(tool, args).pipe(Effect.provide(server(forwarded)));
    expect(result).toContain("forwarded");
    expect(forwarded).toEqual([{ tool, environmentId: there, input: args }]);
  }),
);

it.effect.each([undefined, here, there])(
  "does not borrow a peer's filesystem access for a code query to %s",
  (environmentId) =>
    Effect.gen(function* () {
      const forwarded: Array<Forwarded> = [];
      const result = yield* call(
        "t3_project_code_query",
        {
          projectId: "project",
          query: { operation: "status" },
          ...(environmentId === undefined ? {} : { environmentId }),
        },
        { ...caller(), capabilities: new Set(["orchestration"]) },
      ).pipe(Effect.provide(server(forwarded)));
      expect(result).toContain("capability_denied");
      expect(result).toContain("filesystem:read");
      expect(forwarded).toEqual([]);
    }),
);

const pluginAnswer: ProjectCodeQueryResult = {
  operation: "status",
  checkoutPath: "/checkout",
  matches: [],
  nodes: [],
  edges: [],
  files: [{ path: "src/from-selected-plugin.ts" }],
  unresolvedReferences: [],
  selection: { state: "not-required", candidates: [] },
  sourceDigests: [],
  stats: null,
  coverage: {
    state: "complete",
    catalogRevision: "test",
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
    limitations: [],
  },
};

const decodePluginAnswer = Schema.decodeUnknownSync(ProjectCodeQueryResult);

it.effect.each([
  {
    name: "no project outside a thread",
    access: "read-only",
    omitProject: true,
    dispatches: false,
    failure: { code: "invalid_request", message: "projectId" },
  },
  { name: "full-access project", access: "full-access", dispatches: true },
  { name: "read-only worktree", access: "read-only", threadId: "thread", dispatches: true },
  {
    name: "no filesystem grant",
    access: "read-only",
    capabilities: ["orchestration"],
    dispatches: false,
    failure: { code: "capability_denied", message: "does not have filesystem:read" },
  },
  {
    name: "no orchestration grant",
    access: "read-only",
    capabilities: ["project-code"],
    dispatches: false,
    failure: { code: "capability_denied", message: "cannot control threads" },
  },
  {
    name: "revoked before dispatch",
    access: "full-access",
    revoked: true,
    dispatches: false,
    failure: { code: "capability_denied", message: "Plugin code queries need filesystem:read" },
  },
  {
    name: "revoked during dispatch",
    access: "read-only",
    threadId: "thread",
    revokeOnRead: true,
    dispatches: true,
    failure: { code: "capability_denied", message: "Plugin code queries need filesystem:read" },
  },
  {
    name: "plugin replaced during dispatch",
    access: "read-only",
    threadId: "thread",
    replaceOnRead: true,
    dispatches: true,
    failure: { code: "orchestration_error", message: "installed but not running" },
  },
  {
    name: "no selected plugin",
    access: "read-only",
    unconfigured: true,
    dispatches: false,
    failure: { code: "orchestration_error", message: "No code search plugin is selected" },
  },
] as const)("checks the receiving environment for linked code queries: $name", (row) =>
  Effect.gen(function* () {
    let sessionCurrent = !("revoked" in row);
    let pluginCurrent = true;
    let reads = 0;
    const answer = Effect.sync(() => {
      reads += 1;
      if ("revokeOnRead" in row) sessionCurrent = false;
      if ("replaceOnRead" in row) pluginCurrent = false;
      return pluginAnswer;
    });
    const code = Layer.mock(CodeIntelligence.CodeIntelligence)({
      query: (input, { read }) =>
        read({ ...input, checkoutPath: "/checkout", threadId: input.threadId }).pipe(
          Effect.map(decodePluginAnswer),
        ),
    });
    const runtime = Layer.succeed(FeatureRuntime.FeatureRuntime, {
      ...(yield* FeatureRuntime.FeatureRuntime.pipe(Effect.provide(FeatureRuntime.layerEmpty))),
      get catalog() {
        return [
          {
            pluginId: "example/code",
            releaseId: "v1",
            hostApiVersion: "1",
            available: true,
            generation: pluginCurrent ? "one" : "two",
            operations: [
              {
                localId: "code-query",
                version: "1",
                scope: "thread" as const,
                access: "read" as const,
              },
            ],
          },
        ];
      },
      queryProjectRoot: () => answer,
      invoke: ({ requestId }) => Effect.map(answer, (value) => ({ requestId, value })),
    });
    const scope = caller(row.access);
    const result = yield* call(
      "t3_project_code_query",
      {
        ...(!("omitProject" in row) && { projectId: "project" }),
        ...("threadId" in row && { threadId: row.threadId }),
        query: { operation: "status" },
      },
      {
        ...scope,
        client: { ...scope.client!, linked: true },
        isSessionCurrent: Effect.sync(() => sessionCurrent),
        ...("capabilities" in row && { capabilities: new Set(row.capabilities) }),
      },
    ).pipe(
      Effect.provide(server([], code).pipe(Layer.provide(runtime))),
      Effect.provideService(
        HostProcess.Environment,
        "unconfigured" in row ? {} : { T3CODE_PROJECT_CODE_PLUGIN: "example/code" },
      ),
    );
    if ("failure" in row) {
      expect(JSON.parse(result)).toMatchObject({
        code: row.failure.code,
        message: expect.stringContaining(row.failure.message),
      });
      expect(result).not.toContain("src/from-selected-plugin.ts");
    } else {
      expect(JSON.parse(result)).toEqual(pluginAnswer);
    }
    expect(reads).toBe(row.dispatches ? 1 : 0);
  }),
);

it.effect("refuses a project worker read outside the calling provider's project", () =>
  Effect.gen(function* () {
    const shell = liveThreadShell(ThreadId.make("thread"));
    const result = yield* call(
      "t3_project_code_query",
      { projectId: "another-project", query: { operation: "status" } },
      {
        ...caller(),
        client: undefined,
        thread: {
          threadId: shell.id,
          providerSessionId: "session",
          providerInstanceId: shell.providerInstanceId,
        },
      },
    ).pipe(
      Effect.provide(server([])),
      Effect.provideService(HostProcess.Environment, {
        T3CODE_PROJECT_CODE_PLUGIN: "example/code",
      }),
    );
    expect(result).toContain("capability_denied");
    expect(result).toContain("own active project");
  }),
);

it.effect("binds an untargeted graph query to the provider's own checkout", () =>
  Effect.gen(function* () {
    const shell = liveThreadShell(ThreadId.make("worktree-thread"));
    const code = Layer.mock(CodeIntelligence.CodeIntelligence)({
      query: (input) => {
        expect(input).toMatchObject({ projectId: shell.projectId, threadId: shell.id });
        return Effect.succeed(decodePluginAnswer(pluginAnswer));
      },
    });
    const result = yield* call(
      "t3_project_code_query",
      { query: { operation: "status" } },
      {
        ...caller(),
        client: undefined,
        thread: {
          threadId: shell.id,
          providerSessionId: "session",
          providerInstanceId: shell.providerInstanceId,
        },
      },
    ).pipe(
      Effect.provide(server([], code)),
      Effect.provideService(HostProcess.Environment, {
        T3CODE_PROJECT_CODE_PLUGIN: "example/code",
      }),
    );
    expect(JSON.parse(result)).toEqual(pluginAnswer);
  }),
);

it.effect("sends providers one compact graph with evidence and keeps explicit JSON intact", () =>
  Effect.gen(function* () {
    const shell = liveThreadShell(ThreadId.make("graph-thread"));
    const selected = {
      id: "symbol.".padEnd(100, "x"),
      path: "src/ui.ts",
      name: "open",
      qualifiedName: "src/ui.ts::open",
      kind: "function",
      language: "typescript",
      startLine: 8,
      endLine: 14,
      startColumn: 0,
      endColumn: 1,
      signature: null,
      isExported: true,
    };
    const helper = {
      ...selected,
      id: "helper",
      name: "load",
      qualifiedName: "src/ui.ts::load",
      startLine: 2,
      endLine: 5,
    };
    const site = {
      from: selected.id,
      name: "click",
      kind: "calls",
      filePath: selected.path,
      language: selected.language,
      line: 11,
      column: 3,
      candidates: [],
    };
    const answer = decodePluginAnswer({
      ...pluginAnswer,
      operation: "callees",
      nodes: [selected, helper],
      files: [{ path: selected.path }],
      selection: { state: "matched", candidates: [selected] },
      unresolvedReferences: [site, { ...site, from: helper.id, line: 3 }],
      edges: [
        {
          source: selected.id,
          target: helper.id,
          kind: "calls",
          confidence: null,
          resolvedBy: "name",
          provenance: "heuristic",
          evidenceGrade: "heuristic-candidate",
          line: 10,
          column: 1,
          referenceName: "load",
          candidateTargets: [],
        },
      ],
      coverage: {
        ...pluginAnswer.coverage,
        state: "partial",
        resultLimitReached: true,
        limitations: ["Missing files"],
      },
      sourceDigests: [{ path: selected.path, digest: "", verified: false }],
    });
    const code = Layer.mock(CodeIntelligence.CodeIntelligence)({
      query: () => Effect.succeed(answer),
    });
    const invoke = (format?: "json", remote = false) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((service) =>
          service.callTool({
            name: "t3_project_code_query",
            arguments: {
              query: { operation: "callees", symbol: { name: "open" } },
              ...(format && { format }),
              ...(remote && { environmentId: there, projectId: "remote-project" }),
            },
          }),
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...caller(),
          client: undefined,
          thread: {
            threadId: shell.id,
            providerSessionId: "session",
            providerInstanceId: shell.providerInstanceId,
          },
        }),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        Effect.provide(server([], code, answer)),
        Effect.provideService(HostProcess.Environment, {
          T3CODE_PROJECT_CODE_PLUGIN: "example/code",
        }),
      );
    const compact = yield* invoke();
    const text = compact.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    expect(compact.structuredContent).toEqual(JSON.parse(text));
    expect(text).not.toContain(selected.id);
    for (const detail of [
      "src/ui.ts:8-14",
      "heuristic-candidate/name",
      "Unresolved in #1",
      "Unresolved in #2",
      "result limit reached",
      "Missing files",
      "Unverified src/ui.ts",
    ])
      expect(text).toContain(detail);
    expect(text.length).toBeLessThan(JSON.stringify(answer).length / 2);
    expect((yield* invoke("json")).structuredContent).toEqual(answer);
    expect((yield* invoke(undefined, true)).structuredContent).toEqual(compact.structuredContent);
    expect((yield* invoke("json", true)).structuredContent).toEqual(answer);
  }),
);
