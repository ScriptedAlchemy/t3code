import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { PluginOperationScope, PluginOperationJson } from "@t3tools/contracts/plugins";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  FeatureContextInvocation,
  type FeatureContextDeclaration,
  type FeatureContextImplementation,
  type FeatureContextItem,
} from "@t3tools/plugin-api/feature-context";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ContextCoordinator from "./ContextCoordinator.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import { registerFeatureContributions } from "./FeatureContributions.ts";
import { unavailableProjectStorage } from "./FeatureProjectStorageStore.ts";
import { ProjectWorkersError, type QueryProjectWorker } from "./FeatureProjectWorkers.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";

// The real host binds evidence to the same SQLite database the coordinator checks at dispatch.
const environmentId = EnvironmentId.make("environment:context-coordinator");
const projectId = ProjectId.make("project:context-coordinator");
const threadId = ThreadId.make("thread:context-coordinator");
const otherThreadId = ThreadId.make("thread:context-coordinator-other");
const scope: PluginOperationScope = { environmentId, projectId, threadId };
const linkKey = { host: "github.com", repository: "example/repo", number: 7 };

const database = FeatureEvidenceHost.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ProjectStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      OrchestrationEventStore.layer,
    ),
  ),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provide(
    Layer.unwrap(
      makePullRequestServiceHarness({
        providers: [fakePullRequestProvider("github")],
        projects: [
          {
            id: projectId,
            title: "Project",
            workspaceRoot: "/work/project",
            repositoryIdentity: {
              canonicalKey: "github.com/example/repo",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/example/repo.git",
              },
              provider: SourceControlProviderKind.make("github"),
              displayName: linkKey.repository,
            },
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-12-18T00:00:00.000Z",
            updatedAt: "2026-12-18T00:00:00.000Z",
          },
        ],
      }).pipe(Effect.map(({ layer }) => layer)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

let eventCounter = 0;
const appendThreadEvent = (stream: ThreadId, eventType: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = ++eventCounter;
    yield* sql`INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (${`coordinator-event:${id}`}, 'thread', ${stream}, ${id}, ${eventType},
        '2026-12-18T00:00:00.000Z', 'system', ${JSON.stringify({ id: stream })}, '{}', 2)`;
  });

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = DateTime.makeUnsafe("2026-12-18T00:00:00.000Z");
  const timestamp = DateTime.formatIso(now);
  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Project', '/work/project', '[]', ${timestamp}, ${timestamp})`;
  for (const id of [threadId, otherThreadId]) {
    const thread = makeThread(id, now, {
      projectId,
      pullRequests: [
        {
          ...linkKey,
          url: "https://github.com/example/repo/pull/7",
          source: "manual",
          linkedAt: timestamp,
          snapshot: null,
          stack: null,
        },
      ],
    });
    yield* projections.apply(threadCreatedEvent(`created:${id}`, thread));
    yield* appendThreadEvent(id, "thread.created");
  }
  // Ordinal one belongs to the completed history used by the transition cases.
  yield* projectContextTurn({ ...turn(), scope });
  yield* sql`UPDATE orchestration_v2_projection_runs SET ordinal = 2 WHERE thread_id = ${threadId}`;
});

type Change =
  | "message"
  | "unrelated-thread"
  | "unlink"
  | "unlink-relink"
  | "worktree-move"
  | "thread-deleted"
  | "projected-unlink"
  | "projected-relink"
  | "projected-worktree"
  | "project-root"
  | "compacted"
  | "execution-only"
  | "foreign-owner";

const applyChange = (change: Change) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    switch (change) {
      case "message":
        return yield* appendThreadEvent(threadId, "message.updated");
      case "unrelated-thread":
        return yield* appendThreadEvent(otherThreadId, "message.updated");
      case "unlink":
        return yield* appendThreadEvent(threadId, "thread.pull-request-link-updated");
      case "unlink-relink":
        yield* appendThreadEvent(threadId, "thread.pull-request-link-updated");
        return yield* appendThreadEvent(threadId, "thread.pull-request-link-updated");
      case "worktree-move":
        return yield* appendThreadEvent(threadId, "thread.metadata-updated");
      case "thread-deleted":
        yield* appendThreadEvent(threadId, "thread.deleted");
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-12-18',
          payload_json = json_set(payload_json, '$.deletedAt', '2026-12-18T00:00:00.000Z')
          WHERE thread_id = ${threadId}`;
        return;
      case "projected-unlink":
        return yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json =
          json_set(payload_json, '$.pullRequests', json('[]')) WHERE thread_id = ${threadId}`;
      case "projected-relink":
        return yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json =
          json_set(payload_json, '$.pullRequests[0].linkedAt', '2026-12-18T01:00:00.000Z') WHERE thread_id = ${threadId}`;
      case "projected-worktree":
        return yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json =
          json_set(payload_json, '$.worktreePath', '/work/moved') WHERE thread_id = ${threadId}`;
      case "project-root":
        return yield* sql`UPDATE projection_projects SET workspace_root = '/work/moved' WHERE project_id = ${projectId}`;
      case "compacted":
        return yield* sql`UPDATE plugin_context_native_sessions SET continuity_epoch = continuity_epoch + 1
          WHERE thread_id = ${threadId}`;
      case "execution-only":
        yield* appendThreadEvent(otherThreadId, "node.updated");
        return yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence)
          SELECT ${threadId}, MAX(sequence) FROM orchestration_events`;
      case "foreign-owner": {
        // A provider moved owners through an event on another thread's stream.
        yield* appendThreadEvent(otherThreadId, "provider-thread.updated");
        const [row] = yield* sql<{ sequence: number }>`SELECT MAX(sequence) AS sequence
          FROM orchestration_events`;
        yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes
          (thread_id, sequence, metadata_sequence) VALUES (${threadId}, ${row!.sequence}, ${row!.sequence})
          ON CONFLICT(thread_id) DO UPDATE SET sequence = excluded.sequence,
            metadata_sequence = excluded.metadata_sequence`;
        return;
      }
    }
  });

/** Each case gets its own host database, seeded with one project and two threads. */
const isolated = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | SqlClient.SqlClient
    | OrchestrationEventStore.OrchestrationEventStore
    | FeatureEvidenceHost.FeatureEvidenceHost
    | Scope.Scope
  >,
) => setup.pipe(Effect.andThen(effect), Effect.scoped, Effect.provide(Layer.fresh(database)));

interface SourceOptions {
  readonly collect?: FeatureContextImplementation["collect"];
  readonly worker?: {
    readonly protocol?: "query-v1";
    readonly query?: QueryProjectWorker;
    readonly checkouts?: CheckoutIdentity.FeatureCheckoutIdentity["Service"];
    readonly declareEvidence?: false;
  };
  readonly transition?: FeatureContextImplementation["transition"];
  readonly summarizeHandoff?: FeatureContextImplementation["summarizeHandoff"];
  readonly version?: "2" | "3";
  readonly pluginId: string;
  readonly policy?: FeatureContextDeclaration["policy"];
  readonly order?: number;
  readonly read?:
    | "thread"
    | "records"
    | "linked-pr"
    | "none"
    | "execution"
    | "changes"
    | "mixed"
    | "session";
  readonly duringRevalidation?: Effect.Effect<void>;
  readonly pause?: Deferred.Deferred<void>;
  readonly entered?: Deferred.Deferred<void>;
  readonly isCurrent?: () => boolean;
}

const item = (localId: string, text: string): FeatureContextItem => ({
  localId,
  sourceId: `source:${localId}`,
  sourceRevision: "revision:1",
  text,
});

const registrationFor = (
  options: SourceOptions,
  host: FeatureEvidenceHost.FeatureEvidenceHost["Service"],
  store: ContextDeliveryStore.ContextDeliveryStore["Service"],
): ContextRegistry.ContextRegistrationInput => {
  const declaration: FeatureContextDeclaration = {
    localId: "context",
    version: 1,
    order: options.order ?? 0,
    policy: options.policy ?? "required",
    maxTokens: 4_096,
    phases: ["start"],
    ...(options.transition ? { sessionTransition: "1" as const } : {}),
    ...(options.summarizeHandoff ? { handoffSummary: "1" as const } : {}),
  };
  const implementation: FeatureContextImplementation = {
    declaration,
    ...(options.transition ? { transition: options.transition } : {}),
    ...(options.summarizeHandoff ? { summarizeHandoff: options.summarizeHandoff } : {}),
    collect:
      options.collect ??
      (() =>
        Effect.gen(function* () {
          const evidence = yield* FeatureEvidence;
          if (options.read === "thread") yield* evidence.readWorkspace;
          if (options.read === "records") {
            // A contributor may reuse a revision it kept, so the batch itself must set the fence.
            const { revision } = yield* host.bind({ scope, isCurrent: Effect.succeed(true) })
              .readWorkspace;
            yield* evidence.readRecords!({ kind: "message", ids: ["message:absent"], revision });
          }
          if (options.read === "linked-pr" || options.read === "mixed")
            yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" });
          if (options.read === "execution" || options.read === "mixed")
            yield* evidence.query({ kind: "node", limit: 1 });
          if (options.read === "changes")
            yield* evidence.readChanges({ afterSequence: 0, limit: 1 });
          if (options.read === "session")
            yield* (yield* FeatureContextInvocation).readNativeSession;
          if (options.entered) yield* Deferred.succeed(options.entered, undefined);
          if (options.pause) yield* Deferred.await(options.pause);
          return [item("note", `Context from ${options.pluginId}.`)];
        })),
    revalidate: () => (options.duringRevalidation ?? Effect.void).pipe(Effect.as(true)),
  };
  return {
    pluginId: options.pluginId,
    releaseId: "context-v1",
    generation: `generation:${options.pluginId}`,
    evidenceVersion: options.version ?? "2",
    declaration,
    implementation,
    invocation: (request) => ({
      scope,
      readNativeSession: store.readNativeSession(request).pipe(Effect.orDie),
      readDeliveries: Effect.succeed([]),
      queryDeliveries: () => Effect.die("unexpected delivery query"),
      readDeliveryObservations: () => Effect.die("unexpected delivery observations"),
      readDomainSnapshot: (domainId: string) =>
        Effect.succeed({
          pluginId: options.pluginId,
          domainId,
          scope,
          stateVersion: 1,
          revision: 1,
          state: { enabled: true },
          relations: [],
        }),
    }),
    evidence: (scope, isCurrent) =>
      host.bind({ scope, isCurrent, version: options.version ?? "2" }),
    isCurrent: options.isCurrent ?? (() => true),
  };
};

/** One host process: a fresh registry, journal store and coordinator over the shared database. */
const boot = Effect.fn("ContextCoordinator.test.boot")(function* (
  sources: ReadonlyArray<SourceOptions>,
) {
  const sql = yield* SqlClient.SqlClient;
  const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
  const built = yield* Layer.build(
    Layer.mergeAll(ContextRegistry.layer, ContextDeliveryStore.layer).pipe(
      Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.fresh,
    ),
  );
  const registry = Context.get(built, ContextRegistry.ContextRegistry);
  const store = Context.get(built, ContextDeliveryStore.ContextDeliveryStore);
  const entries = sources.map((source) => {
    const registration = registrationFor(source, host, store);
    const worker = source.worker;
    const release: FeaturePluginRelease = {
      format: worker === undefined ? 25 : 27,
      pluginId: registration.pluginId,
      releaseId: registration.releaseId,
      hostApiVersion: FEATURE_PLUGIN_API_VERSION,
      effectVersion: effectPackageJson.version,
      reactVersion: "19.2.4",
      operations: [],
      contributions: [],
      artifacts: {
        node: {
          entry: `https://plugins.example.test/${registration.pluginId}/mf-manifest.json`,
          expose: "./feature",
        },
      },
      contexts: [registration.declaration],
      ...(worker?.declareEvidence !== false && {
        evidence: { version: registration.evidenceVersion ?? "2" },
      }),
      ...(worker !== undefined && {
        projectWorkers: [
          {
            localId: "index",
            version: 1,
            resources: [
              {
                localId: "query",
                kind: "node-worker",
                ...(worker.protocol && { protocol: worker.protocol }),
                path: "worker.mjs",
                sha256: "0".repeat(64),
                size: 0,
                platforms: ["darwin", "linux", "win32"],
                architectures: ["arm64", "x64"],
                maxInputBytes: 1_024,
                maxFrameBytes: 1_024,
              },
            ],
          },
        ],
      }),
    };
    return { release, registration, worker };
  });
  yield* registry.configure({
    format: 1,
    plugins: entries.map(({ release }) => ({ enabled: true, release })),
  });
  const lifetime = yield* Effect.scope;
  const activations = new Map<string, Scope.Closeable>();
  for (const { registration, release, worker } of entries) {
    const activation = yield* Scope.fork(lifetime);
    activations.set(registration.pluginId, activation);
    if (worker === undefined) {
      yield* registry.register(registration).pipe(Scope.provide(activation));
    } else {
      yield* registerFeatureContributions({
        release,
        plugin: { contexts: [registration.implementation] },
        generation: registration.generation,
        services: { resolve: () => Effect.die("unexpected feature service lookup") },
        projectStorage: unavailableProjectStorage,
        queryWorker: worker.query,
        bindEvidence: release.evidence === undefined ? undefined : registration.evidence,
        isCurrent: registration.isCurrent,
        isOpen: () => activation.state._tag !== "Closed",
      }).pipe(
        Effect.provideService(
          CheckoutIdentity.FeatureCheckoutIdentity,
          worker.checkouts ?? {
            capture: (path) => Effect.succeed({ path, root: path, key: path }),
            verify: () => Effect.void,
          },
        ),
        Effect.provideContext(built),
        Scope.provide(activation),
      );
    }
  }
  yield* registry.finish;
  const coordinator = Context.get(
    yield* Layer.build(
      ContextCoordinator.layer.pipe(
        Layer.provide(Layer.succeed(ContextRegistry.ContextRegistry, registry)),
        Layer.provide(Layer.succeed(ContextDeliveryStore.ContextDeliveryStore, store)),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          } as never),
        ),
      ),
    ),
    ContextCoordinator.ContextCoordinator,
  );
  return {
    coordinator,
    store,
    close: (pluginId: string) => Scope.close(activations.get(pluginId)!, Exit.void),
  };
});

const turn = (key = "first"): ContextCoordinator.ContextTurn => ({
  projectId,
  threadId,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId: ProviderThreadId.make("provider-thread:context-coordinator"),
  phase: "start",
  text: "Continue with the approved context.",
});

const input = (
  overrides: Partial<ContextCoordinator.ContextDeliveryInput> = {},
): ContextCoordinator.ContextDeliveryInput => ({
  turn: turn(),
  budgetBytes: 65_536,
  isCurrent: Effect.succeed(true),
  ...overrides,
});

class ProviderRefused {
  readonly _tag = "ProviderRefused";
}

/** A fake provider dispatch that records each prompt context it receives. */
const fakeProvider = () => {
  const sent: Array<string> = [];
  return {
    sent,
    send: (context: string) =>
      Effect.sync(() => {
        sent.push(context);
        return "accepted" as const;
      }),
  };
};
const classify = () => "unsent" as const;

const queryWorker = Effect.fn("ContextCoordinator.test.queryWorker")(function* (
  workerId = "index",
  resourceId = "query",
  payload: typeof PluginOperationJson.Type = { query: "example" },
) {
  const { queryProjectWorker } = yield* FeatureContextInvocation;
  if (!queryProjectWorker) return yield* Effect.die("missing project worker query");
  return yield* queryProjectWorker(workerId, resourceId, payload);
});

describe("project worker context reads", () => {
  it.effect(
    "routes JSON to the contributor's worker using the persisted project and checkout",
    () =>
      isolated(
        Effect.gen(function* () {
          yield* applyChange("projected-worktree");
          const calls: Parameters<QueryProjectWorker>[] = [];
          let query: FeatureContextInvocation["Service"]["queryProjectWorker"];
          const { coordinator } = yield* boot([
            {
              pluginId: "example/worker",
              worker: {
                protocol: "query-v1",
                query: (...args) =>
                  Effect.sync(() => {
                    calls.push(args);
                    return "from worker";
                  }),
              },
              collect: () =>
                Effect.gen(function* () {
                  expect(Option.isNone(yield* Effect.serviceOption(SqlClient.SqlClient))).toBe(
                    true,
                  );
                  query = (yield* FeatureContextInvocation).queryProjectWorker;
                  const value = yield* queryWorker("index", "query", {
                    path: "/caller/path",
                    projectId: "caller-project",
                  });
                  return [item("worker", String(value))];
                }),
            },
          ]);
          const provider = fakeProvider();
          yield* coordinator.deliver(input(), provider.send, classify);
          expect(provider.sent).toEqual([
            "[Plugin context: example/worker/context/worker]\nfrom worker",
          ]);
          expect(query).toBeDefined();
          const error = yield* query!("index", "query", null).pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "FeatureContextReadError", reason: "unavailable" });
          expect(calls).toEqual([
            [
              projectId,
              "/work/moved",
              "index",
              "query",
              { path: "/caller/path", projectId: "caller-project" },
              undefined,
              expect.anything(),
            ],
          ]);
        }),
      ),
  );

  it.effect("omits the query unless a query-v1 worker registered and evidence was declared", () =>
    isolated(
      Effect.gen(function* () {
        const deny = () => Effect.die("ineligible worker was called");
        const collect = () =>
          Effect.gen(function* () {
            expect("queryProjectWorker" in (yield* FeatureContextInvocation)).toBe(false);
            return [];
          });
        const { coordinator } = yield* boot([
          { pluginId: "example/unregistered", worker: { protocol: "query-v1" }, collect },
          { pluginId: "example/legacy", worker: { query: deny }, collect },
          {
            pluginId: "example/no-evidence",
            worker: { protocol: "query-v1", query: deny, declareEvidence: false },
            collect,
          },
        ]);
        const provider = fakeProvider();
        yield* coordinator.deliver(input(), provider.send, classify);
        expect(provider.sent).toEqual([""]);
      }),
    ),
  );

  it.effect("denies an unknown worker and skips the query when the thread is deleted", () =>
    isolated(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const names: string[] = [];
        const { coordinator } = yield* boot([
          {
            pluginId: "example/worker",
            worker: {
              protocol: "query-v1",
              query: (_projectId, _worktreePath, workerId) =>
                Effect.sync(() => names.push(workerId)).pipe(
                  Effect.andThen(Effect.fail(new ProjectWorkersError({ reason: "unavailable" }))),
                ),
            },
            collect: () =>
              Effect.gen(function* () {
                const unknownWorker = yield* queryWorker("foreign").pipe(Effect.flip);
                expect(unknownWorker).toMatchObject({
                  _tag: "FeatureContextReadError",
                  reason: "unavailable",
                });
                yield* applyChange("thread-deleted").pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                );
                const deletedThread = yield* queryWorker().pipe(Effect.flip);
                expect(deletedThread).toMatchObject({
                  _tag: "FeatureContextReadError",
                  reason: "unavailable",
                });
                return [];
              }),
          },
        ]);
        const provider = fakeProvider();
        const error = yield* coordinator
          .deliver(input(), provider.send, classify)
          .pipe(Effect.flip);
        expect(error.reason).toBe("stale");
        expect(names).toEqual(["foreign"]);
        expect(provider.sent).toEqual([]);
      }),
    ),
  );

  it.effect.each(["projected-worktree", "message"] as const)(
    "denies a worker reply after %s while the query is pending",
    (change) =>
      isolated(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const reply = yield* Deferred.make<string>();
          const { coordinator } = yield* boot([
            {
              pluginId: "example/worker",
              worker: {
                protocol: "query-v1",
                query: () =>
                  Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(reply))),
              },
              collect: () =>
                Effect.gen(function* () {
                  const error = yield* queryWorker().pipe(Effect.flip);
                  expect(error).toMatchObject({
                    _tag: "FeatureContextReadError",
                    reason: "unavailable",
                  });
                  return [];
                }),
            },
          ]);
          const provider = fakeProvider();
          const delivery = yield* coordinator
            .deliver(input(), provider.send, classify)
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* applyChange(change);
          yield* Deferred.succeed(reply, "stale worker content");
          const rejection = yield* Fiber.join(delivery).pipe(Effect.result);
          if (change === "message") {
            expect(rejection).toMatchObject({ _tag: "Failure", failure: { reason: "stale" } });
            expect(provider.sent).toEqual([]);
          } else {
            expect(rejection._tag).toBe("Success");
            expect(provider.sent).toEqual([""]);
          }
        }),
      ),
  );

  it.live("denies a worker reply when another Git checkout replaces it at the same path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcs = yield* VcsProcess.VcsProcess;
      const checkouts = yield* CheckoutIdentity.FeatureCheckoutIdentity;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-context-worker-" });
      const checkout = path.join(temp, "checkout");
      const replacement = path.join(temp, "replacement");
      for (const directory of [checkout, replacement]) {
        yield* fs.makeDirectory(directory);
        yield* vcs.run({
          operation: "ContextCoordinator.test.initCheckout",
          command: "git",
          cwd: directory,
          args: ["init", "--template="],
        });
      }
      yield* isolated(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE projection_projects SET workspace_root = ${checkout} WHERE project_id = ${projectId}`;
          const { coordinator } = yield* boot([
            {
              pluginId: "example/worker",
              worker: {
                protocol: "query-v1",
                checkouts,
                query: () =>
                  fs
                    .rename(checkout, path.join(temp, "original"))
                    .pipe(
                      Effect.andThen(fs.rename(replacement, checkout)),
                      Effect.orDie,
                      Effect.as("stale worker content"),
                    ),
              },
              collect: () =>
                Effect.gen(function* () {
                  const error = yield* queryWorker().pipe(Effect.flip);
                  expect(error).toMatchObject({
                    _tag: "FeatureContextReadError",
                    reason: "unavailable",
                  });
                  return [];
                }),
            },
          ]);
          const provider = fakeProvider();
          yield* coordinator.deliver(input(), provider.send, classify);
          expect(provider.sent).toEqual([""]);
          expect(yield* fs.exists(path.join(temp, "original"))).toBe(true);
          yield* checkouts.capture(checkout);
        }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        CheckoutIdentity.layer.pipe(
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("checks the worker's workspace revision again at provider dispatch", () =>
    isolated(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { coordinator } = yield* boot([
          {
            pluginId: "example/worker",
            worker: { protocol: "query-v1", query: () => Effect.succeed("earlier revision") },
            collect: () =>
              queryWorker().pipe(Effect.map((value) => [item("worker", String(value))])),
            duringRevalidation: applyChange("message").pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.orDie,
            ),
          },
        ]);
        const provider = fakeProvider();
        const error = yield* coordinator
          .deliver(input(), provider.send, classify)
          .pipe(Effect.flip);
        expect(error.reason).toBe("stale");
        expect(provider.sent).toEqual([]);
      }),
    ),
  );
});

describe("final plugin context delivery", () => {
  {
    it.effect("delivers unchanged thread and linked PR citations once, with a receipt", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator, store } = yield* boot([
            { pluginId: "example/thread", read: "thread" },
            { pluginId: "example/pr", read: "linked-pr", order: 1 },
          ]);
          const provider = fakeProvider();
          yield* coordinator.deliver(input(), provider.send, classify);
          expect(provider.sent).toEqual([
            "[Plugin context: example/thread/context/note]\nContext from example/thread.\n\n" +
              "[Plugin context: example/pr/context/note]\nContext from example/pr.",
          ]);
          const [receipt] = yield* store.read(scope);
          expect(receipt?.status).toBe("accepted");
          expect(receipt?.plan.map((entry) => entry.pluginId)).toEqual([
            "example/thread",
            "example/pr",
          ]);
          // The same attempt and message never reach the provider twice.
          const replay = yield* coordinator.checkReplay(turn()).pipe(Effect.flip);
          expect(replay.reason).toBe("already-delivered");
        }),
      ),
    );

    it.effect("sends a prompt unchanged with no context contributors and keeps no journal", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator, store } = yield* boot([]);
          const provider = fakeProvider();
          const long = { ...turn(), text: "x".repeat(300_000) };
          expect(yield* coordinator.hasContributors("start")).toBe(false);
          yield* coordinator.deliver(input({ turn: long }), provider.send, classify);
          expect(provider.sent).toEqual([""]);
          expect(yield* store.read(scope)).toEqual([]);
        }),
      ),
    );

    const cases: ReadonlyArray<{
      readonly read: NonNullable<SourceOptions["read"]>;
      readonly version?: "3";
      readonly change: Change;
      readonly stale: boolean;
    }> = [
      { read: "linked-pr", change: "message", stale: false },
      { read: "linked-pr", change: "unrelated-thread", stale: false },
      { read: "linked-pr", change: "unlink", stale: true },
      { read: "linked-pr", change: "unlink-relink", stale: true },
      { read: "linked-pr", change: "worktree-move", stale: true },
      { read: "linked-pr", change: "thread-deleted", stale: true },
      { read: "linked-pr", change: "projected-unlink", stale: true },
      { read: "linked-pr", change: "projected-relink", stale: true },
      { read: "linked-pr", change: "projected-worktree", stale: true },
      { read: "linked-pr", change: "project-root", stale: true },
      { read: "linked-pr", change: "execution-only", stale: false },
      { read: "session", change: "compacted", stale: true },
      { read: "session", change: "message", stale: false },
      { read: "mixed", version: "3", change: "execution-only", stale: true },
      { read: "execution", version: "3", change: "execution-only", stale: true },
      { read: "changes", version: "3", change: "execution-only", stale: true },
      { read: "execution", version: "3", change: "unrelated-thread", stale: false },
      { read: "thread", change: "unrelated-thread", stale: false },
      { read: "thread", change: "message", stale: true },
      { read: "records", change: "message", stale: true },
      { read: "thread", change: "foreign-owner", stale: true },
    ];
    for (const policy of ["required", "optional"] as const) {
      it.effect.each(cases)(
        `${policy} $read context after $change while another contributor waits`,
        ({ read, version, change, stale }) =>
          isolated(
            Effect.gen(function* () {
              const pause = yield* Deferred.make<void>();
              const entered = yield* Deferred.make<void>();
              const { coordinator, store } = yield* boot([
                { pluginId: "example/reader", read, policy, ...(version && { version }) },
                { pluginId: "example/slow", read: "none", order: 1, pause, entered },
              ]);
              const provider = fakeProvider();
              const fiber = yield* coordinator
                .deliver(input(), provider.send, classify)
                .pipe(Effect.forkChild);
              yield* Deferred.await(entered);
              yield* applyChange(change);
              yield* Deferred.succeed(pause, undefined);
              const exit = yield* Fiber.await(fiber);
              const receipts = yield* store.read(scope);
              if (!stale) {
                expect(Exit.isSuccess(exit)).toBe(true);
                expect(provider.sent[0]).toContain("example/reader");
                expect(receipts.map((receipt) => receipt.status)).toEqual(["accepted"]);
                return;
              }
              if (change === "thread-deleted") {
                expect(Exit.isFailure(exit)).toBe(true);
                expect(provider.sent).toEqual([]);
                expect(receipts).toEqual([]);
                return;
              }
              if (policy === "required") {
                expect(Exit.isFailure(exit)).toBe(true);
                expect(provider.sent).toEqual([]);
                expect(receipts.map((receipt) => receipt.status)).toEqual(["unsent"]);
                return;
              }
              // Stale optional context is omitted and the receipt names only what was sent.
              expect(Exit.isSuccess(exit)).toBe(true);
              expect(provider.sent).toEqual([
                "[Plugin context: example/slow/context/note]\nContext from example/slow.",
              ]);
              const accepted = receipts.find((receipt) => receipt.status === "accepted");
              expect(accepted?.plan.map((entry) => entry.pluginId)).toEqual(["example/slow"]);
            }),
          ),
      );
    }

    it.effect.each(["required", "optional"] as const)(
      "%s context from a generation replaced during collection never reaches the provider",
      (policy) =>
        isolated(
          Effect.gen(function* () {
            let current = true;
            const pause = yield* Deferred.make<void>();
            const entered = yield* Deferred.make<void>();
            const { coordinator } = yield* boot([
              { pluginId: "example/replaced", read: "linked-pr", policy, isCurrent: () => current },
              { pluginId: "example/slow", read: "none", order: 1, pause, entered },
            ]);
            const provider = fakeProvider();
            const fiber = yield* coordinator
              .deliver(input(), provider.send, classify)
              .pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            current = false;
            yield* Deferred.succeed(pause, undefined);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.isSuccess(exit)).toBe(policy === "optional");
            expect(provider.sent.join()).not.toContain("example/replaced");
          }),
        ),
    );

    it.effect.each(["optional", "required"] as const)(
      "rechecks a shrinking budget after reserving %s context",
      (policy) =>
        isolated(
          Effect.gen(function* () {
            const { coordinator, store } = yield* boot([
              { pluginId: "example/base" },
              { pluginId: "example/extra", policy, order: 1 },
            ]);
            const provider = fakeProvider();
            let available = 1024;
            const result = yield* coordinator
              .deliver(
                input({
                  budgetBytes: Effect.sync(() => available),
                  onPrepared: () => {
                    available = 100;
                  },
                }),
                provider.send,
                classify,
              )
              .pipe(Effect.result);
            const receipts = yield* store.read(scope);
            if (policy === "required") {
              expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "budget" } });
              expect(provider.sent).toEqual([]);
              expect(receipts).toMatchObject([{ status: "unsent" }]);
            } else {
              expect(result._tag).toBe("Success");
              expect(provider.sent).toEqual([
                "[Plugin context: example/base/context/note]\nContext from example/base.",
              ]);
              expect(receipts.map(({ status }) => status).sort()).toEqual(["accepted", "unsent"]);
              const accepted = receipts.find(({ status }) => status === "accepted");
              expect(accepted?.plan.map(({ pluginId }) => pluginId)).toEqual(["example/base"]);
            }
          }),
        ),
    );

    it.effect.each(["attempt", "compaction"] as const)(
      "stops dispatch when revalidation overlaps a change to the turn (%s)",
      (change) =>
        isolated(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const update =
              change === "attempt"
                ? sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id = ${turn().attemptId}`
                : sql`UPDATE plugin_context_native_sessions SET continuity_epoch = continuity_epoch + 1
              WHERE thread_id = ${threadId}`;
            const { coordinator, store } = yield* boot([
              {
                pluginId: "example/optional",
                policy: "optional",
                duringRevalidation: update.pipe(Effect.asVoid, Effect.orDie),
              },
            ]);
            const provider = fakeProvider();
            const error = yield* coordinator
              .deliver(input(), provider.send, classify)
              .pipe(Effect.flip);
            expect(error).toMatchObject({ reason: "stale" });
            expect(provider.sent).toEqual([]);
            expect(yield* store.read(scope)).toMatchObject([{ status: "unsent" }]);
          }),
        ),
    );

    it.effect("fails closed when the turn target changes before dispatch", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator, store } = yield* boot([
            { pluginId: "example/pr", read: "linked-pr" },
          ]);
          const provider = fakeProvider();
          const error = yield* coordinator
            .deliver(input({ isCurrent: Effect.succeed(false) }), provider.send, classify)
            .pipe(Effect.flip);
          expect(error._tag).toBe("ContextPreparationError");
          expect(provider.sent).toEqual([]);
          expect((yield* store.read(scope)).map((receipt) => receipt.status)).toEqual(["unsent"]);
        }),
      ),
    );

    it.effect("a refused prompt stays retryable; a lost acknowledgement does not", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator } = yield* boot([{ pluginId: "example/pr", read: "linked-pr" }]);
          yield* coordinator
            .deliver(input(), () => Effect.fail(new ProviderRefused()), classify)
            .pipe(Effect.flip);
          yield* coordinator.checkReplay(turn());
          yield* coordinator
            .deliver(
              input(),
              () => Effect.fail(new ProviderRefused()),
              () => "uncertain" as const,
            )
            .pipe(Effect.flip);
          const replay = yield* coordinator.checkReplay(turn()).pipe(Effect.flip);
          expect(replay.reason).toBe("uncertain");
        }),
      ),
    );

    it.effect("cancellation during collection sends nothing and writes no receipt", () =>
      isolated(
        Effect.gen(function* () {
          const pause = yield* Deferred.make<void>();
          const entered = yield* Deferred.make<void>();
          const { coordinator, store } = yield* boot([
            { pluginId: "example/slow", read: "linked-pr", pause, entered },
          ]);
          const provider = fakeProvider();
          const fiber = yield* coordinator
            .deliver(input(), provider.send, classify)
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(fiber);
          expect(provider.sent).toEqual([]);
          expect(yield* store.read(scope)).toEqual([]);
          yield* coordinator.checkReplay(turn());
        }),
      ),
    );

    it.effect("cancellation during provider dispatch leaves delivery uncertain", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator, store } = yield* boot([
            { pluginId: "example/pr", read: "linked-pr" },
          ]);
          const dispatched = yield* Deferred.make<void>();
          const fiber = yield* coordinator
            .deliver(
              input(),
              () => Deferred.succeed(dispatched, undefined).pipe(Effect.andThen(Effect.never)),
              classify,
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(dispatched);
          yield* Fiber.interrupt(fiber);
          expect((yield* store.read(scope)).map((receipt) => receipt.status)).toEqual([
            "uncertain",
          ]);
          const replay = yield* coordinator.checkReplay(turn()).pipe(Effect.flip);
          expect(replay.reason).toBe("uncertain");
        }),
      ),
    );

    it.effect("a restarted host keeps accepted and in-flight receipts out of a resend", () =>
      isolated(
        Effect.gen(function* () {
          const first = yield* boot([{ pluginId: "example/pr", read: "linked-pr" }]);
          yield* first.coordinator.deliver(input(), fakeProvider().send, classify);
          // The process stops after reserving a second turn's receipt, before the provider answers.
          const lost = { ...turn("lost") };
          yield* projectContextTurn({ ...lost, scope });
          yield* first.store.begin(
            {
              ...lost,
              scope,
            },
            [],
          );

          const restarted = yield* boot([{ pluginId: "example/pr", read: "linked-pr" }]);
          expect((yield* restarted.coordinator.checkReplay(turn()).pipe(Effect.flip)).reason).toBe(
            "already-delivered",
          );
          const provider = fakeProvider();
          const error = yield* restarted.coordinator
            .deliver(input({ turn: lost }), provider.send, classify)
            .pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "ContextDeliveryError", reason: "uncertain" });
          expect(provider.sent).toEqual([]);
          // Pending after a process loss reads as uncertain, never as provider acceptance.
          expect(
            (yield* restarted.store.read(scope)).find(
              (receipt) => receipt.request.messageId === lost.messageId,
            )?.status,
          ).toBe("uncertain");
        }),
      ),
    );

    it.effect("a plugin unloaded during collection makes its required context unavailable", () =>
      isolated(
        Effect.gen(function* () {
          const pause = yield* Deferred.make<void>();
          const entered = yield* Deferred.make<void>();
          const { coordinator, close } = yield* boot([
            { pluginId: "example/unloading", read: "linked-pr", pause, entered },
          ]);
          const provider = fakeProvider();
          const fiber = yield* coordinator
            .deliver(input(), provider.send, classify)
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* close("example/unloading");
          const error = yield* Fiber.join(fiber).pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "ContextPreparationError", reason: "unavailable" });
          expect(provider.sent).toEqual([]);
        }),
      ),
    );
  }
});

const seedTransitionHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
    VALUES ('past', ${threadId}, 1, 'fixture', 'pt', 'completed', '2026-12-18', '2026-12-18', '{"userMessageId":"prompt"}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
    VALUES ('prompt', ${threadId}, 'past', 'user', 0, '2026-12-18', '2026-12-18', '{}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    VALUES ('past-item', ${threadId}, 'past', 1, 'user_message', 'completed', '2026-12-18', '{"messageId":"prompt"}')`;
});

const transitionInput = {
  turn: { ...turn(), nativeThreadId: "native-before" },
  coverage: Effect.succeed({ fromRunOrdinal: 1, throughRunOrdinal: 1 }),
  budgetBytes: 8,
};
const restart = ({
  coverage,
}: Parameters<NonNullable<FeatureContextImplementation["transition"]>>[0]) =>
  Effect.succeed({ action: "restart" as const, coverage, summary: "summary" });

describe("session transition admission", () => {
  it.effect(
    "binds a scoped callback to v3 evidence, host writes, erasure and release lifetime",
    () =>
      isolated(
        Effect.gen(function* () {
          yield* seedTransitionHistory;
          const sql = yield* SqlClient.SqlClient;
          const pluginId = "example/context";
          let isolatedCallback = false;
          const { coordinator, close } = yield* boot([
            {
              pluginId,
              version: "3",
              transition: (request) =>
                Effect.gen(function* () {
                  isolatedCallback = Option.isNone(
                    yield* Effect.serviceOption(SqlClient.SqlClient),
                  );
                  const workspace = yield* (yield* FeatureEvidence).readWorkspace;
                  if (
                    request.maxSummaryBytes !== 8 ||
                    request.coverage.revision !== workspace.revision ||
                    request.turn.scope.threadId !== threadId ||
                    request.turn.nativeThreadId !== "native-before"
                  )
                    return { action: "continue" as const };
                  return yield* restart(request);
                }),
            },
          ]);
          expect(yield* coordinator.hasSessionTransitions).toBe(true);
          const prepare = coordinator.prepareSessionTransition(transitionInput);
          const selected = Option.getOrThrow(yield* prepare);
          expect(isolatedCallback).toBe(true);
          expect(selected).toMatchObject({
            pluginId,
            releaseId: "context-v1",
            contributorId: "context",
            summary: "summary",
          });
          yield* applyChange("unrelated-thread");
          expect(yield* selected.isCurrent()).toBe(true);
          yield* applyChange("foreign-owner");
          expect(yield* selected.isCurrent()).toBe(false);
          const refreshed = Option.getOrThrow(yield* prepare);
          yield* appendThreadEvent(threadId, "context-handoff.updated");
          const [event] = yield* sql<{
            sequence: number;
          }>`SELECT MAX(sequence) AS sequence FROM orchestration_events`;
          expect(yield* refreshed.isCurrent()).toBe(false);
          expect(yield* refreshed.isCurrent(event!.sequence)).toBe(true);
          yield* sql`INSERT INTO plugin_context_erased_threads VALUES (${threadId})`;
          expect(yield* refreshed.isCurrent(event!.sequence)).toBe(false);
          expect(Option.isNone(yield* prepare)).toBe(true);
          yield* close(pluginId);
          expect(refreshed.isGenerationCurrent()).toBe(false);
        }),
      ),
  );

  it.effect("withdrawal of the consent read by a transition invalidates the prepared handoff", () =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const sql = yield* SqlClient.SqlClient;
        const pluginId = "example/context";
        yield* sql`INSERT INTO plugin_domain_namespaces (plugin_id, domain_id) VALUES (${pluginId}, 'permissions')`;
        yield* sql`INSERT INTO plugin_domain_aggregates (plugin_id, domain_id, thread_id, state_version, revision, snapshot_json)
        VALUES (${pluginId}, 'permissions', ${threadId}, 1, 1, '{"enabled":true}')`;
        const { coordinator } = yield* boot([
          {
            pluginId,
            transition: (request) =>
              Effect.gen(function* () {
                yield* (yield* FeatureContextInvocation).readDomainSnapshot("permissions");
                return yield* restart(request);
              }),
          },
        ]);
        const selected = Option.getOrThrow(
          yield* coordinator.prepareSessionTransition(transitionInput),
        );
        expect(yield* selected.isCurrent()).toBe(true);
        yield* sql`UPDATE plugin_domain_aggregates SET revision = 2, snapshot_json = '{"enabled":false}'
        WHERE plugin_id = ${pluginId} AND domain_id = 'permissions' AND thread_id = ${threadId}`;
        expect(yield* selected.isCurrent()).toBe(false);
      }),
    ),
  );

  it.effect("a run added to the live range invalidates the prepared handoff", () =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const { coordinator } = yield* boot([{ pluginId: "example/context", transition: restart }]);
        let throughRunOrdinal = 1;
        const selected = Option.getOrThrow(
          yield* coordinator.prepareSessionTransition({
            ...transitionInput,
            coverage: Effect.sync(() => ({ fromRunOrdinal: 1, throughRunOrdinal })),
          }),
        );
        expect(yield* selected.isCurrent()).toBe(true);
        // Nothing is written, so the evidence revision cannot catch this instead.
        throughRunOrdinal = 2;
        expect(yield* selected.isCurrent()).toBe(false);
      }),
    ),
  );

  it.effect("never calls a contributor for missing, partial or replayed history", () =>
    isolated(
      Effect.gen(function* () {
        let calls = 0;
        const { coordinator, store } = yield* boot([
          {
            pluginId: "example/context",
            transition: (request) => {
              calls++;
              return restart(request);
            },
          },
        ]);
        const prepare = coordinator.prepareSessionTransition(transitionInput);
        expect(Option.isNone(yield* prepare)).toBe(true);
        yield* seedTransitionHistory;
        expect(
          Option.isNone(
            yield* coordinator.prepareSessionTransition({
              ...transitionInput,
              coverage: Effect.succeed({ fromRunOrdinal: 1, throughRunOrdinal: 2 }),
            }),
          ),
        ).toBe(true);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('answer', ${threadId}, 'past', 'assistant', 0, '2026-12-18', '2026-12-18', '{}')`;
        expect(Option.isNone(yield* prepare)).toBe(true);
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('answer-item', ${threadId}, 'past', 2, 'assistant_message', 'completed', '2026-12-18', '{"messageId":"answer"}')`;
        const id = yield* store.begin({ ...transitionInput.turn, scope }, []);
        expect(Option.isNone(yield* prepare)).toBe(true);
        yield* store.settle(id, "accepted");
        expect(Option.isNone(yield* prepare)).toBe(true);
        expect(calls).toBe(0);
      }),
    ),
  );

  it.effect.each(["wrong-range", "oversized", "revoked", "failed"] as const)(
    "rejects a %s required transition",
    (failure) =>
      isolated(
        Effect.gen(function* () {
          yield* seedTransitionHistory;
          let current = true;
          const { coordinator } = yield* boot([
            {
              pluginId: "example/context",
              isCurrent: () => current,
              transition: ({ coverage }) => {
                if (failure === "failed") return Effect.die("callback defect");
                if (failure === "revoked") current = false;
                return Effect.succeed({
                  action: "restart",
                  coverage:
                    failure === "wrong-range" ? { ...coverage, throughRunOrdinal: 2 } : coverage,
                  summary: failure === "oversized" ? "界界界" : "summary",
                });
              },
            },
          ]);
          const error = yield* Effect.flip(coordinator.prepareSessionTransition(transitionInput));
          expect(error.reason).toBe(failure === "revoked" ? "stale" : "invalid-source");
        }),
      ),
  );

  it.effect.each([
    ["fails", Effect.die("callback defect")],
    ["interrupts itself", Effect.interrupt],
  ] as const)("skips an optional transition contributor that %s", ([, failure]) =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const { coordinator } = yield* boot([
          {
            pluginId: "example/failing",
            policy: "optional",
            transition: () => failure,
          },
          { pluginId: "example/context", transition: restart },
        ]);
        const selected = Option.getOrThrow(
          yield* coordinator.prepareSessionTransition(transitionInput),
        );
        expect(selected.pluginId).toBe("example/context");
      }),
    ),
  );

  it.effect("refuses two contributors that both propose a transition", () =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const { coordinator } = yield* boot([
          { pluginId: "example/first", policy: "optional", transition: restart },
          { pluginId: "example/second", policy: "optional", transition: restart },
        ]);
        const error = yield* Effect.flip(coordinator.prepareSessionTransition(transitionInput));
        expect(error.reason).toBe("invalid-source");
      }),
    ),
  );

  it.effect("refuses a transition callback that runs past its allowance as unavailable", () =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const entered = yield* Deferred.make<void>();
        const { coordinator } = yield* boot([
          {
            pluginId: "example/context",
            transition: () =>
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          },
        ]);
        const fiber = yield* coordinator
          .prepareSessionTransition(transitionInput)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(entered);
        yield* TestClock.adjust("3 seconds");
        // Bounded in real time, so a longer allowance fails here instead of hanging.
        const error = yield* Fiber.join(fiber).pipe(
          Effect.timeoutOption("3 seconds"),
          TestClock.withLive,
        );
        expect(Option.getOrUndefined(error)?.reason).toBe("unavailable");
      }),
    ),
  );

  it.effect("refuses a transition whose plugin closes during the callback as unavailable", () =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const entered = yield* Deferred.make<void>();
        const { coordinator, close } = yield* boot([
          {
            pluginId: "example/context",
            transition: () =>
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          },
        ]);
        const fiber = yield* coordinator
          .prepareSessionTransition(transitionInput)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(entered);
        // The clock never moves, so only the close can end the callback.
        yield* close("example/context");
        expect((yield* Fiber.join(fiber)).reason).toBe("unavailable");
      }),
    ),
  );
});

describe("handoff summaries", () => {
  const summaryInput = {
    turn: turn(),
    threadIds: new Set([threadId]),
    itemIds: new Set(["past-item"]),
    stalePluginIds: new Set<string>(),
  };
  const cite: NonNullable<FeatureContextImplementation["summarizeHandoff"]> = ({ items }) =>
    Effect.gen(function* () {
      yield* (yield* FeatureEvidence).readWorkspace;
      return [{ text: "What happened before.", itemIds: [items[0]!.itemId] }];
    });

  it.effect("tells a changed source from the handoff the host itself records", () =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const { coordinator, close } = yield* boot([
          { pluginId: "example/memory", summarizeHandoff: cite },
        ]);
        const [offer] = yield* coordinator.summarizeHandoff(summaryInput);
        if (!offer || "unavailable" in offer) return yield* Effect.die("missing summary");
        yield* appendThreadEvent(threadId, "context-handoff.updated");
        yield* appendThreadEvent(threadId, "provider-thread.updated");
        expect(yield* offer.isCurrent).toBe(true);
        yield* appendThreadEvent(threadId, "message.updated");
        yield* appendThreadEvent(threadId, "context-handoff.updated");
        expect(yield* offer.isCurrent).toBe(false);
        // A rollback changes the state of runs other than the one that starts.
        const [later] = yield* coordinator.summarizeHandoff(summaryInput);
        if (!later || "unavailable" in later) return yield* Effect.die("missing summary");
        yield* appendThreadEvent(threadId, "run.updated");
        expect(yield* later.isCurrent).toBe(false);
        // A context restart needs a plugin that is running, not one that is only enabled.
        expect(yield* coordinator.hasHandoffSummaries).toBe(true);
        yield* close("example/memory");
        expect(yield* coordinator.hasHandoffSummaries).toBe(false);
      }),
    ),
  );

  it.effect("leaves work that ignores its time limit behind, and starts it only once", () =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
        let calls = 0;
        const { coordinator } = yield* boot([
          {
            pluginId: "example/stuck",
            summarizeHandoff: () => {
              calls++;
              return Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as([]),
                Effect.uninterruptible,
              );
            },
          },
        ]);
        const fiber = yield* coordinator.summarizeHandoff(summaryInput).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* TestClock.adjust("3 seconds");
        const missing = [{ pluginId: "example/stuck", unavailable: true }];
        // Bounded in real time, so waiting for the plugin fails here instead of hanging.
        const offers = yield* Fiber.join(fiber).pipe(
          Effect.timeoutOption("3 seconds"),
          TestClock.withLive,
        );
        expect(Option.getOrUndefined(offers)).toEqual(missing);
        expect(yield* coordinator.summarizeHandoff(summaryInput)).toEqual(missing);
        expect(calls).toBe(1);
      }),
    ),
  );
});
