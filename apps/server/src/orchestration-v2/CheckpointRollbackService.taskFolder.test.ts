import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { resolveCodexRollbackTurnCount } from "./Adapters/CodexAdapter.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makeProviderThread, makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import { makeRollbackAdapter, makeRootTurnNode } from "../../testkit/CheckpointFixtures.ts";

const threadId = ThreadId.make("thread:task-folder-rewind");
const providerThreadId = ProviderThreadId.make("provider-thread:task-folder-rewind");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test" };
const branch = "feature/rewind";
const providerHome = "codex:home:rewind";

interface Options {
  /** The project folder is a repository, so the task folder checks it out; otherwise it is linked. */
  readonly projectIsRepository: boolean;
  /** The thread works in a plain worktree of the project, with `child` as a submodule. */
  readonly submodule?: true;
}

/** What the test supplies before the layer is built; the last commit's events land in `committed`. */
interface State extends TaskFoldersTestState {
  readonly committed: Array<OrchestrationV2DomainEvent>;
  /** The native conversation each provider session was opened on, and each provider rewind. */
  readonly opened: Array<string | undefined>;
  readonly providerRewinds: Array<ProviderAdapter.ProviderAdapterRollbackThreadInput>;
  onRollbackThread?: () => Effect.Effect<void>;
  beforeRestore?: () => Effect.Effect<void>;
}

const layerFor = (state: State) => {
  const layerNode = NodeServices.layer;
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const base = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rewind-worktrees-" }),
      );
      const real = path.join(base, "real");
      yield* fileSystem.makeDirectory(real);
      return { ...config, worktreesDir: real };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rewind-" })),
    Layer.provide(layerNode),
  );
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerNode),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(Layer.provide(layerGit));
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjects = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const adapter = makeRollbackAdapter({
    instanceId: providerInstanceId,
    driver,
    onRollbackThread: (input) =>
      Effect.sync(() => void state.providerRewinds.push(input)).pipe(
        Effect.andThen(Effect.suspend(() => state.onRollbackThread?.() ?? Effect.void)),
      ),
  });
  const layerRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-rollback-task-folder" },
    ProviderAdapterRegistry.layerFromAdapters(
      [
        {
          ...adapter,
          openSession: (input) =>
            Effect.suspend(() => {
              state.opened.push(input.initialNativeThreadId);
              return adapter.openSession(input);
            }),
        },
      ],
      { continuationKeys: { [providerInstanceId]: providerHome } },
    ),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [providerInstanceId]: { driver, enabled: true },
        },
      },
    },
  ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerNode));
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerVcs),
    Layer.provide(layerNode),
  );
  const layerCheckpoints = Layer.fresh(CheckpointService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        layerNode,
        layerCheckpointStore,
        WorkspaceFolders.layer.pipe(
          Layer.provide(Layer.mergeAll(layerProjects, layerTaskFolders, layerGit)),
        ),
      ),
    ),
  );
  // A retry after a failed restore skips the already-rewound provider.
  const layerRestore = Layer.effect(
    CheckpointService.CheckpointServiceV2,
    Effect.map(CheckpointService.CheckpointServiceV2, (checkpoints) => ({
      ...checkpoints,
      restore: (input) =>
        Effect.suspend(() => state.beforeRestore?.() ?? Effect.void).pipe(
          Effect.andThen(checkpoints.restore(input)),
        ),
    })),
  ).pipe(Layer.provide(layerCheckpoints));
  const { committed } = state;
  const layerEventSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const realSink = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...realSink,
        commitCommand: (input) =>
          realSink.commitCommand(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed.splice(0, committed.length, ...input.events);
              }),
            ),
          ),
        write: (input) =>
          realSink.write(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed.splice(0, committed.length, ...input.events);
              }),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerRuntime));
  const layerWorkflow = GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerVcs),
    Layer.provide(layerGit),
    Layer.provide(layerNode),
  );
  return Layer.mergeAll(
    layerGit,
    layerTaskFolders,
    layerDatabase,
    layerRuntime,
    layerCheckpoints,
    IdAllocator.layer,
    Layer.fresh(CheckpointCaptureService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRuntime,
          layerCheckpoints,
          layerEventSink,
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
    Layer.fresh(CheckpointRollbackService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRuntime,
          layerRestore,
          layerEventSink,
          layerWorkflow,
          IdAllocator.layer,
          layerProjects,
          layerTaskFolders,
          layerConfig,
          layerNode,
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
};

/**
 * A worktree thread of a project tracking the `api` and `web` repositories, on real Git. `api`
 * sits inside the project folder and `web` beside it.
 */
const taskFolderThread = Effect.fn(function* (state: State, options: Options) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
  const rollbacks = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { committed } = state;
  const now = yield* DateTime.now;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rewind-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git.execute({ operation: "rewind-test", cwd, args }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );
  const write = (file: string, contents: string) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, contents)), Effect.orDie);
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => null));
  const repository = Effect.fnUntraced(function* (folder: string) {
    yield* write(path.join(folder, "README.md"), "start\n");
    yield* run(folder, "init", "-b", "main");
    yield* run(folder, "config", "user.email", "rewind@example.test");
    yield* run(folder, "config", "user.name", "Rewind");
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
  });
  const shop = path.join(tmp, "shop");
  yield* write(path.join(shop, "AGENTS.md"), "rules\n");
  if (options.projectIsRepository) yield* repository(shop);
  yield* repository(path.join(shop, "api"));
  yield* repository(path.join(tmp, "web"));
  state.workspaceRoot = shop;
  state.trackedFolders = [
    { path: path.join(shop, "api"), name: "api" },
    { path: path.join(tmp, "web"), name: "web" },
  ];
  const plan = yield* taskFolders.plan({ projectId });
  // On the live clock a new worktree swaps in a refreshed index a second later, briefly holding
  // index.lock; a rewind landing then fails. The test clock keeps that refresh in the foreground.
  const { taskFolder } = yield* taskFolders
    .create({
      plan: plan!,
      branch,
      projectStart: { refName: "main", baseRefName: "main" },
      startFromOrigin: false,
      projectCommands: "permitted",
    })
    .pipe(Effect.provide(TestClock.layer()));
  let worktreePath = taskFolder.projectPath;
  if (options.submodule) {
    const allowFile = ["-c", "protocol.file.allow=always"];
    yield* repository(path.join(tmp, "library"));
    yield* run(shop, ...allowFile, "submodule", "add", path.join(tmp, "library"), "child");
    yield* run(shop, "commit", "-m", "add child");
    worktreePath = path.join(tmp, "worktree");
    yield* run(shop, "worktree", "add", "-b", "feature/submodule", worktreePath);
    yield* run(worktreePath, ...allowFile, "submodule", "update", "--init");
  }
  const folders = {
    shop: worktreePath,
    api: path.join(worktreePath, "api"),
    web: path.join(taskFolder.root, "web"),
  };

  const rootScope = yield* checkpoints.prepareRootRunScope({
    threadId,
    runId: RunId.make("run:rewind:1"),
    rootNodeId: NodeId.make("node:rewind:1"),
    providerThreadId,
    cwd: worktreePath,
    createdAt: now,
  });
  let sequence = 0;
  type EventInput<Event = OrchestrationV2DomainEvent> = Event extends OrchestrationV2DomainEvent
    ? Omit<Event, "id" | "occurredAt" | "threadId">
    : never;
  const apply = (event: EventInput) =>
    store
      .apply({
        ...event,
        id: EventId.make(`event:rewind:${sequence++}`),
        threadId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent)
      .pipe(Effect.orDie);
  yield* apply({
    type: "thread.created",
    payload: makeThread(threadId, now, {
      projectId,
      title: "Rewind",
      providerInstanceId,
      modelSelection,
      branch,
      worktreePath,
      activeProviderThreadId: providerThreadId,
    }),
  });
  const providerThread = makeProviderThread(threadId, providerThreadId, now, {
    driver,
    providerInstanceId,
    providerSessionId: ProviderSessionId.make("provider-session:rewind"),
  });
  yield* apply({ type: "provider-thread.updated", payload: providerThread });
  yield* apply({ type: "checkpoint-scope.created", payload: rootScope });

  /** One turn: baseline, the turn's edits, then the capture. Returns the files each folder recorded. */
  const turn = Effect.fnUntraced(function* (
    ordinal: number,
    edits: Effect.Effect<void>,
    nativeThreadId?: string,
  ) {
    const key = String(ordinal);
    const runId = RunId.make(`run:rewind:${key}`);
    const nodeId = NodeId.make(`node:rewind:${key}`);
    const attemptId = RunAttemptId.make(`attempt:rewind:${key}`);
    const turnId = ProviderTurnId.make(`turn:rewind:${key}`);
    yield* apply({
      type: "run.created",
      payload: makeRun(threadId, runId, now, {
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message:rewind:${key}`),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "waiting",
      }),
    });
    yield* apply({
      type: "node.updated",
      payload: {
        ...makeRootTurnNode(threadId, runId, nodeId, rootScope.id, providerThreadId, now, {
          status: "waiting",
        }),
        providerTurnId: turnId,
      },
    });
    yield* apply({
      type: "run-attempt.created",
      runId,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId: turnId,
        ...(nativeThreadId === undefined ? {} : { nativeThreadId }),
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* apply({
      type: "provider-turn.updated",
      payload: {
        id: turnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: `native-turn:${key}`, strength: "strong" },
        // Leaves room for a continuation turn between two runs.
        ordinal: ordinal * 2,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* checkpoints
      .captureBaseline({
        scope: rootScope,
        ordinalWithinScope: ordinal - 1,
        thread: { projectId, worktreePath },
      })
      .pipe(Effect.orDie);
    yield* edits;
    yield* capture.execute({ threadId, runId, scopeId: rootScope.id }).pipe(Effect.orDie);
    const scopes = yield* recordedScopes;
    return Object.fromEntries(
      committed.flatMap((event) =>
        event.type === "checkpoint.captured" && event.payload.runId !== null
          ? [
              [
                scopes.get(event.payload.scopeId) ?? "shop",
                event.payload.files.map((file) => file.path),
              ],
            ]
          : [],
      ),
    );
  });
  const records = store
    .getThreadRecords(threadId, ["runs", "checkpoints", "checkpointScopes", "providerThreads"])
    .pipe(Effect.orDie);
  const recordedScopes = records.pipe(
    Effect.map(
      ({ checkpointScopes }) =>
        new Map(
          checkpointScopes.flatMap((scope) =>
            scope.label === undefined ? [] : [[scope.id, scope.label] as const],
          ),
        ),
    ),
  );
  /** Rewinds to the end of run `ordinal`, restoring files. */
  const rewind = Effect.fnUntraced(function* (
    ordinal: number,
    requestId?: CommandId,
    requestedAt?: DateTime.Utc,
  ) {
    const checkpointId = yield* ids.allocate
      .checkpoint({ checkpointScopeId: rootScope.id, name: String(ordinal) })
      .pipe(Effect.orDie);
    yield* rollbacks.execute({
      threadId,
      providerThreadId,
      checkpointId,
      scopeId: rootScope.id,
      ...(requestId === undefined ? {} : { requestId }),
      ...(requestedAt === undefined ? {} : { requestedAt }),
    });
  });
  /** Run statuses by ordinal, and each folder's checkpoint statuses by ordinal. */
  const recorded = Effect.gen(function* () {
    const { runs, checkpoints: all } = yield* records;
    const scopes = yield* recordedScopes;
    const statuses: Record<string, Record<number, string>> = {};
    for (const checkpoint of all) {
      (statuses[scopes.get(checkpoint.scopeId) ?? "shop"] ??= {})[checkpoint.ordinalWithinScope] =
        checkpoint.status;
    }
    return {
      runs: runs.toSorted((left, right) => left.ordinal - right.ordinal).map((run) => run.status),
      checkpoints: statuses,
    };
  });
  return {
    path,
    fileSystem,
    run,
    write,
    read,
    folders,
    taskFolder,
    turn,
    rewind,
    beforeRestore: (hook: () => Effect.Effect<void>) => {
      state.beforeRestore = hook;
    },
    onRollbackThread: (hook: () => Effect.Effect<void>) => {
      state.onRollbackThread = hook;
    },
    recorded,
    records,
    apply,
    providerThread,
    committed,
    opened: state.opened,
    providerRewinds: state.providerRewinds,
  };
});

const withThread = <A, E>(
  options: Options,
  test: (
    thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) => {
  const state: State = {
    workspaceRoot: "/unset",
    trackedFolders: [],
    thread: null,
    committed: [],
    opened: [],
    providerRewinds: [],
  };
  return taskFolderThread(state, options).pipe(
    Effect.flatMap(test),
    Effect.provide(layerFor(state)),
    Effect.scoped,
  );
};

it.live("rewinds the project folder and every repository a discarded turn changed", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const file = (folder: keyof typeof folders, name = "a.txt") =>
        path.join(folders[folder], name);
      yield* thread.turn(
        1,
        Effect.all([write(file("shop"), "1"), write(file("api"), "1"), write(file("web"), "1")]),
      );
      yield* thread.turn(2, Effect.all([write(file("shop"), "2"), write(file("api"), "2")]));
      yield* thread.turn(
        3,
        Effect.all([
          write(file("shop", "new.txt"), "3"),
          write(file("api", "new.txt"), "3"),
          write(file("web"), "3"),
        ]),
      );

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(file("shop")),
          read(file("shop", "new.txt")),
          read(file("api")),
          read(file("api", "new.txt")),
          read(file("web")),
        ]),
        ["1", null, "1", null, "1"],
      );
      // The project folder's restore left the worktree inside it checked out.
      assert.equal(yield* thread.run(folders.api, "rev-parse", "--abbrev-ref", "HEAD"), branch);
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "rolled_back", "rolled_back"]);
      assert.deepEqual(recorded.checkpoints, {
        shop: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
        api: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
        web: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
      });

      // The next turn starts from what the rewind restored, in every folder.
      assert.deepEqual(yield* thread.turn(4, write(file("api"), "again")), {
        shop: [],
        api: ["a.txt"],
      });
    }),
  ),
);

it.live("rewinds a linked project folder's repositories to how each was before the turn", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      // The first turn to change web: it has no checkpoint at the turn the rewind goes back to.
      yield* thread.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      assert.deepEqual((yield* thread.recorded).checkpoints, {
        shop: { 0: "missing", 1: "missing", 2: "missing", 3: "missing" },
        api: { 0: "ready", 1: "ready", 2: "ready" },
        web: { 2: "ready", 3: "ready" },
      });

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
          read(path.join(folders.web, "README.md")),
          read(path.join(folders.shop, "AGENTS.md")),
        ]),
        ["1", null, "start\n", "rules\n"],
      );
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "rolled_back", "rolled_back"]);
      // A turn that changes only web lists web's file alone, against what the rewind left.
      assert.deepEqual(yield* thread.turn(4, write(path.join(folders.web, "b.txt"), "again")), {
        shop: [],
        web: ["b.txt"],
      });
    }),
  ),
);

it.live("names the repositories a rewind could not restore when a baseline is lost", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      // web's only record of how it was before turn 3 is lost.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const web = checkpointScopes.find((scope) => scope.label === "web")!;
      const baseline = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId === null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: baseline.nodeId,
        payload: { ...baseline, status: "missing" },
      });
      const ran = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId !== null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: ran.nodeId,
        payload: { ...ran, status: "ready" },
      });
      const requestId = CommandId.make("command:rewind:unrestored");

      yield* thread.rewind(1, requestId);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["1", "3"],
      );
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: ["web"],
      });
      assert.deepEqual(
        thread.committed.flatMap((event) =>
          event.type === "thread.metadata-updated" ? [event.payload.updatedAt] : [],
        ),
        [thread.committed[0]!.occurredAt],
      );
    }),
  ),
);

it.live("puts restored folders back when a later folder's restore fails", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder } = thread;
      const edit = (contents: string) =>
        Effect.all([
          write(path.join(folders.shop, "a.txt"), contents),
          write(path.join(folders.api, "a.txt"), contents),
          write(path.join(folders.web, "a.txt"), contents),
        ]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // Repositories restore in the order the task folder lists them: the last one's fails.
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      const lock = path.resolve(
        last,
        yield* thread.run(last, "rev-parse", "--git-path", "index.lock"),
      );
      // Staged for a commit, then edited again.
      for (const cwd of Object.values(folders)) {
        yield* write(path.join(cwd, "staged.txt"), "staged");
        yield* thread.run(cwd, "add", "a.txt", "staged.txt");
        yield* write(path.join(cwd, "staged.txt"), "edited");
      }
      const staging = Effect.forEach(Object.values(folders), (cwd) =>
        Effect.all([
          thread.run(cwd, "ls-files", "--stage"),
          thread.run(cwd, "status", "--porcelain"),
        ]),
      );
      const before = yield* staging;
      // Inject the lock after preflight validation passes so checkpoints.restore hits it partway.
      let rollbackRan = false;
      thread.onRollbackThread(() =>
        Effect.sync(() => {
          rollbackRan = true;
        }).pipe(Effect.andThen(write(lock, ""))),
      );

      const failed = yield* thread.rewind(1).pipe(Effect.flip);

      assert.isTrue(rollbackRan);
      assert.equal(failed.reason, "restore-after-rewind");
      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "a.txt")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["2", "2", "2"],
      );
      assert.deepEqual(yield* staging, before);
      // The provider already rewound, so the discarded run is recorded as such.
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "rolled_back"]);
      assert.deepEqual(recorded.checkpoints.api, { 0: "ready", 1: "ready", 2: "stale" });

      yield* thread.fileSystem.remove(lock);
      yield* thread.rewind(1);
      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "a.txt")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["1", "1", "1"],
      );
    }),
  ),
);

it.live("a failed rewind keeps edits made after an earlier rewind that could not be undone", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, fileSystem } = thread;
      const file = path.join(folders.web, "a.txt");
      const newer = path.join(folders.web, "b.txt");
      const lockOf = (cwd: string) =>
        thread
          .run(cwd, "rev-parse", "--git-path", "index.lock")
          .pipe(Effect.map((lock) => path.resolve(cwd, lock)));
      const webLock = yield* lockOf(folders.web);
      const apiLock = yield* lockOf(folders.api);
      const edit = (contents: string) =>
        Effect.all([write(file, contents), write(path.join(folders.api, "a.txt"), contents)]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // Locked after preflight, web can be neither restored nor put back.
      thread.beforeRestore(() => write(webLock, ""));
      yield* thread.rewind(1, CommandId.make("command:rewind:first")).pipe(Effect.flip);
      yield* fileSystem.remove(webLock);
      assert.equal(yield* read(file), "2");

      yield* write(file, "newer edit");
      yield* write(newer, "newer file");
      thread.beforeRestore(() => write(apiLock, ""));
      yield* thread.rewind(1, CommandId.make("command:rewind:second")).pipe(Effect.flip);

      assert.deepEqual(yield* Effect.all([read(file), read(newer)]), ["newer edit", "newer file"]);

      // The first attempt's snapshot stays until a rewind succeeds.
      const preRewindFiles = thread
        .run(folders.web, "for-each-ref", "--format=%(refname)", "refs/t3")
        .pipe(
          Effect.map((refs) => refs.split("\n").filter((ref) => ref.includes("/pre-rewind"))),
          Effect.flatMap(Effect.forEach((ref) => thread.run(folders.web, "show", `${ref}:a.txt`))),
        );
      assert.deepEqual(yield* preRewindFiles, ["2"]);
      yield* fileSystem.remove(apiLock);
      thread.beforeRestore(() => Effect.void);
      yield* thread.rewind(1, CommandId.make("command:rewind:third"));
      assert.deepEqual(yield* Effect.all([read(file), read(newer)]), ["1", null]);
      assert.deepEqual(yield* preRewindFiles, []);
    }),
  ),
);

/** A repository's file after a rewind left it partly restored and a second rewind failed. */
const fileAfterSecondFailure = (options: {
  readonly firstByOlderServer: boolean;
  readonly secondIsNewRequest: boolean;
}) =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, write, read, fileSystem, taskFolder } = thread;
      // Repositories restore in the order the task folder lists them, and that order varies. The
      // second rewind has to reach the first one before it fails on the last.
      const first = taskFolder.repositories[0]!.worktreePath;
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      const file = path.join(first, "a.txt");
      const lockOf = (cwd: string) =>
        thread
          .run(cwd, "rev-parse", "--git-path", "index.lock")
          .pipe(Effect.map((lock) => path.resolve(cwd, lock)));
      const firstLock = yield* lockOf(first);
      const lastLock = yield* lockOf(last);
      const edit = (contents: string) =>
        Effect.all([write(file, contents), write(path.join(last, "a.txt"), contents)]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      const requestId = CommandId.make("command:rewind:retried");
      const requestedAt = yield* DateTime.now;
      thread.beforeRestore(() => write(firstLock, ""));
      // Older servers named the snapshot without the request, as a rewind without an id does.
      yield* thread
        .rewind(1, options.firstByOlderServer ? undefined : requestId, requestedAt)
        .pipe(Effect.flip);
      yield* fileSystem.remove(firstLock);

      // Stands in for a folder the first attempt left partly restored.
      yield* write(file, "partly restored");
      thread.beforeRestore(() => write(lastLock, ""));
      yield* thread
        .rewind(
          1,
          requestId,
          options.secondIsNewRequest ? DateTime.add(requestedAt, { minutes: 1 }) : requestedAt,
        )
        .pipe(Effect.flip);

      return yield* read(file);
    }),
  );

it.live("a retried rewind puts back the files from before its first attempt", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: false,
      secondIsNewRequest: false,
    });
    assert.equal(contents, "2");
  }),
);

it.live("a rewind replayed after a server update puts back the files from before it began", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: true,
      secondIsNewRequest: false,
    });
    assert.equal(contents, "2");
  }),
);

it.live("a new rewind does not put back a snapshot an older server's failed rewind left", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: true,
      secondIsNewRequest: true,
    });
    assert.equal(contents, "partly restored");
  }),
);

it.live("restores a task folder storage cleanup removed before rewinding it", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder, fileSystem } = thread;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const edit = (contents: string) =>
        Effect.all([
          write(path.join(folders.api, "a.txt"), contents),
          write(path.join(folders.web, "a.txt"), contents),
        ]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      yield* thread.run(folders.api, "switch", "-c", "feature/api");
      const removal = yield* taskFolders.remove({
        root: taskFolder.root,
        force: true,
        forget: false,
        resumeBranch: branch,
        projectCommands: "permitted",
      });
      assert.deepEqual(removal.kept, []);
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "AGENTS.md")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["rules\n", "1", "1"],
      );
      assert.equal(yield* thread.run(folders.web, "rev-parse", "--abbrev-ref", "HEAD"), branch);
      assert.equal(
        yield* thread.run(folders.api, "rev-parse", "--abbrev-ref", "HEAD"),
        "feature/api",
      );
      assert.equal(
        yield* thread.run(folders.api, "for-each-ref", "refs/t3/removed-worktrees/"),
        "",
      );
    }),
  ),
);

it.live("a second rewind does not name a repository the first rewind already restored", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      yield* thread.rewind(0, CommandId.make("command:rewind:first"));
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
      yield* thread.turn(3, write(path.join(folders.api, "a.txt"), "3"));

      yield* thread.rewind(0, CommandId.make("command:rewind:second"));

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        [null, null],
      );
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
    }),
  ),
);

it.live("a rewind marks a discarded turn's failed repository snapshot stale", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      // web's snapshot of turn 2 failed to capture.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const web = checkpointScopes.find((scope) => scope.label === "web")!;
      const ran = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId !== null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: ran.nodeId,
        payload: { ...ran, status: "error" },
      });

      yield* thread.rewind(1);

      assert.equal((yield* thread.recorded).checkpoints.web?.[2], "stale");
    }),
  ),
);

it.live("a rewind marks a linked project folder's discarded root checkpoints stale", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, write(path.join(folders.api, "a.txt"), "3"));

      yield* thread.rewind(1);

      assert.deepEqual((yield* thread.recorded).checkpoints.shop, {
        0: "missing",
        1: "missing",
        2: "stale",
        3: "stale",
      });
    }),
  ),
);

it.live.each(["commit", "ref cleanup"] as const)(
  "keeps the later snapshots when a rewind's %s fails",
  (failure) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read } = thread;
        const sql = yield* SqlClient.SqlClient;
        const file = path.join(folders.shop, "a.txt");
        for (const ordinal of [1, 2, 3]) yield* thread.turn(ordinal, write(file, String(ordinal)));
        const refs = new Map(
          (yield* thread.records).checkpoints.map((checkpoint) => [
            checkpoint.ordinalWithinScope,
            checkpoint.ref,
          ]),
        );
        const savedOrdinals = thread
          .run(folders.shop, "for-each-ref", "--format=%(refname)", "refs/t3")
          .pipe(
            Effect.map((output) =>
              [...refs].flatMap(([ordinal, ref]) =>
                output.split("\n").includes(ref) ? [ordinal] : [],
              ),
            ),
          );
        assert.sameMembers(yield* savedOrdinals, [0, 1, 2, 3]);

        if (failure === "commit") {
          yield* sql`CREATE TEMP TRIGGER fail_rewind_commit
            BEFORE UPDATE ON orchestration_v2_projection_checkpoints
            WHEN NEW.status = 'stale'
            BEGIN SELECT RAISE(ABORT, 'rewind storage unavailable'); END`;
          yield* thread.rewind(1).pipe(Effect.flip);
          assert.deepEqual(yield* thread.recorded, {
            runs: ["completed", "completed", "completed"],
            checkpoints: { shop: { 0: "ready", 1: "ready", 2: "ready", 3: "ready" } },
          });
          assert.sameMembers(yield* savedOrdinals, [0, 1, 2, 3]);
          assert.equal(yield* thread.run(folders.shop, "show", `${refs.get(3)}:a.txt`), "3");
          yield* sql`DROP TRIGGER fail_rewind_commit`;
        } else {
          const lock = yield* thread.run(
            folders.shop,
            "rev-parse",
            "--git-path",
            `${refs.get(3)}.lock`,
          );
          yield* write(path.resolve(folders.shop, lock), "held");
        }

        yield* thread.rewind(1);

        assert.equal(yield* read(file), "1");
        assert.deepEqual(yield* thread.recorded, {
          runs: ["completed", "rolled_back", "rolled_back"],
          checkpoints: { shop: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" } },
        });
        assert.sameMembers(yield* savedOrdinals, failure === "commit" ? [0, 1] : [0, 1, 3]);
      }),
    ),
);

it.live("rewinds the native conversation that holds a target from before a restart", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      for (const ordinal of [1, 2, 3, 4, 5]) {
        yield* thread.turn(ordinal, Effect.void, ordinal < 4 ? "native-before" : "native-after");
      }
      const { attempts, providerTurns } = yield* (yield* ProjectionStore.ProjectionStoreV2)
        .getThreadRecords(threadId, ["attempts", "providerTurns"])
        .pipe(Effect.orDie);
      const second = attempts.find((attempt) => attempt.providerTurnId === "turn:rewind:2")!;
      // A continuation shares run 2's attempt, so run 2 ends at this turn, not at its first.
      const continued = providerTurns.find((turn) => turn.runAttemptId === second.id)!;
      yield* thread.apply({
        type: "provider-turn.updated",
        payload: {
          ...continued,
          id: ProviderTurnId.make("turn:rewind:2-continued"),
          nativeTurnRef: { driver, nativeId: "native-turn:2-continued", strength: "strong" },
          ordinal: 5,
        },
      });
      const nativeThreadRef = { driver, nativeId: "native-after", strength: "strong" } as const;
      const row = {
        ...thread.providerThread,
        nativeThreadRef,
        nativeHistory: { origin: "native-origin" },
      };
      const stored = Effect.map(thread.records, ({ providerThreads }) => ({
        native: providerThreads[0]?.nativeThreadRef?.nativeId,
        origin: providerThreads[0]?.nativeHistory?.origin,
      }));

      // The conversation is refused before a session opens on another provider home.
      yield* thread.apply({
        type: "provider-thread.updated",
        payload: { ...row, nativeMetadata: { continuationKey: "codex:home:other" } },
      });
      yield* thread.rewind(4).pipe(Effect.flip);
      assert.deepEqual([thread.opened, thread.providerRewinds], [[], []]);

      yield* thread.apply({
        type: "provider-thread.updated",
        payload: { ...row, nativeMetadata: { continuationKey: providerHome } },
      });
      yield* thread.rewind(4);
      assert.deepEqual(yield* stored, { native: "native-after", origin: "native-origin" });
      yield* thread.rewind(2);
      assert.deepEqual(yield* stored, { native: "native-before", origin: "native-before" });
      yield* thread.rewind(0);

      assert.deepEqual(
        yield* Effect.forEach(thread.providerRewinds, (input) =>
          Effect.map(resolveCodexRollbackTurnCount(input), (turns) => [
            input.providerThread.nativeThreadRef?.nativeId,
            turns,
          ]),
        ),
        // Only run 3 follows run 2 in the conversation that holds it. The start of the thread
        // then drops what is left there.
        [
          ["native-after", 1],
          ["native-before", 1],
          ["native-before", 3],
        ],
      );
    }),
  ),
);

it.live("rewinds past a kept turn whose saved records no longer decode", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const file = thread.path.join(thread.folders.shop, "a.txt");
      for (const ordinal of [1, 2, 3]) {
        yield* thread.turn(ordinal, thread.write(file, String(ordinal)));
      }
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json = '{"obsolete":"run"}' WHERE run_id = 'run:rewind:1'`;
      yield* sql`UPDATE orchestration_v2_projection_nodes
        SET payload_json = '{"obsolete":"node"}' WHERE node_id = 'node:rewind:1'`;

      yield* thread.rewind(2);

      assert.equal(yield* thread.read(file), "2");
      const runs = yield* sql<{ status: string }>`
        SELECT status FROM orchestration_v2_projection_runs ORDER BY ordinal`;
      assert.deepEqual(
        runs.map((run) => run.status),
        ["completed", "completed", "rolled_back"],
      );
    }),
  ),
);

it.live("a plain worktree's rewind names a submodule whose snapshot was refused", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const child = path.join(folders.shop, "child");
      const files = [path.join(folders.shop, "a.txt"), path.join(child, "a.txt")] as const;
      const edit = (contents: string) =>
        Effect.forEach(files, (file) => write(file, contents), { discard: true });
      const contents = Effect.forEach(files, read);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // As a refused capture leaves it: an error on record, and no ref in the submodule.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const childScope = checkpointScopes.find((scope) => scope.label === "child")!;
      for (const checkpoint of checkpoints) {
        if (checkpoint.ordinalWithinScope !== 2) continue;
        yield* thread.run(child, "update-ref", "-d", checkpoint.ref);
        if (checkpoint.scopeId !== childScope.id) continue;
        yield* thread.apply({
          type: "checkpoint.captured",
          nodeId: checkpoint.nodeId,
          payload: { ...checkpoint, status: "error", files: [] },
        });
      }
      yield* thread.turn(3, edit("3"));
      const requestId = CommandId.make("command:rewind:submodule");

      yield* thread.rewind(2, requestId);

      assert.deepEqual(yield* contents, ["2", "3"]);
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: ["child"],
      });

      yield* thread.rewind(1);

      assert.deepEqual(yield* contents, ["1", "1"]);
    }),
  ),
);

it.live(
  "a plain worktree's rewind completes when a submodule's snapshots went with its checkout",
  () =>
    withThread({ projectIsRepository: true, submodule: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read } = thread;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const child = path.join(folders.shop, "child");
        const files = [path.join(folders.shop, "a.txt"), path.join(child, "a.txt")] as const;
        const edit = (contents: string) =>
          Effect.forEach(files, (file) => write(file, contents), { discard: true });
        yield* thread.turn(1, edit("1"));
        yield* thread.turn(2, edit("2"));
        for (const { ref } of (yield* thread.records).checkpoints) {
          yield* thread.run(child, "update-ref", "-d", ref);
        }
        const requestId = CommandId.make("command:rewind:recreated");

        yield* thread.rewind(1, requestId);

        assert.deepEqual(yield* Effect.forEach(files, read), ["1", "2"]);
        assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
          requestId,
          repositories: ["child"],
        });
      }),
    ),
);

it.live("a plain worktree's rewind restores a submodule its own records missed a turn of", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const file = path.join(folders.shop, "child", "README.md");
      yield* thread.turn(1, write(path.join(folders.shop, "a.txt"), "1"));
      yield* thread.turn(2, write(file, "two\n"));
      yield* thread.turn(3, write(file, "three\n"));
      // A restart during turn 2 leaves only the baseline turn 3 took.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const childScope = checkpointScopes.find((scope) => scope.label === "child")!;
      for (const checkpoint of checkpoints) {
        if (checkpoint.scopeId !== childScope.id || checkpoint.ordinalWithinScope === 3) continue;
        yield* thread.apply({
          type: "checkpoint.captured",
          nodeId: checkpoint.nodeId,
          payload:
            checkpoint.ordinalWithinScope === 2
              ? { ...checkpoint, runId: null }
              : { ...checkpoint, status: "stale" },
        });
      }

      yield* thread.rewind(1, CommandId.make("command:rewind:gap"));

      assert.equal(yield* read(file), "start\n");
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
    }),
  ),
);

it.live("a plain worktree's rewind is refused while a submodule it would restore is locked", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const child = path.join(folders.shop, "child");
      const files = [path.join(folders.shop, "a.txt"), path.join(child, "a.txt")] as const;
      const edit = (contents: string) =>
        Effect.forEach(files, (file) => write(file, contents), { discard: true });
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      const lock = yield* thread.run(child, "rev-parse", "--git-path", "index.lock");
      yield* write(path.resolve(child, lock), "");

      yield* thread.rewind(1).pipe(Effect.flip);

      assert.deepEqual(yield* Effect.forEach(files, read), ["2", "2"]);
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);
    }),
  ),
);
