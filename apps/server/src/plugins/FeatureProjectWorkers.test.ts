import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  FeatureProjectWorker,
  FeatureProjectWorkerError,
  FeatureProjectWorkerResources,
  type FeatureProjectWorkerDeclaration,
  type FeatureProjectWorkerImplementation,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  FEATURE_PLUGIN_API_VERSION,
  projectServerFeatures,
} from "@t3tools/plugin-api/feature-release";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import { FeatureServiceError } from "@t3tools/plugin-api/feature-services";
import type { FeatureState } from "@t3tools/plugin-api/feature-state";
import { readFeatureInstallation } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as CheckoutGit from "./FeatureCheckoutGit.ts";
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as Evidence from "./FeatureEvidenceHost.ts";
import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as ProjectWorkers from "./FeatureProjectWorkers.ts";
import { makeProjectWorkerQueries, makeThreadWorkerQuery } from "./FeatureWorkerInvocation.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const environmentId = EnvironmentId.make("environment:project-workers");
const projectId = ProjectId.make("project:project-workers");
const threadId = ThreadId.make("thread:project-workers");
const at = "2026-11-01T00:00:00.000Z";
const state: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("Project worker tests use no feature state.");
  },
};

// Test-only: a local TraceDecay companion distribution and its trusted manifest digest.
const testEnvironment = HostProcess.Environment.defaultValue();
const seed = testEnvironment.TRACEDECAY_TEST_COMPANION_DIR ?? "";
const seedPin = testEnvironment.TRACEDECAY_TEST_COMPANION_SHA256 ?? "";
const companion = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const installer = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
    Effect.provide(FeaturePluginInstaller.layer(stateDir)),
  );
  yield* installer.enable(seed, seedPin);
  const installation = yield* readFeatureInstallation(stateDir);
  assert.isDefined(installation);
  const selected = projectServerFeatures(installation.selection).plugins.find(
    ({ enabled, release }) => enabled && release.pluginId === "tracedecay/workspace",
  );
  assert.isDefined(selected);
  const { pluginId, releaseId, hostApiVersion, projectWorkers } = selected.release;
  assert.strictEqual(hostApiVersion, FEATURE_PLUGIN_API_VERSION);
  const declaration = projectWorkers?.find(({ localId }) => localId === "project");
  const resourceRoot = installation.resourceRoots.get(pluginId);
  assert.isDefined(declaration);
  assert.isDefined(resourceRoot);
  return { identity: { pluginId, releaseId, hostApiVersion }, declaration, resourceRoot };
});

const dependencies = Layer.mergeAll(
  Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer,
    TaskFolderStore.layer,
    OrchestrationEventStore.layer,
  ).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(PlatformCrypto.layerDigest),
  ),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
  VcsProcess.layer,
  PlatformCrypto.layerDigest,
  SecureRandom.layerWebCrypto,
).pipe(Layer.provideMerge(NodeServices.layer));
const services = Layer.mergeAll(
  Evidence.layer,
  ProjectRepositories.layer,
  CheckoutIdentity.layer,
).pipe(Layer.provideMerge(dependencies));

const git = Effect.fn("FeatureProjectWorkersTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  return yield* vcs.run({
    operation: "test.project-workers",
    command: "git",
    cwd,
    spawnCwd: yield* HostProcess.WorkingDirectory,
    args: ["-C", cwd, "-c", "core.hooksPath=.", ...args],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
});

const sourcePath = "src/checkout.ts";
const source = (name: string) =>
  `export function ${name}(items: number[]) {\n  return items.length;\n}\n`;

const repository = Effect.fn("FeatureProjectWorkersTest.repository")(function* (
  root: string,
  name = "checkoutTotal",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
  yield* fs.writeFileString(path.join(root, sourcePath), source(name));
  yield* git(root, "init", "--template=", "-b", "main");
  yield* git(root, "add", ".");
  yield* git(
    root,
    "-c",
    "user.name=Workers",
    "-c",
    "user.email=workers@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-m",
    "initial",
  );
});

const publishProject = Effect.fn("FeatureProjectWorkersTest.publishProject")(function* (
  event: OrchestrationEventStore.UnsequencedProjectEvent,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const stored = yield* events.appendProjectEvent(event);
  yield* projects.apply(stored);
  yield* events.publishCommitted([stored]);
});

const projectEvent = (id: ProjectId, change: string) => ({
  aggregateKind: "project" as const,
  aggregateId: id,
  occurredAt: at,
  eventId: EventId.make(`event:${id}:${change}`),
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
});

const createProject = (
  id: ProjectId,
  workspaceRoot: string,
  trackedFolders: ReadonlyArray<ProjectTrackedFolder> = [],
) =>
  publishProject({
    ...projectEvent(id, "created"),
    type: "project.created",
    payload: {
      projectId: id,
      title: "Worker project",
      workspaceRoot,
      trackedFolders,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });

/** Creates the project row, then registers the given workers under a closeable scope. */
const setup = Effect.fn("FeatureProjectWorkersTest.setup")(function* (input: {
  readonly identity: FeaturePluginIdentity;
  readonly workers: ReadonlyArray<FeatureProjectWorkerImplementation>;
  readonly resourceRoot: string;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
  readonly withThread?: boolean;
  readonly projectFolder?: boolean;
  readonly checkoutExclusions?: boolean;
  readonly nestedOwner?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-workers-" }));
  const root = path.join(tmp, "project");
  yield* repository(root);
  if (input.nestedOwner) {
    const nested = path.join(root, "nested");
    yield* repository(nested);
    yield* createProject(ProjectId.make("project:nested-owner"), nested);
  }
  yield* createProject(projectId, root, input.trackedFolders);
  if (input.withThread !== false) {
    yield* threads.apply(
      threadCreatedEvent(
        "event:project-workers:thread",
        makeThread(threadId, DateTime.makeUnsafe(at), { projectId }),
      ),
    );
  }
  const workers = yield* Layer.build(
    ProjectWorkers.layerFromCacheRoot(path.join(tmp, "cache")).pipe(
      Layer.provide(WorkerResources.layer),
    ),
  );
  const service = yield* ProjectWorkers.FeatureProjectWorkers.pipe(Effect.provide(workers));
  const evidence = yield* Evidence.FeatureEvidenceHost;
  const register = Effect.fn("FeatureProjectWorkersTest.register")(function* () {
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    const query = yield* service
      .register({
        ...input.identity,
        workers: input.workers,
        evidence,
        resourceRoot: input.resourceRoot,
        ...(input.projectFolder && { projectFolder: true }),
        ...(input.checkoutExclusions && { checkoutExclusions: true }),
        state,
        isCurrent: () => true,
      })
      .pipe(Scope.provide(registration));
    return { query, registration };
  });
  return { tmp, root, register, ...(yield* register()) };
});

const SurveyPage = Schema.Struct({
  head: Schema.String,
  entries: Schema.Array(Schema.Struct({ path: Schema.String })),
});
const decodeSurvey = Schema.decodeUnknownEffect(SurveyPage);
const survey = { survey: { directory: "", offset: 0, branches: false, environmentId } };
const decodeSymbols = Schema.decodeUnknownEffect(
  Schema.Struct({
    nodes: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
  }),
);
const symbolsRequest = { projectCode: { operation: "symbols", filePath: sourcePath } };
const symbols = (query: ProjectWorkers.QueryProjectWorker, id: ProjectId) =>
  query(id, null, "project", "engine", symbolsRequest).pipe(
    Effect.flatMap(decodeSymbols),
    Effect.map((result) => result.nodes),
  );

const observeEngines = Effect.fn("FeatureProjectWorkersTest.observeEngines")(function* (
  onOutput?: (child: ChildProcessSpawner.ChildProcessHandle) => Effect.Effect<void>,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const processes = new Map<string, ChildProcessSpawner.ChildProcessHandle>();
  const record = ChildProcessSpawner.make((command) =>
    spawner.spawn(command).pipe(
      Effect.map((child) => {
        if (command._tag !== "StandardCommand" || !command.options.cwd) return child;
        const script = command.args.at(-1);
        if (typeof script !== "string" || !/^(engine|scripted)\.mjs$/.test(path.basename(script)))
          return child;
        processes.set(command.options.cwd, child);
        return onOutput
          ? ChildProcessSpawner.makeHandle({
              ...child,
              stdout: child.stdout.pipe(Stream.tap(() => onOutput(child))),
            })
          : child;
      }),
    ),
  );
  return { processes, record };
});

// Runs only with a pinned macOS arm64 companion supplied through the test environment.
describe.skipIf(
  HostProcess.Platform.defaultValue() !== "darwin" ||
    HostProcess.Architecture.defaultValue() !== "arm64" ||
    seed === "" ||
    seedPin === "",
)("TraceDecay companion engine", () => {
  it.live("surveys a real checkout through the staged native addon", () =>
    Effect.gen(function* () {
      const { declaration, ...installed } = yield* companion;
      const { query, root, registration } = yield* setup({
        ...installed,
        workers: [{ declaration, run: Effect.never }],
      });
      const result = yield* query(projectId, null, "project", "engine", survey);
      const page = yield* decodeSurvey(result);
      assert.deepEqual(
        page.entries.map((entry) => entry.path),
        ["src"],
      );
      assert.strictEqual(page.head, (yield* git(root, "rev-parse", "HEAD")).stdout.trim());
      yield* Scope.close(registration, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("refuses a survey whose checkout was replaced while the worker ran", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { declaration, ...installed } = yield* companion;
      const { query, root, tmp, registration } = yield* setup({
        ...installed,
        workers: [{ declaration, run: Effect.never }],
      });
      const thread = {
        scope: { environmentId, projectId, threadId },
        workspaceRoot: root,
        worktreePath: null,
        verifyScope: Effect.void,
        checkouts: yield* CheckoutIdentity.FeatureCheckoutIdentity,
        repositories: yield* ProjectRepositories.FeatureProjectRepositories,
      };
      const unchanged = yield* makeThreadWorkerQuery({ ...thread, query })(
        "project",
        "engine",
        survey,
      );
      assert.include(JSON.stringify(unchanged), "src");

      const context = yield* Effect.context<
        FileSystem.FileSystem | Path.Path | VcsProcess.VcsProcess
      >();
      const replacing: ProjectWorkers.QueryProjectWorker = (...args) =>
        query(...args).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              yield* fs.rename(root, path.join(tmp, "retired"));
              yield* repository(root);
            }).pipe(Effect.orDie, Effect.provide(context)),
          ),
        );
      const replaced = yield* makeThreadWorkerQuery({ ...thread, query: replacing })(
        "project",
        "engine",
        survey,
      ).pipe(Effect.flip);
      assert.instanceOf(replaced, FeatureProjectWorkerError);
      assert.strictEqual(replaced.reason, "unavailable");
      yield* Scope.close(registration, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "retires a zero-thread project's stale checkout cache and cancels pending native reads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projects = yield* ProjectStore.ProjectStoreV2;
        const checkouts = yield* CheckoutIdentity.FeatureCheckoutIdentity;
        const repositories = yield* ProjectRepositories.FeatureProjectRepositories;
        const started = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
        const run = Effect.gen(function* () {
          yield* Queue.offer(started, yield* FeatureProjectWorker);
          return yield* Effect.never;
        });
        // Hold a real native reply at the pipe so cancellation cannot race a fast lookup.
        const held = yield* Queue.unbounded<ChildProcessSpawner.ChildProcessHandle>();
        let holdReplies = false;
        const { processes, record } = yield* observeEngines((child) =>
          holdReplies ? Queue.offer(held, child).pipe(Effect.andThen(Effect.never)) : Effect.void,
        );
        const extra = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const trackedFolders = ["orders", "receipts"].map((name) => ({
          name,
          path: path.join(extra, name),
        }));
        for (const folder of trackedFolders) yield* repository(folder.path, folder.name);
        const { declaration, ...installed } = yield* companion;
        const { tmp, root, query, registration, register } = yield* setup({
          ...installed,
          workers: [{ declaration, run }],
          trackedFolders,
          withThread: false,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, record));
        const first = yield* Queue.take(started);
        assert.deepEqual(yield* first.worktrees({}), { items: [], complete: true });
        const project = Option.getOrThrow(yield* projects.get(projectId));
        const unavailable = () => new FeatureServiceError({ reason: "unavailable" });
        const verifyProject = projects.get(projectId).pipe(
          Effect.mapError(unavailable),
          Effect.flatMap((row) =>
            Option.isSome(row) &&
            row.value.archivedAt === null &&
            row.value.createdAt === project.createdAt &&
            row.value.workspaceRoot === root
              ? Effect.succeed(row.value)
              : Effect.fail(unavailable()),
          ),
        );
        const bind = (query: ProjectWorkers.QueryProjectWorker) =>
          makeProjectWorkerQueries({ query, project, verifyProject, checkouts, repositories });
        const initial = bind(query);
        const listed = yield* initial.readProjectRepositories;
        const primary = listed.find(({ name }) => name === project.title);
        assert.isDefined(primary);
        const read = (id: string) =>
          initial
            .queryProjectRepository("project", "engine", symbolsRequest, id)
            .pipe(Effect.flatMap(decodeSymbols));
        assert.lengthOf(listed, 3);
        assert.deepEqual((yield* read(primary.id)).nodes, [
          { name: "checkoutTotal", path: sourcePath },
        ]);
        const original = processes.get(root);
        assert.isDefined(original);
        for (const { name, id } of [
          ...listed.filter((entry) => entry.id !== primary.id),
          primary,
        ]) {
          assert.deepEqual((yield* read(id)).nodes, [
            { name: id === primary.id ? "checkoutTotal" : name, path: sourcePath },
          ]);
          assert.strictEqual(processes.get(root), original);
        }
        yield* fs.writeFileString(path.join(first.cache.directory, "index.db"), "obsolete");
        yield* Scope.close(registration, Exit.void);
        assert.isFalse(yield* original.isRunning);
        const retired = path.join(tmp, "retired");
        yield* fs.rename(root, retired);
        yield* fs.copy(retired, root);
        yield* fs.writeFileString(path.join(root, sourcePath), source("replacedTotal"));
        const resumed = yield* register();
        const second = yield* Queue.take(started);
        assert.notStrictEqual(second.cache.revision, first.cache.revision);
        assert.isFalse(yield* fs.exists(first.cache.directory));
        const current = bind(resumed.query);
        const stale = yield* current
          .queryProjectRepository("project", "engine", symbolsRequest, primary.id)
          .pipe(Effect.flip);
        assert.strictEqual(stale.reason, "unavailable");
        assert.strictEqual(processes.get(root), original);
        const lookup = current.queryProjectRoot("project", "engine", symbolsRequest);
        assert.deepEqual((yield* decodeSymbols(yield* lookup)).nodes, [
          { name: "replacedTotal", path: sourcePath },
        ]);

        holdReplies = true;
        const cancelled = yield* lookup.pipe(Effect.forkChild);
        const child = yield* Queue.take(held);
        yield* Fiber.interrupt(cancelled);
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(cancelled)));
        // The held reply never settles the abandoned read, so the host ends its process.
        const interrupted = yield* lookup.pipe(Effect.forkChild);
        const replacement = yield* Queue.take(held);
        assert.isFalse(yield* child.isRunning);
        assert.notStrictEqual(replacement.pid, child.pid);
        assert.isTrue(yield* replacement.isRunning);
        yield* publishProject({
          ...projectEvent(projectId, "deleted"),
          type: "project.deleted",
          payload: { projectId, deletedAt: at },
        });
        assert.strictEqual(
          (yield* Fiber.join(interrupted).pipe(Effect.flip)).reason,
          "unavailable",
        );
        assert.isFalse(yield* replacement.isRunning);
        const next = ProjectId.make("project:after-removal");
        yield* createProject(next, root);
        assert.strictEqual((yield* Queue.take(started)).project.projectId, next);
        assert.isFalse(yield* fs.exists(second.cache.directory));
        assert.strictEqual((yield* lookup.pipe(Effect.flip)).reason, "unavailable");
        holdReplies = false;
        assert.deepEqual(yield* symbols(resumed.query, next), [
          { name: "replacedTotal", path: sourcePath },
        ]);
        yield* Scope.close(resumed.registration, Exit.void);
        assert.isFalse(yield* processes.get(root)!.isRunning);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "reopens native workers after an offline edit and retires a moved project's resources",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { processes, record } = yield* observeEngines();
        const started = yield* Queue.unbounded<{
          readonly root: string;
          readonly cache: string;
          readonly addon: string;
          readonly fiber: Fiber.Fiber<unknown, unknown>;
        }>();
        const run = Effect.gen(function* () {
          const worker = yield* FeatureProjectWorker;
          const resources = yield* FeatureProjectWorkerResources;
          const addon = yield* resources.dataPath("addon");
          const fiber = yield* Effect.fiber;
          yield* Queue.offer(started, {
            root: worker.project.workspaceRoot,
            cache: worker.cache.directory,
            addon,
            fiber,
          });
          return yield* Effect.never;
        });
        const { declaration, ...installed } = yield* companion;
        const { tmp, root, query, registration, register } = yield* setup({
          ...installed,
          workers: [{ declaration, run }],
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, record));
        const other = ProjectId.make("project:project-workers-neighbor");
        const neighbor = path.join(tmp, "neighbor");
        const moved = path.join(tmp, "moved");
        const first = yield* Queue.take(started);
        yield* repository(neighbor, "neighborTotal");
        yield* createProject(other, neighbor);
        const second = yield* Queue.take(started);
        assert.strictEqual(first.root, root);
        assert.strictEqual(second.root, neighbor);
        assert.notStrictEqual(first.cache, second.cache);
        assert.strictEqual(first.addon, second.addon);
        assert.isTrue(yield* fs.exists(first.addon));
        assert.deepEqual(yield* symbols(query, projectId), [
          { name: "checkoutTotal", path: sourcePath },
        ]);
        assert.deepEqual(yield* symbols(query, other), [
          { name: "neighborTotal", path: sourcePath },
        ]);
        const firstProcess = processes.get(root)!;
        const secondProcess = processes.get(neighbor)!;
        assert.notStrictEqual(firstProcess.pid, secondProcess.pid);
        assert.isTrue(yield* firstProcess.isRunning);
        assert.isTrue(yield* secondProcess.isRunning);

        yield* Scope.close(registration, Exit.void);
        assert.isFalse(yield* firstProcess.isRunning);
        assert.isFalse(yield* secondProcess.isRunning);
        assert.isFalse(yield* fs.exists(path.dirname(first.addon)));

        const head = (yield* git(root, "rev-parse", "HEAD")).stdout;
        yield* fs.writeFileString(path.join(root, sourcePath), source("offlineChange"));
        const resumed = yield* register();
        const reopened = [yield* Queue.take(started), yield* Queue.take(started)];
        const reopenedRoot = reopened.find((worker) => worker.root === root)!;
        const reopenedNeighbor = reopened.find((worker) => worker.root === neighbor)!;
        assert.strictEqual(reopenedRoot.cache, first.cache);
        assert.strictEqual(reopenedNeighbor.cache, second.cache);
        assert.strictEqual((yield* git(root, "rev-parse", "HEAD")).stdout, head);
        assert.deepEqual(yield* symbols(resumed.query, projectId), [
          { name: "offlineChange", path: sourcePath },
        ]);
        assert.deepEqual(yield* symbols(resumed.query, other), [
          { name: "neighborTotal", path: sourcePath },
        ]);
        const resumedProcess = processes.get(root)!;
        const retired = processes.get(neighbor)!;
        assert.notStrictEqual(retired.pid, secondProcess.pid);
        assert.isTrue(yield* retired.isRunning);

        yield* repository(moved, "movedCheckout");
        yield* publishProject({
          ...projectEvent(other, "moved"),
          type: "project.meta-updated",
          payload: { projectId: other, workspaceRoot: moved, updatedAt: at },
        });
        const replacement = yield* Queue.take(started);
        assert.strictEqual(replacement.root, moved);
        assert.notStrictEqual(replacement.cache, reopenedNeighbor.cache);
        assert.isFalse(yield* fs.exists(reopenedNeighbor.cache));
        assert.isFalse(yield* retired.isRunning);
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(reopenedNeighbor.fiber)));
        assert.isTrue(yield* fs.exists(replacement.addon));
        assert.deepEqual(yield* symbols(resumed.query, other), [
          { name: "movedCheckout", path: sourcePath },
        ]);
        assert.notStrictEqual(processes.get(moved)!.pid, retired.pid);
        assert.deepEqual(yield* symbols(resumed.query, projectId), [
          { name: "offlineChange", path: sourcePath },
        ]);
        assert.strictEqual(processes.get(root), resumedProcess);
        assert.isTrue(yield* resumedProcess.isRunning);

        yield* Scope.close(resumed.registration, Exit.void);
        assert.isFalse(yield* resumedProcess.isRunning);
        assert.isFalse(yield* processes.get(moved)!.isRunning);
        assert.isFalse(yield* fs.exists(path.dirname(replacement.addon)));
      }).pipe(Effect.scoped, Effect.provide(services)),
  );
});

// Replies with its pid, a string padded to an exact frame size, or the host's answer to a read;
// otherwise it hangs.
const scriptedWorker = `
import { createInterface } from "node:readline";
let launched = false;
const held = [];
for await (const line of createInterface({ input: process.stdin })) {
  if (!launched) { launched = true; continue; }
  const frame = JSON.parse(line);
  if (frame.read?.checkoutSearch) {
    held.push(frame.read.checkoutSearch);
    if (!held.at(-1).state) continue;
    frame.read = held.splice(0);
  }
  const reply = (value) => JSON.stringify({ id: frame.id, value });
  if (frame.read && frame.read.checkoutBytes?.data === undefined) {
    process.stdout.write(reply(frame.read) + "\\n");
  }
  if (frame.input?.read) {
    process.stdout.write(JSON.stringify({ id: frame.id, read: frame.input.read }) + "\\n");
  }
  if (frame.input === "offered") process.stdout.write(reply(frame.checkoutSearch ?? null) + "\\n");
  if (frame.input === "pid") process.stdout.write(reply(process.pid) + "\\n");
  if (typeof frame.input === "number") {
    const empty = reply("").length;
    process.stdout.write(reply("x".repeat(frame.input - empty)) + "\\n");
  }
}
`;

const scriptedWorkers = Effect.fn("FeatureProjectWorkersTest.scripted")(function* (
  maxFrameBytes: number,
  options: {
    readonly run?: Effect.Effect<never, never, FeatureProjectWorker>;
    readonly projectFolder?: boolean;
    readonly checkoutExclusions?: boolean;
    readonly checkoutBytes?: boolean;
    readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
    readonly withThread?: boolean;
    readonly nestedOwner?: boolean;
  } = {},
) {
  const identity = {
    pluginId: "test/scripted-worker",
    releaseId: "one",
    hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  };
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const resourceRoot = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-worker-resources-" }),
  );
  const releaseDirectory = path.join(
    resourceRoot,
    featureResourceDirectory(identity.pluginId, identity.releaseId),
  );
  yield* fs.makeDirectory(releaseDirectory, { recursive: true });
  yield* fs.writeFileString(path.join(releaseDirectory, "scripted.mjs"), scriptedWorker);
  const bytes = new TextEncoder().encode(scriptedWorker);
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const declaration: FeatureProjectWorkerDeclaration = {
    localId: "project",
    version: 1,
    resources: [
      {
        localId: "engine",
        kind: "node-worker",
        protocol: options.checkoutBytes
          ? "query-v3"
          : options.checkoutExclusions
            ? "query-v2"
            : "query-v1",
        path: "scripted.mjs",
        sha256: yield* digest.digestHex(Digest.sha256, bytes),
        size: bytes.byteLength,
        platforms: [platform as "darwin" | "linux" | "win32"],
        architectures: [architecture as "arm64" | "x64"],
        maxInputBytes: 8192,
        maxFrameBytes,
      },
    ],
  };
  return yield* setup({
    identity,
    workers: [{ declaration, run: options.run ?? Effect.never }],
    resourceRoot,
    ...(options.projectFolder && { projectFolder: true }),
    ...(options.checkoutExclusions && { checkoutExclusions: true }),
    ...(options.trackedFolders && { trackedFolders: options.trackedFolders }),
    ...(options.withThread === false && { withThread: false }),
    ...(options.nestedOwner && { nestedOwner: true }),
  });
});

const isInterrupted = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause);

it.live("closing the registration mid-query fails typed unavailable and stops the process", () =>
  Effect.gen(function* () {
    const { query, registration } = yield* scriptedWorkers(4096);
    const pid = yield* query(projectId, null, "project", "engine", "pid");
    assert.isNumber(pid);
    const pending = yield* query(projectId, null, "project", "engine", "hang").pipe(
      Effect.forkChild,
    );
    yield* Scope.close(registration, Exit.void);
    const exit = yield* Fiber.await(pending);
    assert.isFalse(isInterrupted(exit));
    const failure = yield* Fiber.join(pending).pipe(Effect.flip);
    assert.strictEqual(failure.reason, "unavailable");
    assert.throws(() => process.kill(pid as number, 0));
    const after = yield* query(projectId, null, "project", "engine", "pid").pipe(Effect.flip);
    assert.strictEqual(after.reason, "unavailable");
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("closing the registration stops a read whose caller already left", () =>
  Effect.gen(function* () {
    const held = yield* Queue.unbounded<ChildProcessSpawner.ChildProcessHandle>();
    let holdReplies = false;
    const { record } = yield* observeEngines((child) =>
      holdReplies ? Queue.offer(held, child).pipe(Effect.andThen(Effect.never)) : Effect.void,
    );
    const { query, registration } = yield* scriptedWorkers(4096).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, record),
    );
    const ask = query(projectId, null, "project", "engine", "pid");
    yield* ask;
    holdReplies = true;
    const caller = yield* ask.pipe(Effect.forkChild);
    const child = yield* Queue.take(held);
    yield* Fiber.interrupt(caller);
    assert.isTrue(yield* child.isRunning);
    yield* Scope.close(registration, Exit.void);
    assert.isFalse(yield* child.isRunning);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("an interrupted caller stays interrupted and the worker keeps serving", () =>
  Effect.gen(function* () {
    const { query, registration } = yield* scriptedWorkers(4096);
    assert.isNumber(yield* query(projectId, null, "project", "engine", "pid"));
    const pending = yield* query(projectId, null, "project", "engine", "hang").pipe(
      Effect.forkChild,
    );
    yield* Fiber.interrupt(pending);
    assert.isTrue(isInterrupted(yield* Fiber.await(pending)));
    // Late-reply refusal against real processes is covered in workerQueryChannel.process.test.ts.
    assert.isNumber(yield* query(projectId, null, "project", "engine", "pid"));
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("accepts a reply of exactly 65536 bytes before the newline and refuses one more", () =>
  Effect.gen(function* () {
    const { query, registration } = yield* scriptedWorkers(65_536);
    const exact = yield* query(projectId, null, "project", "engine", 65_536);
    assert.strictEqual(JSON.stringify({ id: 1, value: exact }).length, 65_536);
    const over = yield* query(projectId, null, "project", "engine", 65_537).pipe(Effect.flip);
    assert.strictEqual(over.reason, "unavailable");
    assert.isNumber(yield* query(projectId, null, "project", "engine", "pid"));
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live.each([
  "checkout folder",
  "linked worktree",
  "separate Git directory",
  "task folder",
] as const)("a worker keeps the thread but refuses a %s held by another project", (layout) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const repositories = yield* ProjectRepositories.FeatureProjectRepositories;
    const started = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
    const { tmp, root, query, registration } = yield* scriptedWorkers(4096, {
      projectFolder: true,
      withThread: false,
      run: Effect.gen(function* () {
        yield* Queue.offer(started, yield* FeatureProjectWorker);
        return yield* Effect.never;
      }),
    });
    const worker = yield* Queue.take(started);
    const other = path.join(tmp, "other");
    const own = path.join(tmp, "own-worktree");
    yield* git(root, "worktree", "add", "-b", "own", own);
    let worktreePath: string;
    if (layout === "checkout folder") {
      worktreePath = path.join(other, "inside");
      yield* git(root, "worktree", "add", "-b", "topic", worktreePath);
    } else if (layout === "linked worktree") {
      worktreePath = path.join(tmp, "topic");
      yield* repository(other);
      yield* git(other, "worktree", "add", "-b", "topic", worktreePath);
    } else {
      // Keep this checkout out of project discovery so only its ownership changes after binding.
      worktreePath = path.join(root, ".worktrees", "nested");
      const stores = path.join(other, "stores");
      yield* fs.makeDirectory(stores, { recursive: true });
      yield* git(
        tmp,
        "init",
        "--template=",
        "--separate-git-dir",
        path.join(stores, "n.git"),
        worktreePath,
      );
      yield* git(worktreePath, "config", "core.worktree", worktreePath);
    }
    for (const [id, folder] of [
      [ThreadId.make("thread:own"), own],
      [threadId, worktreePath],
    ] as const) {
      yield* threads.apply(
        threadCreatedEvent(
          `event:${id}`,
          makeThread(id, DateTime.makeUnsafe(at), {
            projectId,
            worktreePath: folder,
            branch: "topic",
          }),
        ),
      );
    }
    const access = repositories.workspaceAccess(projectId, worktreePath);
    const before = yield* access;
    assert.isDefined(before.checkout);
    assert.strictEqual((yield* worker.worktrees({})).items[1]?.worktreePath, worktreePath);
    const read = query(projectId, worktreePath, "project", "engine", "pid");
    assert.isNumber(yield* read);
    const owner = ProjectId.make("project:other");
    if (layout === "task folder") {
      const projectRoot = path.join(tmp, "owner");
      yield* fs.makeDirectory(projectRoot);
      yield* createProject(owner, projectRoot);
      const tasks = yield* TaskFolderStore.TaskFolderStore;
      yield* tasks.put({
        projectId: owner,
        projectRoot,
        root: other,
        anchor: other,
        projectPath: other,
        projectIsWorktree: false,
        repositories: [],
      });
    } else {
      yield* createProject(owner, other);
    }
    const list = repositories.threadRepositories({
      scope: { environmentId, projectId, threadId },
      threadCheckoutOnly: false,
      projectFolder: true,
    });
    const page = yield* worker.worktrees({});
    assert.lengthOf(page.items, 2);
    assert.strictEqual(page.items[0]?.worktreePath, own);
    assert.isNumber(yield* query(projectId, own, "project", "engine", "pid"));
    const outcome = Effect.match({
      onFailure: (error: { readonly reason: string }) => error.reason,
      onSuccess: () => "granted",
    });
    assert.deepEqual(
      {
        list: yield* list.pipe(outcome),
        workspace: yield* access.pipe(outcome),
        previous: yield* before.verify.pipe(outcome),
        page: page.items[1],
        query: yield* read.pipe(outcome),
      },
      {
        list: "unavailable",
        workspace: "unavailable",
        previous: "unavailable",
        page: {
          threadId,
          archived: false,
          checkoutUnavailable: true,
          worktreePath: null,
          branch: null,
          repositories: [],
        },
        query: "unavailable",
      },
    );
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("applies an added repository's ignore rules in its task checkout", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const added = path.join(yield* fs.realPath(yield* fs.makeTempDirectoryScoped()), "added");
    yield* repository(added);
    const { tmp, root, query, registration } = yield* scriptedWorkers(4096, {
      projectFolder: true,
      checkoutExclusions: true,
      trackedFolders: [{ path: added, name: "Added" }],
      withThread: false,
    });
    yield* fs.writeFileString(
      path.join(root, "t3.json"),
      JSON.stringify({ ignoreRepositories: [path.join(added, "vendor")] }),
    );
    const task = path.join(tmp, "task");
    const worktreePath = path.join(task, "added");
    yield* git(added, "worktree", "add", "-b", "topic", worktreePath);
    yield* repository(path.join(worktreePath, "vendor"));
    const tasks = yield* TaskFolderStore.TaskFolderStore;
    yield* tasks.put({
      projectId,
      projectRoot: root,
      root: task,
      anchor: task,
      projectPath: task,
      projectIsWorktree: false,
      repositories: [{ name: "Added", repositoryPath: added, worktreePath }],
    });
    const request = { read: { checkoutExclusions: { paths: ["vendor", "src"] } } };
    const threadQuery = makeThreadWorkerQuery({
      scope: { environmentId, projectId, threadId },
      workspaceRoot: root,
      worktreePath,
      projectFolder: true,
      verifyScope: Effect.void,
      checkouts: yield* CheckoutIdentity.FeatureCheckoutIdentity,
      repositories: yield* ProjectRepositories.FeatureProjectRepositories,
      query,
    });
    const expected = { state: "ready", decisions: ["excluded", "included"] };
    assert.deepEqual(yield* threadQuery("project", "engine", request), expected);
    // Context and domain reads call the worker directly with the thread's checkout.
    assert.deepEqual(
      yield* query(projectId, worktreePath, "project", "engine", request, undefined, Effect.void),
      expected,
    );
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("a byte read proves its checkout once on each side and never reads a replaced one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const real = yield* CheckoutIdentity.FeatureCheckoutIdentity;
    const checks: Array<"capture" | "verify" | "read"> = [];
    const checkouts = CheckoutIdentity.FeatureCheckoutIdentity.of({
      capture: (folder) =>
        Effect.suspend(() => {
          checks.push("capture");
          return real.capture(folder);
        }),
      verify: (identity) =>
        Effect.suspend(() => {
          checks.push("verify");
          return real.verify(identity);
        }),
    });
    let duringRead = Effect.void;
    const { tmp, root, query, registration } = yield* scriptedWorkers(8192, {
      checkoutBytes: true,
    }).pipe(
      Effect.provideService(CheckoutIdentity.FeatureCheckoutIdentity, checkouts),
      Effect.provideService(ProjectWorkers.CheckoutBytes, () =>
        Effect.suspend(() => {
          checks.push("read");
          return duringRead.pipe(Effect.as([{ state: "missing" as const }]));
        }),
      ),
    );
    const context = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | VcsProcess.VcsProcess
    >();
    let retired = 0;
    const replace = Effect.gen(function* () {
      yield* fs.rename(root, path.join(tmp, `retired-${retired++}`));
      yield* repository(root);
    }).pipe(Effect.orDie, Effect.provide(context));
    const request = {
      read: { checkoutBytes: { files: [{ path: sourcePath }], maxBytes: 1 } },
    };
    const threadQuery = (worker: ProjectWorkers.QueryProjectWorker) =>
      Effect.gen(function* () {
        return yield* makeThreadWorkerQuery({
          scope: { environmentId, projectId, threadId },
          workspaceRoot: root,
          worktreePath: null,
          verifyScope: Effect.void,
          checkouts,
          repositories: yield* ProjectRepositories.FeatureProjectRepositories,
          query: worker,
        })("project", "engine", request);
      });

    assert.deepEqual(yield* threadQuery(query), {
      checkoutBytes: { state: "ready", results: [{ state: "missing" }] },
    });
    // The last two follow the reply: the worker service's check, then the invocation's.
    assert.deepEqual(checks, ["capture", "verify", "read", "verify", "verify", "verify"]);

    checks.length = 0;
    const early = yield* threadQuery((...args) =>
      replace.pipe(Effect.andThen(query(...args))),
    ).pipe(Effect.flip);
    assert.strictEqual(early.reason, "unavailable");
    assert.notInclude(checks, "read");

    // A caller that proves no checkout leaves the worker service to prove it.
    duringRead = replace;
    checks.length = 0;
    const late = yield* query(
      projectId,
      null,
      "project",
      "engine",
      request,
      undefined,
      Effect.void,
    ).pipe(Effect.flip);
    assert.strictEqual(late.reason, "unavailable");
    assert.include(checks, "read");
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live.each(["missing", "unproven"] as const)(
  "a worker started on a %s main folder rebinds once the folder is repaired",
  (state) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const started = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
      const { tmp, root, registration, register } = yield* scriptedWorkers(4096, {
        projectFolder: true,
        run: Effect.gen(function* () {
          yield* Queue.offer(started, yield* FeatureProjectWorker);
          return yield* Effect.never;
        }),
      });
      yield* Queue.take(started);
      yield* Scope.close(registration, Exit.void);
      const store = path.join(tmp, "store");
      if (state === "missing") {
        yield* fs.rename(root, store);
      } else {
        // A separate Git directory that does not name the folder back.
        yield* fs.rename(path.join(root, ".git"), store);
        yield* fs.writeFileString(path.join(root, ".git"), `gitdir: ${store}\n`);
      }
      const { query } = yield* register();
      const limited = yield* Queue.take(started);
      if (state === "missing") assert.isEmpty(limited.project.repositories);
      else assert.isTrue(limited.project.repositories[0]?.checkoutUnavailable);
      const pid = query(projectId, null, "project", "engine", "pid");
      assert.strictEqual((yield* pid.pipe(Effect.flip)).reason, "unavailable");

      const before = { cache: limited.cache, id: limited.project.repositories[0]?.id };

      if (state === "missing") yield* fs.rename(store, root);
      else yield* git(root, "config", "core.worktree", root);
      assert.isNumber(yield* pid);
      assert.strictEqual(yield* Queue.size(started), 0);
      const [primary] = limited.project.repositories;
      assert.strictEqual(primary?.root, root);
      assert.isUndefined(primary?.checkoutUnavailable);
      assert.notStrictEqual(primary?.id, before.id);
      assert.notStrictEqual(limited.cache.revision, before.cache.revision);
      assert.isFalse(yield* fs.exists(before.cache.directory));
      assert.isTrue(yield* fs.exists(limited.cache.directory));

      if (state === "missing") yield* fs.rename(root, store);
      else yield* git(root, "config", "--unset", "core.worktree");
      assert.strictEqual((yield* pid.pipe(Effect.flip)).reason, "unavailable");
      assert.strictEqual(yield* Queue.size(started), 0);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("a scoped worker starts without another project's nested repository", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
    const run = Effect.gen(function* () {
      yield* Queue.offer(started, yield* FeatureProjectWorker);
      return yield* Effect.never;
    });
    const { root, registration } = yield* scriptedWorkers(4096, {
      run,
      projectFolder: true,
      nestedOwner: true,
    });
    let worker = yield* Queue.take(started);
    while (worker.project.projectId !== projectId) worker = yield* Queue.take(started);
    assert.deepEqual(
      worker.project.repositories.map((entry) => entry.root),
      [root],
    );
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

const searchServices = Layer.merge(
  CheckoutGit.layer,
  Layer.effect(
    ProjectWorkers.CheckoutBytes,
    Effect.map(WorkspaceFileSystem.WorkspaceFileSystem, (files) => files.readCheckoutBytes),
  ).pipe(
    Layer.provide(WorkspaceFileSystem.layer),
    Layer.provide(
      Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
        contains: () => Effect.succeed(true),
        assertContains: () => Effect.void,
      }),
    ),
    Layer.provide(WorkspaceEntries.layer),
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-workers-search-" })),
  ),
).pipe(Layer.provideMerge(services));

it.live("a checkout search names nothing in another project's folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { root, query, registration } = yield* scriptedWorkers(65_536, {
      projectFolder: true,
      checkoutExclusions: true,
      checkoutBytes: true,
    });
    const write = (name: string, text: string) => fs.writeFileString(path.join(root, name), text);
    yield* fs.makeDirectory(path.join(root, "other", "deep"), { recursive: true });
    yield* fs.makeDirectory(path.join(root, "gone"));
    for (const name of [
      "src/own.ts",
      "src/edited.ts",
      "other/deep/a.ts",
      "other/b.ts",
      "gone/c.ts",
    ])
      yield* write(name, "wanted\n");
    // A tracked folder that is now a link leads to files of someone else.
    const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workers-elsewhere-" });
    yield* fs.writeFileString(path.join(elsewhere, "d.ts"), "wanted\n");
    yield* fs.makeDirectory(path.join(root, "linked"));
    yield* write("linked/d.ts", "wanted\n");
    yield* git(root, "add", ".");
    yield* fs.remove(path.join(root, "linked"), { recursive: true });
    yield* fs.symlink(elsewhere, path.join(root, "linked"));
    yield* write("src/edited.ts", "edited\n");
    yield* write("other/b.ts", "edited\n");
    yield* fs.remove(path.join(root, "gone"), { recursive: true });
    yield* createProject(ProjectId.make("project:other"), path.join(root, "other"));

    const threadQuery = makeThreadWorkerQuery({
      scope: { environmentId, projectId, threadId },
      workspaceRoot: root,
      worktreePath: null,
      projectFolder: true,
      verifyScope: Effect.void,
      checkouts: yield* CheckoutIdentity.FeatureCheckoutIdentity,
      repositories: yield* ProjectRepositories.FeatureProjectRepositories,
      query,
    });
    assert.strictEqual(yield* threadQuery("project", "engine", "offered"), 1);
    const search = { read: { checkoutSearch: { terms: [["wanted"]] } } };
    assert.deepEqual(yield* threadQuery("project", "engine", search), [
      { found: [{ path: "src/own.ts", terms: [0] }] },
      { unsearched: ["src/edited.ts"] },
      { state: "ready" },
    ]);

    yield* fs.writeFileString(path.join(root, ".git", "index"), "damaged");
    assert.deepEqual(yield* threadQuery("project", "engine", search), [{ state: "unavailable" }]);
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(searchServices)),
);
