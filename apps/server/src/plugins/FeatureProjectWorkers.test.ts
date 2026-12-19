import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  FeatureProjectWorker,
  FeatureProjectWorkerError,
  FeatureProjectWorkerResources,
  type FeatureProjectWorkerDeclaration,
  type FeatureProjectWorkerImplementation,
} from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import type { FeatureState } from "@t3tools/plugin-api/feature-state";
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
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fixture reads the local companion synchronously to decide skipping.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fixture pin is checked synchronously before tests are declared.
import * as NodeCrypto from "node:crypto";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as Evidence from "./FeatureEvidenceHost.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as ProjectWorkers from "./FeatureProjectWorkers.ts";
import { makeThreadWorkerQuery } from "./FeatureWorkerInvocation.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";

const environmentId = EnvironmentId.make("environment:project-workers");
const projectId = ProjectId.make("project:project-workers");
const threadId = ThreadId.make("thread:project-workers");
const at = "2026-11-01T00:00:00.000Z";
const identity = {
  pluginId: "tracedecay/workspace",
  releaseId: "tracedecay-v36",
  hostApiVersion: "1",
};
const state: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("Project worker tests use no feature state.");
  },
};

// Test-only: a local TraceDecay companion distribution and its trusted manifest digest.
const testEnvironment = HostProcess.Environment.defaultValue();
const seed = testEnvironment.TRACEDECAY_TEST_COMPANION_DIR;
const seedPin = testEnvironment.TRACEDECAY_TEST_COMPANION_SHA256;
const CompanionWorker = Schema.Struct({
  variants: Schema.NonEmptyArray(
    Schema.Struct({
      inventorySha256: Schema.String,
      release: Schema.Struct({ projectWorkers: Schema.NonEmptyArray(Schema.Unknown) }),
    }),
  ),
});
const Inventory = Schema.Struct({ targets: Schema.Struct({ resources: Schema.String }) });
const decodeManifest = Schema.decodeSync(Schema.fromJsonString(CompanionWorker));
const decodeInventory = Schema.decodeSync(Schema.fromJsonString(Inventory));
const companion = (() => {
  if (
    HostProcess.Platform.defaultValue() !== "darwin" ||
    HostProcess.Architecture.defaultValue() !== "arm64" ||
    seed === undefined ||
    seedPin === undefined ||
    !NodeFS.existsSync(`${seed}/federation-artifacts.json`)
  )
    return undefined;
  const manifestBytes = NodeFS.readFileSync(`${seed}/federation-artifacts.json`);
  if (NodeCrypto.createHash("sha256").update(manifestBytes).digest("hex") !== seedPin)
    throw new Error("The companion manifest differs from TRACEDECAY_TEST_COMPANION_SHA256.");
  const manifest = decodeManifest(manifestBytes.toString("utf8"));
  const [variant] = manifest.variants;
  const installed = `${seed}/plugin-artifacts/installed/${variant.inventorySha256}`;
  const inventory = decodeInventory(NodeFS.readFileSync(`${installed}/inventory.json`, "utf8"));
  const declaration = variant.release.projectWorkers[0] as FeatureProjectWorkerDeclaration;
  const release = featureResourceDirectory(identity.pluginId, identity.releaseId);
  if (inventory.targets.resources !== `resources/${release}`) return undefined;
  return { declaration, resourceRoot: `${installed}/files/resources` };
})();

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

const createProject = (id: ProjectId, workspaceRoot: string) =>
  publishProject({
    ...projectEvent(id, "created"),
    type: "project.created",
    payload: {
      projectId: id,
      title: "Worker project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });

/** Creates the project row, then registers the given workers under a closeable scope. */
const setup = Effect.fn("FeatureProjectWorkersTest.setup")(function* (input: {
  readonly workers: ReadonlyArray<FeatureProjectWorkerImplementation>;
  readonly resourceRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-workers-" }));
  const root = path.join(tmp, "project");
  yield* repository(root);
  yield* createProject(projectId, root);
  yield* threads.apply(
    threadCreatedEvent(
      "event:project-workers:thread",
      makeThread(threadId, DateTime.makeUnsafe(at), { projectId }),
    ),
  );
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
        ...identity,
        workers: input.workers,
        evidence,
        resourceRoot: input.resourceRoot,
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
const symbols = (query: ProjectWorkers.QueryProjectWorker, id: ProjectId) =>
  query(id, null, "project", "engine", {
    projectCode: { operation: "symbols", filePath: sourcePath },
  }).pipe(
    Effect.flatMap(decodeSymbols),
    Effect.map((result) => result.nodes),
  );

// Runs only with a pinned macOS arm64 companion supplied through the test environment.
describe.skipIf(companion === undefined)("TraceDecay v36 companion engine", () => {
  // The callback still runs when skipped, so defer reading the fixture into each test.
  const fixture = () => {
    const engine = companion!;
    return { engine, workers: [{ declaration: engine.declaration, run: Effect.never }] };
  };

  it.live("surveys a real checkout through the staged native addon", () =>
    Effect.gen(function* () {
      const { engine, workers } = fixture();
      const { query, root, registration } = yield* setup({
        workers,
        resourceRoot: engine.resourceRoot,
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
      const { engine, workers } = fixture();
      const { query, root, tmp, registration } = yield* setup({
        workers,
        resourceRoot: engine.resourceRoot,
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
    "reopens native workers after an offline edit and retires a moved project's resources",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const processes = new Map<string, ChildProcessSpawner.ChildProcessHandle>();
        const record = ChildProcessSpawner.make((command) =>
          spawner.spawn(command).pipe(
            Effect.tap((handle) =>
              Effect.sync(() => {
                if (command._tag !== "StandardCommand") return;
                const script = command.args.at(-1);
                const cwd = command.options.cwd;
                if (typeof script === "string" && path.basename(script) === "engine.mjs" && cwd)
                  processes.set(cwd, handle);
              }),
            ),
          ),
        );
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
        const { engine } = fixture();
        const { tmp, root, query, registration, register } = yield* setup({
          workers: [{ declaration: engine.declaration, run }],
          resourceRoot: engine.resourceRoot,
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

// Replies with its pid, or with a JSON string padded to an exact frame size; otherwise it hangs.
const scriptedWorker = `
import { createInterface } from "node:readline";
let launched = false;
for await (const line of createInterface({ input: process.stdin })) {
  if (!launched) { launched = true; continue; }
  const frame = JSON.parse(line);
  const reply = (value) => JSON.stringify({ id: frame.id, value });
  if (frame.input === "pid") process.stdout.write(reply(process.pid) + "\\n");
  if (typeof frame.input === "number") {
    const empty = reply("").length;
    process.stdout.write(reply("x".repeat(frame.input - empty)) + "\\n");
  }
}
`;

const scriptedWorkers = Effect.fn("FeatureProjectWorkersTest.scripted")(function* (
  maxFrameBytes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const resourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-worker-resources-" });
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
        protocol: "query-v1",
        path: "scripted.mjs",
        sha256: yield* digest.digestHex(Digest.sha256, bytes),
        size: bytes.byteLength,
        platforms: [platform as "darwin" | "linux" | "win32"],
        architectures: [architecture as "arm64" | "x64"],
        maxInputBytes: 4096,
        maxFrameBytes,
      },
    ],
  };
  return yield* setup({ workers: [{ declaration, run: Effect.never }], resourceRoot });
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
