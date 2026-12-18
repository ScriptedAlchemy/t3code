import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  FeatureProjectWorkerError,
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
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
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
  // Evidence binds to a host that does not exist yet; the engine resources are what run here.
  const { evidence: _, ...declaration } = variant.release.projectWorkers[0] as {
    readonly evidence?: unknown;
  } & FeatureProjectWorkerDeclaration;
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
  WorkerResources.layer,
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

const repository = Effect.fn("FeatureProjectWorkersTest.repository")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
  yield* fs.writeFileString(
    path.join(root, "src", "checkout.ts"),
    "export function checkoutTotal(items: number[]) {\n  return items.length;\n}\n",
  );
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

/** Creates the project row, then registers the given workers under a closeable scope. */
const setup = Effect.fn("FeatureProjectWorkersTest.setup")(function* (input: {
  readonly workers: ReadonlyArray<FeatureProjectWorkerImplementation>;
  readonly resourceRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-workers-" }));
  const root = path.join(tmp, "project");
  yield* repository(root);
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    sequence: 1,
    eventId: EventId.make("event:project-workers:created"),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Worker project",
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* threads.apply(
    threadCreatedEvent(
      "event:project-workers:thread",
      makeThread(threadId, DateTime.makeUnsafe(at), { projectId }),
    ),
  );
  const workers = yield* Layer.build(ProjectWorkers.layerFromCacheRoot(path.join(tmp, "cache")));
  const registration = yield* Scope.make("sequential");
  const query = yield* Effect.gen(function* () {
    const service = yield* ProjectWorkers.FeatureProjectWorkers;
    return yield* service.register({
      ...identity,
      workers: input.workers,
      resourceRoot: input.resourceRoot,
      state,
      isCurrent: () => true,
    });
  }).pipe(Effect.provide(workers), Scope.provide(registration));
  return { tmp, root, query, registration };
});

const SurveyPage = Schema.Struct({
  head: Schema.String,
  entries: Schema.Array(Schema.Struct({ path: Schema.String })),
});
const decodeSurvey = Schema.decodeUnknownEffect(SurveyPage);
const survey = { survey: { directory: "", offset: 0, branches: false, environmentId } };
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
