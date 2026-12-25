#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type PluginCatalog as PluginCatalogResult,
  type PluginIntelligenceCapability,
  ProjectCodeQueryResult,
  ProjectId,
  ThreadId,
  WS_METHODS,
  WsProjectCodeRpcGroup,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { MinimumLogLevel } from "effect/References";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcTest from "effect/rpc/RpcTest";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";

import { makeThread, threadCreatedEvent } from "../testkit/PersistenceFixtures.ts";
import type * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../src/auth/RpcAuthorization.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { IssueService } from "../src/issue/IssueService.ts";
import * as RpcInstrumentation from "../src/observability/RpcInstrumentation.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import { planProjectCommand } from "../src/orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../src/persistence/Sqlite.ts";
import * as ContextCoordinator from "../src/plugins/ContextCoordinator.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as FeaturePluginInstaller from "../src/plugins/FeaturePluginInstaller.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as PeekabooAccess from "../src/plugins/PeekabooAccess.ts";
import * as PluginCatalog from "../src/plugins/PluginCatalog.ts";
import * as ProviderPluginInstaller from "../src/plugins/ProviderPluginInstaller.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { selectedConversationSummaryPlanner } from "../src/project/conversationSummaries/conversationSummaryPlanner.ts";
import * as CodeIntelligence from "../src/project/knowledge/CodeIntelligence.ts";
import * as FileHistory from "../src/project/knowledge/FileHistory.ts";
import { selectedFactSearchScoring } from "../src/project/knowledge/factSearchScoring.ts";
import { makeMemoryPlan } from "../src/project/knowledge/recallPlan.ts";
import * as ProviderDriverCatalog from "../src/provider/ProviderDriverCatalog.ts";
import { PullRequestService } from "../src/pullRequest/PullRequestService.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as TaskFolderStore from "../src/workspace/TaskFolderStore.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import { layerProjectCodeRpc } from "../src/ws.ts";

// Each phase is a separate process: an installed release is served on a private URL per start, and
// a federated container stays pinned to it for the life of the process, as after a real restart.
const PHASES = [
  "install",
  "selected",
  "unreadable",
  "switched-off",
  "disabled",
  "rolled-back",
] as const;
type Phase = (typeof PHASES)[number];

const pluginId = "tracedecay/workspace";
const environmentId = EnvironmentId.make("installed-intelligence-environment");
const projectId = ProjectId.make("installed-intelligence-project");
const threadId = ThreadId.make("installed-intelligence-thread");
const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthFilesystemReadScope];
const capabilities = ["code", "memory", "summaries"] as const;
const symbols = { operation: "symbols" as const, filePath: "src/defs.ts" };

const source = (second: string) =>
  `export function greet() {\n  return "hello";\n}\nexport function ${second}() {}\n`;

class IntelligenceCheckError extends Schema.TaggedError<IntelligenceCheckError>()(
  "IntelligenceCheckError",
  { phase: Schema.String, stage: Schema.String, cause: Schema.Defect() },
) {}

const check = (phase: Phase, stage: string, run: () => void) =>
  Effect.try({ try: run, catch: (cause) => new IntelligenceCheckError({ phase, stage, cause }) });

// Nothing from the developer's shell may choose plugins, and the official registry is never fetched.
const isolatedEnvironment = (root: string) =>
  Effect.map(HostProcess.Environment, (env) => ({
    PATH: env.PATH,
    SystemRoot: env.SystemRoot,
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    T3CODE_PLUGIN_REGISTRY_URL: "https://plugins.invalid/registry.json",
  }));

const exec = Effect.fn("InstalledIntelligence.exec")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string | undefined> } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(ChildProcess.make(command, args, options));
  const [output, code] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
    { concurrency: 2 },
  );
  if (code !== 0) {
    return yield* new IntelligenceCheckError({
      phase: "process",
      stage: [command, ...args].join(" "),
      cause: output,
    });
  }
  return output;
}, Effect.scoped);

const git = Effect.fn("InstalledIntelligence.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const env = yield* HostProcess.Environment;
  return yield* exec("git", args, {
    cwd,
    env: {
      PATH: env.PATH,
      SystemRoot: env.SystemRoot,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
});

interface Layout {
  readonly root: string;
  readonly home: string;
  readonly repo: string;
  readonly worktree: string;
  readonly database: string;
}

const layoutOf = Effect.fn("InstalledIntelligence.layout")(function* (root: string) {
  const path = yield* Path.Path;
  return {
    root,
    home: path.join(root, "home"),
    repo: path.join(root, "repo"),
    worktree: path.join(root, "worktree"),
    database: path.join(root, "host.sqlite"),
  } satisfies Layout;
});

const makeCheckouts = Effect.fn("InstalledIntelligence.makeCheckouts")(function* (layout: Layout) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(layout.repo, "src"), { recursive: true });
  yield* fs.writeFileString(path.join(layout.repo, symbols.filePath), source("separate"));
  yield* fs.writeFileString(
    path.join(layout.repo, "src/use.ts"),
    'import { greet } from "./defs";\nexport function caller() { return greet(); }\n',
  );
  const commit = (cwd: string, message: string) =>
    git(
      cwd,
      "-c",
      "user.name=Check",
      "-c",
      "user.email=check@example.invalid",
      "commit",
      "-qm",
      message,
    );
  yield* git(layout.repo, "init", "-q", "-b", "main");
  yield* git(layout.repo, "add", ".");
  yield* commit(layout.repo, "start");
  yield* git(layout.repo, "worktree", "add", "-q", "-b", "feature", layout.worktree);
  yield* fs.writeFileString(path.join(layout.worktree, symbols.filePath), source("worktreeOnly"));
  yield* git(layout.worktree, "add", ".");
  yield* commit(layout.worktree, "worktree");
});

const platformLayer = (layout: Layout) =>
  Layer.merge(ServerConfig.layerTest(layout.repo, layout.home), VcsProcess.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto),
    ),
  );

const hostLayer = (layout: Layout) => {
  const stores = Layer.mergeAll(
    FeatureStateStore.layer,
    EffectOutbox.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    ProjectStore.layer,
    ThreadViewers.layer,
    TaskFolderStore.layer,
    TurnItemPositionStore.layer,
    OrchestrationEventStore.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provideMerge(Sqlite.layerFromPath(layout.database)));
  const services = Layer.mergeAll(
    Layer.mock(PullRequestService)({}),
    Layer.mock(IssueService)({}),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ).pipe(Layer.provideMerge(stores));
  const events = FeatureHostLayers.layerEvents.pipe(
    Layer.provide(PeekabooAccess.layerTest(undefined)),
    Layer.provideMerge(services),
  );
  return DomainCommit.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DomainRegistry.layer,
        TaskRegistry.layer,
        FeatureHostLayers.layerProjects,
        EventSink.layerFromStoresWithDomains,
        ContextCoordinator.layer,
      ),
    ),
    Layer.provideMerge(events),
  );
};

// The same composition the server uses: the installed selection and saved choices feed the runtime.
const runtimeLayer = (layout: Layout) => {
  const runtime = FeatureRuntime.layer.pipe(
    Layer.provide(
      Layer.mock(ProviderDriverCatalog.ProviderDriverCatalog)({
        drivers: [],
        usageDrivers: [],
        providerPlugins: [],
      }),
    ),
    Layer.provideMerge(FeatureRuntime.layerInstalled),
    Layer.provideMerge(hostLayer(layout)),
  );
  const code = Layer.mergeAll(CodeIntelligence.layer, FileHistory.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(),
        GitVcsDriver.layerVcs,
        WorkspaceEntries.layer.pipe(Layer.provideMerge(WorkspacePaths.layer)),
      ),
    ),
  );
  return code.pipe(
    Layer.provideMerge(runtime),
    Layer.provideMerge(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );
};

const catalogLayer = (stateDir: string) =>
  PluginCatalog.layer(stateDir).pipe(
    Layer.provideMerge(
      Layer.merge(ProviderPluginInstaller.layer(stateDir), FeaturePluginInstaller.layer(stateDir)),
    ),
    Layer.provide(FetchHttpClient.layer),
  );

const intelligenceOf = (catalog: PluginCatalogResult) =>
  Object.fromEntries(
    (catalog.plugins.find((plugin) => plugin.pluginId === pluginId)?.intelligence ?? []).map(
      ({ capability, selected, overridden }) => [capability, { selected, overridden }],
    ),
  );

const selection = (selected: Partial<Record<PluginIntelligenceCapability, boolean>>) =>
  Object.fromEntries(
    capabilities.map((capability) => [
      capability,
      { selected: selected[capability] ?? false, overridden: false },
    ]),
  );

const seed = Effect.fn("InstalledIntelligence.seed")(function* (layout: Layout) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make("installed-intelligence-project-create");
  const event = yield* Effect.fromResult(
    planProjectCommand({
      command: {
        type: "project.create",
        commandId,
        projectId,
        title: "Installed intelligence",
        workspaceRoot: layout.repo,
      },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("installed-intelligence-project-created"),
      now,
    }),
  );
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event,
  });
  yield* sink.write({
    events: [
      threadCreatedEvent(
        "installed-intelligence-thread-created",
        makeThread(threadId, now, {
          projectId,
          title: "Saved thread on a worktree",
          branch: "feature",
          worktreePath: layout.worktree,
        }),
      ),
    ],
  });
});

const wsQuery = Effect.fn("InstalledIntelligence.wsQuery")(function* (
  input: { readonly projectId: ProjectId; readonly threadId?: ThreadId },
  sessionScopes: ReadonlyArray<(typeof scopes)[number]> = scopes,
) {
  const session = {
    sessionId: AuthSessionId.make("installed-intelligence-session"),
    scopes: sessionScopes,
    subject: "fixture",
    method: "bearer-access-token",
  } satisfies EnvironmentAuth.AuthenticatedSession;
  const client = yield* RpcTest.makeClient(
    WsProjectCodeRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerProjectCodeRpc(session),
        RpcAuthorization.layer(sessionScopes),
        RpcInstrumentation.makeRpcInstrumentationLayer({
          userAgent: undefined,
          surface: undefined,
        }),
      ),
    ),
  );
  const result = yield* client[WS_METHODS.projectCodeQuery]({ ...input, query: symbols });
  // RpcTest skips serialization. The answer must still survive the wire schema as JSON.
  const wire = Schema.fromJsonString(Schema.toCodecJson(ProjectCodeQueryResult));
  return yield* Schema.decodeEffect(wire)(yield* Schema.encodeEffect(wire)(result));
});

const curation = {
  operation: "curation" as const,
  candidates: [
    {
      protected: false,
      verifiedSources: 1,
      citedSources: 1,
      irrelevant: 0,
      helpful: 1,
      unhelpful: 0,
    },
    {
      protected: false,
      verifiedSources: 1,
      citedSources: 1,
      irrelevant: 0,
      helpful: 0,
      unhelpful: 1,
    },
  ],
};

// A container entry that would fail if the host fell back to it instead of the selected plugin.
const absentContainer = "/nonexistent/installed-intelligence-container.cjs";

const searchScores = Effect.gen(function* () {
  const score = yield* selectedFactSearchScoring;
  if (!score) return undefined;
  const fact = {
    lexical: 1,
    tokenOverlap: 1,
    holographic: 1,
    trust: 1,
    temporalDecay: 1,
    reinforcement: 1,
  };
  return yield* score(projectId, [
    { ...fact, trust: 0.5 },
    { ...fact, lexical: 0, tokenOverlap: 0 },
    { ...fact, reinforcement: 1.5 },
  ]);
});

const summaryPlans = Effect.gen(function* () {
  const planner = yield* selectedConversationSummaryPlanner;
  if (!planner) return undefined;
  const createdAt = yield* DateTime.now;
  const settled = Array.from({ length: 9 }, (_, index) => ({
    ref: {
      kind: "message" as const,
      threadId,
      messageId: MessageId.make(`fixture-${index}`),
      digest: "d".repeat(64),
    },
    text: "an example reply",
    role: "assistant" as const,
    createdAt,
  }));
  const plan = yield* planner.planGeneration({
    projectId,
    threadId,
    settled,
    covered: new Set(),
    roots: [],
  });
  return {
    chunks: plan.chunks.map((chunk) => chunk.length),
    scores: yield* planner.score(projectId, {
      weights: [1],
      averageChars: 2,
      documents: [{ chars: 2, frequencies: [1] }],
    }),
    expansion: yield* planner.expand(projectId, [3, null, 7], 5),
    groups: yield* planner.handoff(projectId, [3, 1, 1], 2),
  };
});

const decodeManifest = Schema.decodeUnknownEffect(
  Schema.Struct({ releaseId: Schema.NonEmptyString }),
);

const readJson = (file: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(file)),
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))),
  );

const runPhase = Effect.fn("InstalledIntelligence.phase")(function* (
  phase: Phase,
  layout: Layout,
  distribution: string,
  pin: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const { releaseId } = yield* decodeManifest(
    yield* readJson(path.join(distribution, "federation-artifacts.json")),
  );
  const choicesFile = path.join(stateDir, "feature-artifacts", "intelligence.json");
  const keptChoices = path.join(layout.root, "intelligence.json.saved");
  const catalog = yield* PluginCatalog.PluginCatalog;
  const installer = yield* FeaturePluginInstaller.FeaturePluginInstaller;
  const choose = (capability: PluginIntelligenceCapability, selected: boolean) =>
    catalog.change({ action: "setIntelligencePlugin", pluginId, capability, selected });
  const runtimeServices = runtimeLayer(layout);
  const withRuntime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provide(runtimeServices));

  const draft = { projectId };
  const saved = { projectId, threadId };

  switch (phase) {
    case "install": {
      yield* makeCheckouts(layout);
      yield* seed(layout).pipe(Effect.provide(hostLayer(layout)));
      const before = yield* catalog.list();
      yield* check(phase, "nothing installed", () =>
        NodeAssert.equal(
          before.plugins.find((plugin) => plugin.pluginId === pluginId),
          undefined,
        ),
      );
      const active = yield* installer.enable(distribution, pin);
      yield* check(phase, "enable the installed distribution", () =>
        NodeAssert.deepStrictEqual(
          active.plugins.map(({ enabled, release }) => [
            enabled,
            release.pluginId,
            release.releaseId,
          ]),
          [[true, pluginId, releaseId]],
        ),
      );
      const offered = yield* catalog.list();
      yield* check(phase, "all three choices are offered and off", () =>
        NodeAssert.deepStrictEqual(intelligenceOf(offered), selection({})),
      );
      for (const capability of capabilities) {
        const changed = yield* choose(capability, true);
        yield* check(phase, `select ${capability}`, () => {
          NodeAssert.equal(changed.restartRequired, true);
          NodeAssert.equal(intelligenceOf(changed)[capability]?.selected, true);
        });
      }
      const saved = yield* readJson(choicesFile);
      yield* check(phase, "saved choices", () =>
        NodeAssert.deepStrictEqual(saved, {
          format: 1,
          choices: { code: pluginId, memory: pluginId, summaries: pluginId },
        }),
      );
      return `Installed ${releaseId} and saved code, memory and summary choices through the catalog.`;
    }
    case "selected": {
      const listed = yield* catalog.list();
      const installed = yield* installer.status("active", { checkCompanions: false });
      const release = installed?.plugins.find((p) => p.release.pluginId === pluginId)?.release;
      const offersScoring =
        release &&
        "operations" in release &&
        release.providedServices?.some(({ token }) => token.id === "t3/project-memory-search");
      yield* check(phase, "choices survive restart", () => {
        NodeAssert.equal(listed.restartRequired, false);
        NodeAssert.deepStrictEqual(
          intelligenceOf(listed),
          selection({ code: true, memory: true, summaries: true }),
        );
      });
      const observed = yield* withRuntime(
        Effect.gen(function* () {
          const runtime = yield* FeatureRuntime.FeatureRuntime;
          const entry = runtime.catalog.find((row) => row.pluginId === pluginId);
          const code = yield* CodeIntelligence.CodeIntelligence;
          const draftResult = yield* wsQuery(draft);
          const savedResult = yield* wsQuery(saved);
          const denied = yield* wsQuery(draft, [AuthOrchestrationReadScope]).pipe(Effect.flip);
          const plan = yield* makeMemoryPlan(absentContainer);
          const decisions = plan ? yield* plan(projectId, curation, () => true) : undefined;
          return {
            entry,
            draftResult,
            savedResult,
            denied,
            decisions,
            builtInIndex: yield* code.hasCheckoutIndex(layout.repo),
            summaries: yield* summaryPlans,
            scores: yield* searchScores,
          };
        }),
      );
      yield* check(phase, "activated", () => {
        NodeAssert.equal(observed.entry?.available, true);
        NodeAssert.equal(observed.entry?.releaseId, releaseId);
      });
      yield* check(phase, "draft reads the project root through the plugin", () => {
        NodeAssert.equal(observed.draftResult.checkoutPath, layout.repo);
        NodeAssert.deepStrictEqual(
          observed.draftResult.nodes.map((node) => node.name),
          ["greet", "separate"],
        );
      });
      yield* check(phase, "saved thread reads its own worktree through the plugin", () => {
        NodeAssert.equal(observed.savedResult.checkoutPath, layout.worktree);
        NodeAssert.deepStrictEqual(
          observed.savedResult.nodes.map((node) => node.name),
          ["greet", "worktreeOnly"],
        );
      });
      yield* check(phase, "a caller without filesystem read is refused", () =>
        NodeAssert.deepStrictEqual(
          [
            observed.denied._tag,
            "requiredPermission" in observed.denied && observed.denied.requiredPermission,
          ],
          ["EnvironmentAuthorizationError", AuthFilesystemReadScope],
        ),
      );
      yield* check(phase, "memory planner answers through the activated plugin", () =>
        NodeAssert.deepStrictEqual(observed.decisions, [
          { index: 1, eligible: true },
          { index: 0, eligible: false },
        ]),
      );
      yield* check(phase, "search uses the scorer when the installed release declares it", () =>
        NodeAssert.deepStrictEqual(observed.scores, offersScoring ? [0.5, 0.3, 1.5] : undefined),
      );
      yield* check(phase, "summary generation and retrieval use the installed plugin", () => {
        NodeAssert.equal(observed.builtInIndex, false);
        NodeAssert.deepStrictEqual(observed.summaries, {
          chunks: [9],
          scores: [1],
          expansion: [3, 0, 2],
          groups: [2, 1],
        });
      });
      yield* fs.copyFile(choicesFile, keptChoices);
      yield* fs.writeFileString(choicesFile, "{not json");
      return "The plugin answered draft and saved thread queries and planned memory and summaries after restart.";
    }
    case "unreadable": {
      const listed = yield* catalog.list();
      yield* check(phase, "the catalog offers recovery without inventing choices", () => {
        NodeAssert.match(listed.intelligenceProblem?.message ?? "", /intelligence\.json/);
        NodeAssert.equal(listed.intelligenceProblem?.canReset, true);
        NodeAssert.deepStrictEqual(intelligenceOf(listed), {});
      });
      const observed = yield* withRuntime(
        Effect.gen(function* () {
          const code = yield* CodeIntelligence.CodeIntelligence;
          const failed = yield* wsQuery(draft).pipe(Effect.flip);
          const plan = yield* makeMemoryPlan(absentContainer);
          const planned = plan
            ? yield* plan(projectId, curation, () => true).pipe(Effect.flip)
            : undefined;
          return { failed, planned, builtInIndex: yield* code.hasCheckoutIndex(layout.repo) };
        }),
      );
      yield* check(phase, "queries fail closed instead of using the built-in index", () => {
        NodeAssert.equal(observed.failed._tag, "analysis-failed");
        NodeAssert.match(observed.failed.settingsProblem ?? "", /intelligence\.json/);
        NodeAssert.equal(observed.failed.plugin, undefined);
        NodeAssert.equal(observed.builtInIndex, false);
        NodeAssert.equal(observed.planned?._tag, "FeatureServiceError", String(observed.planned));
      });
      const recovered = yield* catalog.change({ action: "resetInvalidIntelligence" });
      yield* check(phase, "reset restores defaults on restart", () => {
        NodeAssert.equal(recovered.intelligenceProblem, undefined);
        NodeAssert.equal(recovered.restartRequired, true);
        NodeAssert.deepStrictEqual(intelligenceOf(recovered), selection({}));
      });
      yield* fs.copyFile(keptChoices, choicesFile);
      const changed = yield* choose("code", false);
      yield* check(phase, "turn code search off", () => {
        NodeAssert.equal(changed.restartRequired, true);
        NodeAssert.deepStrictEqual(
          intelligenceOf(changed),
          selection({ memory: true, summaries: true }),
        );
      });
      return "An unreadable choice file failed code and memory planning closed, then the restored file switched code off.";
    }
    case "switched-off": {
      const listed = yield* catalog.list();
      yield* check(phase, "code switch stays off after restart", () => {
        NodeAssert.equal(listed.restartRequired, false);
        NodeAssert.deepStrictEqual(
          intelligenceOf(listed),
          selection({ memory: true, summaries: true }),
        );
      });
      const observed = yield* withRuntime(
        Effect.gen(function* () {
          const code = yield* CodeIntelligence.CodeIntelligence;
          yield* code.refresh(draft);
          const draftResult = yield* wsQuery(draft);
          const plan = yield* makeMemoryPlan(absentContainer);
          const decisions = plan ? yield* plan(projectId, curation, () => true) : undefined;
          return {
            draftResult,
            decisions,
            builtInIndex: yield* code.hasCheckoutIndex(layout.repo),
          };
        }),
      );
      yield* check(phase, "drafts use the built-in index again", () => {
        NodeAssert.equal(observed.draftResult.checkoutPath, layout.repo);
        NodeAssert.deepStrictEqual(observed.draftResult.nodes.map((node) => node.name).toSorted(), [
          "greet",
          "separate",
        ]);
        NodeAssert.equal(observed.builtInIndex, true);
      });
      yield* check(phase, "memory planning stays on the plugin", () =>
        NodeAssert.equal(observed.decisions?.length, 2),
      );
      const disabled = yield* catalog.change({ action: "disable", pluginId });
      yield* check(phase, "disable the plugin", () => {
        NodeAssert.equal(disabled.restartRequired, true);
        // Disabling keeps the plugin in the selection, so its remaining choices stay saved.
        NodeAssert.deepStrictEqual(
          intelligenceOf(disabled),
          selection({ memory: true, summaries: true }),
        );
      });
      return "With code switched off, drafts used the built-in index while memory stayed on the plugin. Disabled the plugin.";
    }
    case "disabled": {
      const listed = yield* catalog.list();
      const savedChoices = yield* readJson(choicesFile);
      yield* check(phase, "disabled plugin keeps its remaining choices", () => {
        NodeAssert.equal(listed.restartRequired, false);
        NodeAssert.deepStrictEqual(savedChoices, {
          format: 1,
          choices: { memory: pluginId, summaries: pluginId },
        });
        NodeAssert.equal(listed.canRollback.feature, true);
      });
      const observed = yield* withRuntime(
        Effect.gen(function* () {
          const runtime = yield* FeatureRuntime.FeatureRuntime;
          const code = yield* CodeIntelligence.CodeIntelligence;
          const plan = yield* makeMemoryPlan(absentContainer);
          return {
            entry: runtime.catalog.find((row) => row.pluginId === pluginId),
            summary: yield* summaryPlans.pipe(Effect.flip),
            scoring: yield* searchScores.pipe(Effect.flip),
            planned: plan
              ? yield* plan(projectId, curation, () => true).pipe(Effect.flip)
              : undefined,
            draftResult: yield* code.refresh(draft).pipe(Effect.andThen(wsQuery(draft))),
          };
        }),
      );
      yield* check(phase, "a disabled plugin answers nothing", () => {
        NodeAssert.notEqual(observed.entry?.available, true);
        NodeAssert.equal(observed.summary.reason, "unavailable");
        NodeAssert.equal(observed.scoring._tag, "FeatureServiceError");
        NodeAssert.equal(observed.planned?._tag, "FeatureServiceError", String(observed.planned));
        NodeAssert.equal(observed.draftResult.checkoutPath, layout.repo);
      });
      const rolledBack = yield* catalog.change({ action: "rollback", kind: "feature" });
      yield* check(phase, "roll back", () => NodeAssert.equal(rolledBack.restartRequired, true));
      return "Memory planning failed while the plugin was disabled and drafts stayed built-in. Rolled back the selection.";
    }
    case "rolled-back": {
      const listed = yield* catalog.list();
      yield* check(phase, "rollback re-enables the plugin with the same choices", () => {
        NodeAssert.equal(listed.restartRequired, false);
        NodeAssert.deepStrictEqual(
          intelligenceOf(listed),
          selection({ memory: true, summaries: true }),
        );
      });
      const observed = yield* withRuntime(
        Effect.gen(function* () {
          const runtime = yield* FeatureRuntime.FeatureRuntime;
          const code = yield* CodeIntelligence.CodeIntelligence;
          const plan = yield* makeMemoryPlan(absentContainer);
          return {
            entry: runtime.catalog.find((row) => row.pluginId === pluginId),
            decisions: plan ? yield* plan(projectId, curation, () => true) : undefined,
            savedResult: yield* code.refresh(saved).pipe(Effect.andThen(wsQuery(saved))),
          };
        }),
      );
      yield* check(phase, "routing after rollback", () => {
        NodeAssert.equal(observed.entry?.available, true);
        NodeAssert.equal(observed.decisions?.length, 2);
        NodeAssert.equal(observed.savedResult.checkoutPath, layout.worktree);
        NodeAssert.deepStrictEqual(observed.savedResult.nodes.map((node) => node.name).toSorted(), [
          "greet",
          "worktreeOnly",
        ]);
      });
      return "Rollback restored plugin memory planning and kept the saved thread on its built-in worktree index.";
    }
  }
});

const phaseProgram = Effect.fn("InstalledIntelligence.phaseProgram")(
  (phase: Phase, root: string, distribution: string, pin: string) =>
    Effect.gen(function* () {
      const layout = yield* layoutOf(root);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return yield* runPhase(phase, layout, distribution, pin).pipe(
        Effect.provide(catalogLayer(stateDir)),
      );
    }).pipe(
      Effect.flatMap(Console.log),
      Effect.provide(Layer.unwrap(Effect.map(layoutOf(root), platformLayer))),
      Effect.provideServiceEffect(HostProcess.Environment, isolatedEnvironment(root)),
      Effect.provideService(MinimumLogLevel, "Warn"),
      Effect.scoped,
    ),
);

export const runAll = Effect.fn("InstalledIntelligence.runAll")(function* (
  distribution: string,
  pin: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.resolve(distribution);
  yield* check("install", "distribution", () =>
    NodeAssert.match(pin, /^[0-9a-f]{64}$/, "--pin must be the distribution's SHA-256."),
  );
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-installed-intelligence-" }),
  );
  const executable = yield* HostProcess.ExecutablePath;
  const env = yield* isolatedEnvironment(root);
  for (const phase of PHASES) {
    const output = yield* exec(
      executable,
      [
        import.meta.filename,
        "--distribution",
        directory,
        "--pin",
        pin,
        "--phase",
        phase,
        "--root",
        root,
      ],
      { cwd: root, env },
    ).pipe(
      Effect.mapError(
        (error) =>
          new IntelligenceCheckError({
            phase,
            stage: "process",
            cause: error._tag === "IntelligenceCheckError" ? error.cause : error,
          }),
      ),
    );
    yield* Console.log(`${phase}: ${output.trim()}`);
  }
  yield* Console.log("Installed intelligence check passed.");
});

const command = Command.make(
  "check-installed-intelligence",
  {
    distribution: Flag.Directory("distribution", { mustExist: true }).pipe(
      Flag.withDescription("Installed feature distribution containing federation-artifacts.json."),
      Flag.withFallbackConfig(Config.String("T3_INTELLIGENCE_DISTRIBUTION")),
    ),
    pin: Flag.String("pin").pipe(
      Flag.withDescription("SHA-256 of the distribution's federation-artifacts.json."),
      Flag.withFallbackConfig(Config.String("T3_INTELLIGENCE_PIN")),
    ),
    phase: Flag.Literals("phase", PHASES).pipe(Flag.withHidden, Flag.optional),
    root: Flag.String("root").pipe(Flag.withHidden, Flag.optional),
  },
  ({ distribution, pin, phase, root }) =>
    Option.isSome(phase) && Option.isSome(root)
      ? phaseProgram(phase.value, root.value, distribution, pin)
      : runAll(distribution, pin),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(SecureRandom.layerWebCrypto, NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
