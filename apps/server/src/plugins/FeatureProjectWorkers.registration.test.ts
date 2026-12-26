import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FeatureProjectWorkerDeclaration } from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import type { FeatureState } from "@t3tools/plugin-api/feature-state";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as ProjectWorkers from "./FeatureProjectWorkers.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";

const environmentId = EnvironmentId.make("environment:worker-registration");
const projectId = ProjectId.make("project:worker-registration");
const at = "2026-11-01T00:00:00.000Z";
const identity = {
  pluginId: "test/worker-registration",
  releaseId: "test-v1",
  hostApiVersion: "1",
};
const state: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("Worker registration tests use no feature state.");
  },
};
const declaration = { localId: "project", version: 1 };
const registration = {
  ...identity,
  workers: [{ declaration, run: Effect.never }],
  resourceRoot: undefined,
  state,
  isCurrent: () => true,
} satisfies ProjectWorkers.ProjectWorkersRegistration;

const dependencies = Layer.mergeAll(
  Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer,
    TaskFolderStore.layer,
    OrchestrationEventStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory), Layer.provide(NodeCrypto.layerDigest)),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
  VcsProcess.layer,
  NodeCrypto.layerDigest,
  SecureRandom.layerWebCrypto,
).pipe(Layer.provideMerge(NodeServices.layer));
const services = Layer.mergeAll(WorkerResources.layer, ProjectRepositories.layer).pipe(
  Layer.provideMerge(dependencies),
);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-worker-registration-" }),
  );
  const workers = yield* Layer.build(ProjectWorkers.layerFromCacheRoot(path.join(tmp, "cache")));
  const service = yield* Effect.provide(ProjectWorkers.FeatureProjectWorkers, workers);
  return { service, tmp };
});

const echoWorker = `
import { createInterface } from "node:readline";
let launch = true;
for await (const line of createInterface({ input: process.stdin })) {
  if (launch) { launch = false; continue; }
  const { id, input } = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id, value: input }) + "\\n");
}
`;
const queryDeclaration = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(echoWorker);
  return {
    ...declaration,
    resources: [
      {
        localId: "echo",
        kind: "node-worker",
        protocol: "query-v1",
        path: "echo.mjs",
        sha256: yield* digest.digestHex(Digest.sha256, bytes),
        size: bytes.byteLength,
        platforms: ["darwin", "linux", "win32"],
        architectures: ["arm64", "x64"],
        maxInputBytes: 4096,
        maxFrameBytes: 4096,
      },
    ],
  } satisfies FeatureProjectWorkerDeclaration;
});

it.effect("refuses a second registration while the same plugin's first scope is open", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    const owner = yield* Effect.scope;
    const first = yield* Scope.fork(owner, "sequential");
    const second = yield* Scope.fork(owner, "sequential");

    yield* service.register(registration).pipe(Scope.provide(first));
    const error = yield* service.register(registration).pipe(Scope.provide(second), Effect.flip);

    assert.instanceOf(error, ProjectWorkers.ProjectWorkersError);
    assert.strictEqual(error.reason, "duplicate");
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("refuses an evidence declaration without retaining the plugin's registration slot", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    const owner = yield* Effect.scope;
    const rejected = yield* Scope.fork(owner, "sequential");
    const replacement = yield* Scope.fork(owner, "sequential");

    const error = yield* service
      .register({
        ...registration,
        workers: [
          { declaration: { ...declaration, evidence: { version: "1" } }, run: Effect.never },
        ],
      })
      .pipe(Scope.provide(rejected), Effect.flip);

    assert.instanceOf(error, ProjectWorkers.ProjectWorkersError);
    assert.strictEqual(error.reason, "unavailable");
    assert.deepEqual(service.statuses(), []);
    const query = yield* service.register(registration).pipe(Scope.provide(replacement));
    assert.isFunction(query);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "refuses declared resources without a verified root and releases the registration slot",
  () =>
    Effect.gen(function* () {
      const { service } = yield* setup;
      const owner = yield* Effect.scope;
      const rejected = yield* Scope.fork(owner, "sequential");
      const replacement = yield* Scope.fork(owner, "sequential");
      const resourceDeclaration = yield* queryDeclaration;

      const error = yield* service
        .register({
          ...registration,
          workers: [{ declaration: resourceDeclaration, run: Effect.never }],
        })
        .pipe(Scope.provide(rejected), Effect.flip);

      assert.instanceOf(error, ProjectWorkers.ProjectWorkersError);
      assert.strictEqual(error.reason, "unavailable");
      assert.deepEqual(service.statuses(), []);
      const query = yield* service.register(registration).pipe(Scope.provide(replacement));
      assert.isFunction(query);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("closing the registration removes worker statuses and revokes the returned query", () =>
  Effect.gen(function* () {
    const { service, tmp } = yield* setup;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const workspaceRoot = path.join(tmp, "project");
    const resourceRoot = path.join(tmp, "resources");
    const release = path.join(
      resourceRoot,
      featureResourceDirectory(identity.pluginId, identity.releaseId),
    );
    yield* fs.makeDirectory(workspaceRoot);
    yield* fs.makeDirectory(release, { recursive: true });
    yield* fs.writeFileString(path.join(release, "echo.mjs"), echoWorker);
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      sequence: 1,
      eventId: EventId.make("event:worker-registration:created"),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Worker project",
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });

    const worker = yield* queryDeclaration;
    const started = yield* Deferred.make<void>();
    const lifetime = yield* Scope.fork(yield* Effect.scope, "sequential");
    const query = yield* service
      .register({
        ...registration,
        workers: [
          {
            declaration: worker,
            run: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          },
        ],
        resourceRoot,
      })
      .pipe(Scope.provide(lifetime));
    yield* Deferred.await(started);
    assert.deepEqual(
      service.statuses().map(({ pluginId, projectId, workerId, status }) => ({
        pluginId,
        projectId,
        workerId,
        status,
      })),
      [{ pluginId: identity.pluginId, projectId, workerId: "project", status: "running" }],
    );
    const request = query(projectId, null, "project", "echo", "before and after");
    assert.strictEqual(yield* request, "before and after");

    yield* Scope.close(lifetime, Exit.void);

    assert.deepEqual(service.statuses(), []);
    const error = yield* request.pipe(Effect.flip);
    assert.instanceOf(error, ProjectWorkers.ProjectWorkersError);
    assert.strictEqual(error.reason, "unavailable");
  }).pipe(Effect.scoped, Effect.provide(services)),
);
