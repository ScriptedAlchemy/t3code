import * as ProjectStore from "./ProjectStore.ts";
import { EventId } from "@t3tools/contracts/baseSchemas";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as WorktreeBranches from "./WorktreeBranches.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { assert, it } from "effect-rstest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  EnvironmentId,
  ScheduledTaskId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadProjectionJson } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

const readyCodexProvider: ServerProvider = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const encodeThreadProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
interface LaunchFixtureOptions {
  readonly providers?: ServerProvider[];
  readonly branchSynced?: Deferred.Deferred<void>;
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    manualScheduling: true,
    baseDir: options.workspaceRoot,
    ...(options.providers
      ? { providerRegistry: ProviderRegistryMock.layer(options.providers) }
      : {}),
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effectDiscard(
      Effect.flatMap(ProjectStore.ProjectStoreV2, (store) =>
        store.apply({
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          sequence: 1,
          eventId: EventId.make("event-launch-project-created"),
          type: "project.created",
          payload: {
            projectId,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: project.defaultModelSelection,
            scripts: [],
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        }),
      ),
    ),
    Layer.effect(
      WorktreeBranches.WorktreeBranches,
      Effect.map(WorktreeBranches.WorktreeBranches, (branches) => ({
        ...branches,
        sync: (input: Parameters<typeof branches.sync>[0]) =>
          branches
            .sync(input)
            .pipe(
              Effect.ensuring(
                options.branchSynced
                  ? Deferred.succeed(options.branchSynced, undefined)
                  : Effect.void,
              ),
            ),
      })),
    ),
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

// A client repeats the ids of a launch whose answer it lost, and moves to the next command id only
// when the server says that it rejected one.
it.live(
  "a repeated launch goes on where the first one stopped, with one worktree and one setup",
  () =>
    withGitRepo("launch-repeated-", ({ repo }) => {
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () => Effect.succeed({ status: "no-script" as const }),
      });
      return Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const emptyThread = (thread: string) =>
          launches.launch(launchInput({ command: `${thread}:create`, thread }));
        const request = (thread: string, command: string) => ({
          ...launchInput({
            command,
            thread,
            message: "Start here",
            workspace: { type: "worktree", baseRef: "main" },
          }),
          reuseExistingThread: true,
        });
        const startedOnce = Effect.fn(function* (threadId: ThreadId, setups: number) {
          const settled = yield* preparationSettled(threadId);
          assert.equal(settled.runs.length, 1);
          assert.equal(settled.runs[0]?.status, "starting");
          assert.equal(settled.messages.length, 1);
          assert.equal(fixture.setupCalls.length, setups);
          assert.equal(new Set(fixture.setupCalls.map((call) => call.worktreePath)).size, setups);
        });

        // The server claimed the thread, then stopped before the message.
        const claimed = yield* emptyThread("thread:claimed");
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:claimed"),
          threadId: claimed.threadId,
          expectedEmpty: true,
        });
        yield* launches.launch(request("thread:claimed", "command:claimed"));
        yield* startedOnce(claimed.threadId, 1);
        // The answer was lost after all of it was done.
        const repeated = yield* launches.launch(request("thread:claimed", "command:claimed"));
        assert.isTrue(repeated.resumed);
        yield* startedOnce(claimed.threadId, 1);

        // The server rejected the message's own command. Its next id starts the same thread.
        const rejected = yield* emptyThread("thread:rejected");
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:rejected:initial-message"),
            threadId: claimed.threadId,
            expectedEmpty: true,
          })
          .pipe(Effect.flip);
        const again = yield* launches
          .launch(request("thread:rejected", "command:rejected"))
          .pipe(Effect.flip);
        assert.equal(again._tag, "ThreadLaunchError");
        const answer = again._tag === "ThreadLaunchError" ? again.cause : undefined;
        assert.equal(
          answer instanceof Error && answer.name,
          "OrchestratorCommandPreviouslyRejectedError",
        );
        assert.equal(fixture.setupCalls.length, 1);
        yield* launches.launch(request("thread:rejected", "command:rejected~1"));
        yield* startedOnce(rejected.threadId, 2);
      }).pipe(Effect.provide(fixture.layer));
    }),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue((yield* tracker.cancel(launched.threadId)).cancelled);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("a Stop for a replaced setup leaves the new setup and its run alone", () =>
  withGitRepo("launch-stale-stop-", ({ repo }) =>
    Effect.gen(function* () {
      const entered = yield* Queue.unbounded<void>();
      const finishSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Queue.offer(entered, undefined).pipe(
            Effect.andThen(Deferred.await(finishSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const empty = launchInput({
          command: "command:launch:empty",
          thread: "thread:stale-stop",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const { threadId } = yield* launches.launch(empty);
        yield* Queue.take(entered);
        const replaced = (yield* tracker.get(threadId))!.attemptId!;
        assert.isTrue((yield* tracker.cancel(threadId, replaced)).cancelled);
        yield* tracker.awaitWorkspaceRelease(threadId);

        const { projection } = yield* launches.launch({
          ...launchInput({
            command: "command:launch:first-message",
            thread: threadId,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
          reuseExistingThread: true,
        });
        yield* Queue.take(entered);
        const current = (yield* tracker.get(threadId))!.attemptId!;
        const stale = { cancelled: false, superseded: true };
        assert.deepEqual(yield* tracker.cancel(threadId, replaced), stale);
        assert.equal((yield* tracker.get(threadId))?.phase, "running");

        yield* Deferred.succeed(finishSetup, undefined);
        assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        assert.deepEqual(yield* tracker.cancel(threadId, replaced), stale);
        assert.deepEqual(yield* tracker.cancel(threadId, current), {
          cancelled: false,
          superseded: false,
          runId: projection.runs[0]!.id,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("a Stop for a run's replaced attempt leaves its retry alone", () =>
  withGitRepo("launch-stale-run-stop-", ({ repo }) =>
    Effect.gen(function* () {
      const entered = yield* Queue.unbounded<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () => Queue.offer(entered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stale-run-stop",
            thread: "thread:stale-run-stop",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const { id: runId, activeAttemptId: replaced } = projection.runs[0]!;
        const currentRun = threads
          .getThreadProjection(threadId)
          .pipe(Effect.map(({ runs }) => runs[0]!));
        const stop = (command: string, expectedAttemptId: typeof replaced) =>
          threads.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(command),
            threadId,
            runId,
            expectedAttemptId: expectedAttemptId!,
            holdQueue: true,
          });
        yield* Queue.take(entered);
        assert.isTrue((yield* tracker.cancel(threadId)).cancelled);
        yield* tracker.awaitWorkspaceRelease(threadId);
        yield* launches.retryPreparation({
          commandId: CommandId.make("command:retry"),
          threadId,
          runId,
        });
        yield* Queue.take(entered);
        const retried = yield* currentRun;

        assert.isEmpty((yield* stop("command:stop-replaced", replaced)).storedEvents);
        assert.deepEqual(yield* currentRun, retried);
        assert.equal((yield* tracker.get(threadId))?.phase, "running");

        yield* stop("command:stop-current", retried.activeAttemptId);
        assert.equal((yield* currentRun).status, "interrupted");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
        const otherCase = Effect.forEach(["Feature/Idle", "Feature/Idle/topic"], (branch) =>
          check(branch),
        );
        yield* command(["config", "core.ignoreCase", "false"]);
        assert.deepEqual(yield* otherCase, [
          ["Feature/Idle", "accepted"],
          ["Feature/Idle/topic", "accepted"],
        ]);
        yield* command(["config", "core.ignoreCase", "true"]);
        assert.deepEqual(yield* otherCase, [
          ["Feature/Idle", "ThreadLaunchBranchExistsError"],
          ["Feature/Idle/topic", "ThreadLaunchBranchConflictError"],
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);
it.effect(
  "rejects a remote delegation to an errored provider but preserves ordinary launches and receipt replay",
  () => {
    const providers: ServerProvider[] = [readyCodexProvider];
    const harness = makeLaunchFixture({ workspaceRoot: process.cwd(), providers });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const input = launchInput({ command: "command:errored", thread: "thread:errored" });
      const delegatedFrom = {
        environmentId: EnvironmentId.make("environment:remote"),
        threadId: ThreadId.make("thread:remote"),
        title: "Parent",
      };
      const launched = yield* launches.launch({ ...input, delegatedFrom });
      const startedInput = launchInput({
        command: "command:started",
        thread: "thread:started",
        message: "Accepted work",
      });
      const started = yield* launches.launch({ ...startedInput, delegatedFrom });
      providers[0] = { ...providers[0]!, status: "error", message: "Provider crashed." };
      const next = launchInput({ command: "command:next", thread: "thread:next" });
      const refused = yield* launches.launch({ ...next, delegatedFrom }).pipe(Effect.result);
      assert.isTrue(Result.isFailure(refused));
      const ordinary = yield* launches.launch(next);
      assert.equal(ordinary.threadId, next.threadId);
      const replay = yield* launches.launch({ ...input, delegatedFrom });
      assert.equal(replay.threadId, launched.threadId);
      const startedReplay = yield* launches.launch({ ...startedInput, delegatedFrom });
      assert.equal(startedReplay.threadId, started.threadId);
      assert.equal(startedReplay.projection.messages.length, 1);
      const freshWork = yield* launches
        .launch({
          ...input,
          delegatedFrom,
          initialMessage: { text: "New work", attachments: [] },
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(freshWork));
      const untouched = yield* launches.launch({ ...input, delegatedFrom });
      assert.equal(untouched.projection.messages.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each([
  ...(["new", "existing"] as const).flatMap((target) =>
    (["user", "agent"] as const).map((createdBy) => ({
      target,
      createdBy,
      delivery: "manual" as const,
      failure: "none" as const,
    })),
  ),
  ...(["manual", "once", "immediate", "coalesced"] as const).flatMap((delivery) => [
    {
      target: "new" as const,
      createdBy: "user" as const,
      delivery,
      failure: "before preparation" as const,
    },
    { target: "new" as const, createdBy: "user" as const, delivery, failure: "reply" as const },
    {
      target: "existing" as const,
      createdBy: "user" as const,
      delivery,
      failure: "reply" as const,
    },
  ]),
])(
  "attributes $createdBy-configured automations once in $target threads ($delivery, failure: $failure)",
  ({ target, createdBy, delivery, failure }) => {
    const harness = makeLaunchFixture({ workspaceRoot: process.cwd() });
    const workers = new Map<string, Effect.Effect<void>>();
    let failNext = failure !== "none";
    const layerDispatch = Layer.mergeAll(
      Layer.effect(
        ThreadLaunch.ThreadLaunchService,
        Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          return {
            ...launches,
            launch: (input: ThreadLaunch.ThreadLaunchInput) =>
              Effect.gen(function* () {
                if (!failNext) return yield* launches.launch(input);
                failNext = false;
                if (failure === "before preparation") {
                  const initialMessage = input.initialMessage;
                  if (initialMessage?.messageId === undefined)
                    return yield* Effect.die("Expected a scheduled initial message.");
                  yield* threads
                    .dispatch({
                      type: "thread.create",
                      commandId: input.commandId,
                      threadId: ThreadId.make("thread:accepted-automation"),
                      projectId: input.projectId,
                      title: input.title,
                      modelSelection: input.modelSelection,
                      runtimeMode: input.runtimeMode,
                      interactionMode: input.interactionMode,
                      branch: null,
                      worktreePath: null,
                      createdBy: input.createdBy,
                      creationSource: input.creationSource,
                      initialMessage: {
                        ...initialMessage,
                        messageId: initialMessage.messageId,
                        workspaceStrategy: input.workspaceStrategy,
                      },
                    })
                    .pipe(
                      Effect.mapError(
                        (cause) =>
                          new ThreadLaunch.ThreadLaunchError({
                            commandId: input.commandId,
                            projectId: input.projectId,
                            operation: "create-thread",
                            cause,
                          }),
                      ),
                    );
                } else yield* launches.launch(input);
                return yield* new ThreadLaunch.ThreadLaunchError({
                  commandId: input.commandId,
                  projectId: input.projectId,
                  operation: "update-thread",
                  cause: new Error("injected accepted reply failure"),
                });
              }),
          };
        }),
      ),
      Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
          ...threads,
          sendToThread: (input: Parameters<typeof threads.sendToThread>[0]) =>
            Effect.gen(function* () {
              const result = yield* threads.sendToThread(input);
              if (!failNext) return result;
              failNext = false;
              return yield* new ThreadManagement.ThreadManagementProjectionLoadError({
                projectId: input.projectId,
                threadId: input.threadId,
                cause: new Error("injected accepted reply failure"),
              });
            }),
        })),
      ),
    ).pipe(Layer.provide(harness.layer));
    const layerScheduledTasks = Layer.fresh(ScheduledTasks.layer).pipe(
      Layer.provide(layerDispatch),
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          delivery === "manual"
            ? Scheduler.layer
            : Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const existing =
        target === "existing"
          ? yield* launches.launch(
              launchInput({ command: "command:existing", thread: "thread:existing" }),
            )
          : null;
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("scheduled-task:attribution"),
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: delivery !== "manual",
        schedule:
          delivery === "manual"
            ? { type: "interval", everyMs: 60_000 }
            : delivery === "once"
              ? {
                  type: "once",
                  runAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 10 })),
                }
              : {
                  type: "webhook",
                  dedupe: {
                    replayKey: "{{body}}",
                    ...(delivery === "coalesced"
                      ? { coalesceKey: "{{body}}", coalesceWindowSeconds: 10 }
                      : {}),
                  },
                },
        projectId,
        threadId: existing?.threadId ?? null,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy,
        creationSource: createdBy === "agent" ? "mcp" : "web",
      });
      const result = delivery === "manual" ? yield* tasks.runNow({ id: task.id }) : null;
      if (delivery === "once") {
        yield* TestClock.adjust("10 seconds");
        yield* workers.get("scheduled-tasks")!;
        const completed = Option.getOrThrow(
          yield* tasks.subscribeList().pipe(
            Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
            Stream.filter((current) => current !== undefined && current.runCount > 0),
            Stream.runHead,
          ),
        );
        assert.equal(completed?.lastRunStatus, "succeeded", completed?.lastRunError ?? undefined);
        assert.equal(completed?.runCount, 1);
        assert.isNull(completed?.nextRunAt);
      } else if (delivery !== "manual") {
        const finished = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (
                span.name ===
                (delivery === "coalesced"
                  ? "ScheduledTaskService.dispatchPendingWebhook"
                  : "ScheduledTaskService.runWebhookDelivery")
              )
                Deferred.doneUnsafe(finished, Effect.void);
            };
            return span;
          },
        });
        const request = {
          hookId: task.id,
          token: task.webhook!.path.split("/").at(-1)!,
          method: "POST",
          path: `/api/hooks/${task.id}`,
          query: "",
          headers: { "content-type": "application/json" },
          body: new TextEncoder().encode('{"event":"same"}'),
          bodyText: '{"event":"same"}',
        };
        yield* tasks.triggerWebhook(request).pipe(Effect.withTracer(tracer));
        if (delivery === "coalesced") {
          yield* TestClock.adjust("10 seconds");
          yield* workers.get("webhook-coalescing")!.pipe(Effect.withTracer(tracer));
        }
        yield* Deferred.await(finished);
        assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_replay_keys`, 1);
        assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_pending`, 0);
        const repeated = yield* tasks.triggerWebhook(request);
        assert.equal(repeated._tag === "accepted" && repeated.outcome, "duplicate");
        assert.equal((yield* tasks.list()).tasks[0]?.lastRunStatus, "succeeded");
        assert.equal((yield* tasks.list()).tasks[0]?.runCount, 1);
      } else assert.equal(result?.task.lastRunStatus, "succeeded");
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      const thread =
        projectThreads.find((candidate) => candidate.id === existing?.threadId) ??
        projectThreads[0];
      assert.isDefined(thread);
      if (result !== null) assert.equal(result.threadId, thread!.id);
      const projection =
        failure === "before preparation"
          ? yield* preparationSettled(thread!.id)
          : yield* threads.getThreadProjection(thread!.id);
      const wire = yield* encodeThreadProjection(projection);
      assert.lengthOf(wire.messages, 1);
      assert.lengthOf(wire.runs, 1);
      if (failure === "before preparation") assert.notEqual(wire.runs[0]?.status, "preparing");
      assert.equal(wire.messages[0]?.text, task.prompt);
      assert.equal(wire.messages[0]?.scheduledTaskId, task.id);
      assert.equal(wire.messages[0]?.createdBy, createdBy);
      const turnItem = wire.turnItems.find(
        (item): item is Extract<typeof item, { type: "user_message" }> =>
          item.type === "user_message",
      );
      assert.equal(turnItem?.text, task.prompt);
      assert.equal(turnItem?.scheduledTaskId, task.id);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.live("rebinds every thread sharing the worktree after the generated branch rename", () =>
  withGitRepo("launch-rename-", ({ repo }) =>
    Effect.gen(function* () {
      const naming = yield* Deferred.make<void>();
      const allowNaming = yield* Deferred.make<void>();
      const parentPrepared = yield* Deferred.make<void>();
      const childRecorded = yield* Deferred.make<void>();
      const childThread = ThreadId.make("thread:rename-child");
      const branchSynced = yield* Deferred.make<void>();
      const harness = makeLaunchFixture({
        workspaceRoot: repo,
        branchSynced,
        runSetup: (input) =>
          (input.threadId === childThread
            ? Deferred.succeed(childRecorded, undefined)
            : Deferred.succeed(parentPrepared, undefined)
          ).pipe(Effect.as({ status: "no-script" as const })),
        generateBranchName: () =>
          Deferred.succeed(naming, undefined).pipe(
            Effect.andThen(Deferred.await(allowNaming)),
            Effect.as({ branch: "generated-branch" }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const parent = yield* launches.launch(
          launchInput({
            command: "launch:rename-parent",
            thread: "thread:rename-parent",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(naming);
        yield* Deferred.await(parentPrepared);
        const { branch: temporaryBranch, worktreePath } = (yield* threads.getThreadProjection(
          parent.threadId,
        )).thread;
        assert.isNotNull(temporaryBranch);
        assert.isNotNull(worktreePath);
        const child = yield* launches.launch(
          launchInput({
            command: "launch:rename-child",
            thread: childThread,
            workspace: { type: "existing_worktree", worktreePath, branch: temporaryBranch },
          }),
        );
        yield* Deferred.await(childRecorded);
        yield* Deferred.succeed(allowNaming, undefined);
        yield* Deferred.await(branchSynced);
        for (const threadId of [parent.threadId, child.threadId]) {
          assert.equal(
            (yield* threads.getThreadProjection(threadId)).thread.branch,
            "generated-branch",
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);
