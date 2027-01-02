import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { PluginOperationInput } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  FEATURE_PLUGIN_API_VERSION,
  decodeFeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import type {
  FeatureDomainValidationInput,
  FeatureTaskContext,
} from "@t3tools/plugin-api/feature-domain";
import type { FeatureContextInvocation } from "@t3tools/plugin-api/feature-context";
import type { FeatureEvidence, FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
import type { FeatureGeneration } from "@t3tools/plugin-api/feature-generation";
import type {
  FeatureProjectWorker,
  FeatureProjectWorkerResources,
} from "@t3tools/plugin-api/feature-project-workers";
import { FeatureInvocation, implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FeatureCheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";
import { compileFeatureOperations, makeFeatureInvoker } from "./FeatureRuntime.ts";

const environmentId = EnvironmentId.make("environment:project-features");
const projectId = ProjectId.make("project:with-thread");
const zeroThreadProjectId = ProjectId.make("project:zero-thread");
const threadId = ThreadId.make("thread:project-features");
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const principal = { sessionId: "session:reader", scopes: [AuthOrchestrationReadScope] };

const projectDefinition = defineFeatureOperation({
  localId: "read-project",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({ echo: Schema.String }),
  output: Schema.Struct({
    scope: Schema.Struct({
      type: Schema.Literal("project"),
      environmentId: Schema.String,
      projectId: Schema.String,
    }),
    echo: Schema.String,
    sessionId: Schema.String,
    threadVisible: Schema.Boolean,
    canQueryWorker: Schema.Boolean,
  }),
  error: Schema.String,
});
const projectReader = (
  duringRead: Effect.Effect<void, string, Scope.Scope | FeatureServiceInvocation>,
) =>
  implementFeatureOperation(projectDefinition, (input) =>
    Effect.gen(function* () {
      const invocation = yield* FeatureServiceInvocation;
      const thread = yield* Effect.serviceOption(FeatureInvocation);
      yield* duringRead;
      return {
        scope: invocation.scope as Extract<typeof invocation.scope, { readonly type: "project" }>,
        echo: input.echo,
        sessionId: (invocation.principal as { readonly sessionId: string }).sessionId,
        threadVisible: Option.isSome(thread),
        canQueryWorker:
          invocation.queryProjectRoot !== undefined ||
          invocation.queryProjectRepository !== undefined,
      };
    }),
  );
const threadDefinition = defineFeatureOperation({
  localId: "read-thread",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ echo: Schema.String }),
  output: Schema.Struct({ threadId: Schema.String }),
  error: Schema.Never,
});
const readThread = implementFeatureOperation(threadDefinition, () =>
  FeatureInvocation.useSync(({ scope }) => ({ threadId: scope.threadId })),
);

type DeclaredOperation = {
  readonly localId: string;
  readonly version: string;
  readonly scope: "project" | "thread";
  readonly access: "read";
};
const releaseWith = (extra: ReadonlyArray<DeclaredOperation> = []) =>
  decodeFeaturePluginSelection({
    format: 1,
    plugins: [
      {
        enabled: true,
        release: {
          format: 29,
          pluginId: "example/project",
          releaseId: "project-v1",
          hostApiVersion: FEATURE_PLUGIN_API_VERSION,
          effectVersion: effectPackageJson.version,
          reactVersion: "19.2.4",
          operations: [
            { localId: projectDefinition.localId, version: "1", scope: "project", access: "read" },
            { localId: threadDefinition.localId, version: "1", scope: "thread", access: "read" },
            ...extra,
          ],
          contributions: [],
          artifacts: {
            node: {
              entry: "https://plugins.example.test/project/v1/node/mf-manifest.json",
              expose: "./feature",
            },
            web: { entry: "/federation/project/v1/web/mf-manifest.json", expose: "./feature" },
          },
        },
      },
    ],
  }).plugins[0]!.release;
const release = releaseWith();

const layerRecords = Layer.merge(ProjectStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.tap((context) =>
    Effect.gen(function* () {
      const projects = Context.get(context, ProjectStore.ProjectStoreV2);
      const threads = Context.get(context, ProjectionStore.ProjectionStoreV2);
      const at = DateTime.formatIso(now);
      for (const [sequence, id] of [projectId, zeroThreadProjectId].entries()) {
        yield* projects.apply({
          aggregateKind: "project",
          aggregateId: id,
          occurredAt: at,
          sequence: sequence + 1,
          eventId: EventId.make(`event:${id}`),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: id,
            title: "Registered project",
            workspaceRoot: `/workspace/${id}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
      }
      const thread = makeThread(threadId, now, { projectId, title: "Thread" });
      yield* threads.apply(threadCreatedEvent("event:thread:created", thread));
    }),
  ),
);

// Exercise dispatch directly with a controlled activation and live SQLite records.
const generation = "gen-project";
const build = (
  duringRead: (
    projects: ProjectStore.ProjectStoreV2["Service"],
  ) => Effect.Effect<void, string, Scope.Scope> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      Layer.merge(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        layerRecords,
      ),
    );
    const projects = Context.get(context, ProjectStore.ProjectStoreV2);
    const operations = compileFeatureOperations(
      [projectReader(duringRead(projects)), readThread],
      release,
    );
    const scope = yield* Scope.fork(yield* Effect.scope);
    const active = new Map([
      [
        release.pluginId,
        {
          releaseId: release.releaseId,
          generation,
          scope,
          operations,
          queryWorker: undefined,
        },
      ],
    ]);
    const invoke = yield* makeFeatureInvoker(active, () => false).pipe(Effect.provide(context));
    return { invoke, projects };
  });

it.effect("checks the project grant before and after a thread checkout operation", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      FeatureProjectRepositories.layer.pipe(
        Layer.provide(TaskFolderStore.layer),
        Layer.provideMerge(Layer.mergeAll(layerRecords, layerIdentity)),
        Layer.provide(VcsProcess.layer),
        Layer.provide(NodeServices.layer),
      ),
    );
    const repositories = Context.get(
      context,
      FeatureProjectRepositories.FeatureProjectRepositories,
    );
    const log: string[] = [];
    const operation = implementFeatureOperation(
      defineFeatureOperation({ ...threadDefinition, requiresCheckout: true }),
      () =>
        Effect.sync(() => {
          log.push("run");
          return { threadId };
        }),
    );
    const scope = yield* Scope.fork(yield* Effect.scope);
    const invoke = yield* makeFeatureInvoker(
      new Map([
        [
          release.pluginId,
          {
            releaseId: release.releaseId,
            generation,
            scope,
            projectFolder: true,
            queryWorker: undefined,
            operations: compileFeatureOperations([projectReader(Effect.void), operation], release),
          },
        ],
      ]),
      () => false,
    ).pipe(
      Effect.provideService(FeatureProjectRepositories.FeatureProjectRepositories, {
        ...repositories,
        workspaceAccess: (id, checkout) =>
          Effect.sync(() => {
            expect([id, checkout]).toEqual([projectId, null]);
            log.push("admit");
            return {
              checkout: undefined,
              verify: Effect.suspend(() => {
                log.push("verify");
                return Effect.fail(
                  new FeatureProjectRepositories.FeatureProjectRepositoryError({
                    reason: "unavailable",
                  }),
                );
              }),
            };
          }),
      }),
      Effect.provide(context),
    );
    const reader = { ...principal, scopes: [...principal.scopes, AuthFilesystemReadScope] };
    const result = yield* invoke(
      request({
        operationId: threadDefinition.localId,
        scope: { environmentId, projectId, threadId },
      }),
      reader,
    ).pipe(Effect.result);
    expect(log).toEqual(["admit", "run", "verify"]);
    expect(result).toMatchObject({ _tag: "Failure", failure: { code: "unavailable" } });
  }).pipe(Effect.scoped),
);

const projectScope = { type: "project" as const, environmentId, projectId: zeroThreadProjectId };

const updateProject = (
  projects: ProjectStore.ProjectStoreV2["Service"],
  change: { readonly workspaceRoot: string } | { readonly archivedAt: string },
) => {
  const at = DateTime.formatIso(now);
  return projects
    .apply({
      aggregateKind: "project",
      aggregateId: zeroThreadProjectId,
      occurredAt: at,
      sequence: 3,
      eventId: EventId.make("event:project:updated"),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: { projectId: zeroThreadProjectId, updatedAt: at, ...change },
    })
    .pipe(Effect.orDie);
};

function request(patch: Partial<PluginOperationInput> = {}): PluginOperationInput {
  return {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation,
    operationId: projectDefinition.localId,
    operationVersion: "1",
    requestId: "request:project",
    scope: projectScope,
    input: { echo: "hello" },
    ...patch,
  };
}

const failureCode = <A>(effect: Effect.Effect<A, { readonly code: string }>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.code));

const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(environmentId),
});

// Adding a host read, including an optional one, requires classifying its authority.
// The values name the repository service that admits the read, or its non-filesystem source.
type Source =
  | keyof FeatureProjectRepositories.FeatureProjectRepositories["Service"]
  | "invocation"
  | "thread history"
  | "plugin state"
  | "release";
type Surfaces = {
  project: FeatureServiceInvocation["Service"];
  thread: FeatureInvocation["Service"];
  evidence: FeatureEvidence["Service"];
  worker: FeatureProjectWorker["Service"];
  resources: FeatureProjectWorkerResources["Service"];
  changes: FeatureProjectEvidence["Service"];
  context: FeatureContextInvocation["Service"];
  generation: FeatureGeneration["Service"];
  validation: FeatureDomainValidationInput;
  task: FeatureTaskContext["Service"];
};
const access = {
  validation: {
    command: "invocation",
    queryProjectWorker: "workspaceAccess",
    readProjectRecord: "plugin state",
  },
  task: {
    claim: "invocation",
    snapshot: "plugin state",
    logicalTime: "invocation",
    allocatedIds: "invocation",
    queryProjectWorker: "workspaceAccess",
    beginThreadRevalidation: "thread history",
  },
  project: {
    scope: "invocation",
    principal: "invocation",
    pluginId: "invocation",
    consumerPluginId: "invocation",
    queryProjectRoot: "workspaceAccess",
    readProjectRepositories: "projectRepositories",
    queryProjectRepository: "projectRepositories",
    readOpenIssues: "readableFolders",
    readOpenPullRequests: "readableFolders",
    generationModels: "invocation",
    readProjectWorktrees: "projectWorktrees",
    queryProjectWorktree: "projectWorktrees",
    readProjectFolder: "projectFolder",
  },
  thread: {
    scope: "invocation",
    principal: "invocation",
    checkout: "workspaceAccess",
    readThreadContext: "thread history",
    readDomainSnapshot: "plugin state",
    readDelegationLinks: "thread history",
    readEnvironment: "invocation",
    listPeers: "invocation",
    readPeer: "invocation",
    generationModels: "invocation",
    readDescendantTool: "invocation",
    queryProjectWorker: "threadRepositories",
  },
  evidence: {
    readWorkspace: "workspaceAccess",
    readWorkspaceWithRepositories: "threadRepositories",
    readCheckoutIdentity: "workspaceAccess",
    readCheckpointFileVersion: "workspaceAccess",
    // Only the live thread row includes a current checkout. Other record kinds are history.
    query: "workspaceAccess",
    readLatestCompaction: "thread history",
    readRecord: "workspaceAccess",
    readRecords: "workspaceAccess",
    readChanges: "thread history",
    readLinkedPullRequest: "thread history",
  },
  worker: {
    projectsStarted: "invocation",
    workerId: "invocation",
    generation: "invocation",
    cache: "projectInventory",
    project: "projectInventory",
    worktrees: "projectInventory",
  },
  resources: { dataPath: "release", open: "projectInventory" },
  changes: {
    thread: "thread history",
    readChanges: "thread history",
    awaitChange: "thread history",
  },
  context: {
    scope: "invocation",
    readDomainSnapshot: "plugin state",
    queryProjectWorker: "workspaceAccess",
    readNativeSession: "thread history",
    readDeliveries: "plugin state",
    queryDeliveries: "plugin state",
    readDeliveryObservations: "plugin state",
  },
  generation: {
    withDispatchAdmission: "invocation",
    provider: "invocation",
    capabilities: "invocation",
    generate: "workspaceAccess",
  },
} as const satisfies { [K in keyof Surfaces]: Record<keyof Surfaces[K], Source> };

describe("project-scoped feature operations", () => {
  it.effect("offers declared project reads only, and none of them to a linked caller", () =>
    Effect.gen(function* () {
      const offered: Array<ReadonlyArray<string>> = [];
      const operations = compileFeatureOperations(
        [
          projectReader(
            FeatureServiceInvocation.useSync((invocation) => {
              const ordinary = new Set(["workspaceAccess", "projectRepositories", "invocation"]);
              offered.push(
                Object.keys(invocation)
                  .filter(
                    (name) => !ordinary.has(access.project[name as keyof typeof access.project]),
                  )
                  .toSorted(),
              );
            }),
          ),
          readThread,
        ],
        release,
      );
      const context = yield* Layer.build(
        Layer.mergeAll(
          layerRecords,
          layerIdentity,
          Layer.mergeAll(
            FeatureCheckoutIdentity.layer,
            FeatureProjectRepositories.layer.pipe(
              Layer.provide(TaskFolderStore.layer),
              Layer.provide(layerRecords),
              Layer.provide(layerIdentity),
            ),
          ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer)),
        ),
      );
      const scope = yield* Scope.fork(yield* Effect.scope);
      const unused = () => Effect.die("The handler only looks at what it was offered.");
      const invoker = (declared: boolean) =>
        makeFeatureInvoker(
          new Map([
            [
              release.pluginId,
              {
                releaseId: release.releaseId,
                generation,
                scope,
                operations,
                queryWorker: unused,
                openIssues: declared,
                openPullRequests: declared,
                projectWorktrees: declared,
                projectFolder: declared,
              },
            ],
          ]),
          () => false,
          { issues: { list: unused }, pullRequests: { list: unused, repositoryFolders: unused } },
        ).pipe(Effect.provide(context));
      const invoke = yield* invoker(true);
      const reader = { ...principal, scopes: [...principal.scopes, AuthFilesystemReadScope] };
      yield* invoke(request(), reader);
      yield* invoke(request(), reader, {
        name: "linked",
        environmentId,
        threadId,
        requestId: "request:linked",
        input: {},
        peer: { mode: "incoming" },
      });
      yield* (yield* invoker(false))(request(), reader);
      expect(offered).toEqual([
        [
          "queryProjectWorktree",
          "readOpenIssues",
          "readOpenPullRequests",
          "readProjectFolder",
          "readProjectWorktrees",
        ],
        [],
        [],
      ]);
    }).pipe(Effect.scoped),
  );

  it.live.each([false, true])(
    "hides another project's repository from pull request reads, with the folder read declared: %s",
    (projectFolder) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vcs = yield* VcsProcess.VcsProcess;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-plain-scope-" }),
        );
        const names = ["alpha", "beta"];
        for (const name of names) {
          const cwd = path.join(root, name);
          yield* fs.makeDirectory(cwd);
          const args = ["-C", cwd, "init", "--template="];
          yield* vcs.run({ operation: "test.plain-scope", command: "git", cwd, args });
        }
        const context = yield* Layer.build(
          Layer.mergeAll(
            FeatureCheckoutIdentity.layer,
            FeatureProjectRepositories.layer.pipe(Layer.provide(TaskFolderStore.layer)),
          ).pipe(Layer.provideMerge(Layer.mergeAll(layerRecords, layerIdentity))),
        );
        const projects = Context.get(context, ProjectStore.ProjectStoreV2);
        yield* updateProject(projects, { workspaceRoot: root });
        const github = SourceControlProviderKind.make("github");
        const at = DateTime.formatIso(now);
        const list = (folders: ReadonlyArray<string>) => ({
          viewers: {},
          providers: [
            {
              host: "fixture",
              kind: github,
              searchesOnHost: false,
              projectCount: 1,
              configured: true,
              detail: null,
            },
          ],
          entries: folders.map((name, number) => ({
            provider: github,
            host: "fixture",
            projectId: zeroThreadProjectId,
            projectTitle: "Registered project",
            repository: name,
            number: number + 1,
            title: name,
            url: `https://fixture.example/${name}`,
            author: null,
            headBranch: "topic",
            baseBranch: "main",
            state: "open" as const,
            isDraft: false,
            mergeability: "mergeable" as const,
            additions: 0,
            deletions: 0,
            createdAt: at,
            updatedAt: at,
            viewerReviewRequested: false,
            labels: [],
          })),
          errors: [],
          truncated: false,
          nextCursors: {},
        });
        const seen: string[][] = [];
        const issueProofs: unknown[] = [];
        const operations = compileFeatureOperations(
          [
            projectReader(
              Effect.gen(function* () {
                const { readOpenPullRequests, readProjectFolder, readOpenIssues } =
                  yield* FeatureServiceInvocation;
                expect(readProjectFolder !== undefined).toBe(projectFolder);
                yield* readOpenIssues!.pipe(Effect.orDie);
                const read = yield* readOpenPullRequests!.pipe(Effect.orDie);
                expect(read.failures).toEqual(seen.length === 2 ? ["failed"] : []);
                seen.push(read.pullRequests.map(({ repository }) => repository));
              }),
            ),
            readThread,
          ],
          release,
        );
        const invoke = yield* makeFeatureInvoker(
          new Map([
            [
              release.pluginId,
              {
                releaseId: release.releaseId,
                generation,
                scope: yield* Scope.fork(yield* Effect.scope),
                operations,
                queryWorker: () => Effect.die("No worker is asked."),
                openPullRequests: true,
                openIssues: true,
                projectFolder,
              },
            ],
          ]),
          () => false,
          {
            issues: {
              list: (_input, proof) => {
                issueProofs.push(proof);
                return Effect.succeed({
                  entries: [],
                  errors: [],
                  nextCursors: {},
                  viewers: {},
                  trackers: [
                    {
                      tracker: IssueTrackerKind.make("github"),
                      configured: true,
                      host: "fixture",
                      projectCount: 1,
                      capabilities: null,
                      detail: null,
                    },
                  ],
                });
              },
            },
            pullRequests: {
              list: (_input, folders?: ReadonlyArray<string>) =>
                Effect.succeed(
                  list(names.filter((name) => folders?.includes(path.join(root, name)) !== false)),
                ),
              repositoryFolders: (_id, checkouts) =>
                Effect.succeed({
                  repositories: names
                    .map((name) => ({
                      host: "fixture",
                      repository: name,
                      folders: [path.join(root, name)],
                    }))
                    .filter(({ folders }) => checkouts?.has(folders[0]!) !== false),
                  wasListed: () => true,
                }),
            },
          },
        ).pipe(Effect.provide(context));
        const reader = { ...principal, scopes: [...principal.scopes, AuthFilesystemReadScope] };
        yield* invoke(request(), reader);
        yield* projects.apply({
          aggregateKind: "project",
          aggregateId: ProjectId.make("project:beta"),
          occurredAt: at,
          sequence: 4,
          eventId: EventId.make("event:project:beta"),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: ProjectId.make("project:beta"),
            title: "Beta",
            workspaceRoot: path.join(root, "beta"),
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        yield* invoke(request(), reader);
        expect(seen).toEqual([["alpha", "beta"], ["alpha"]]);
        // An issue-only plugin must never fall back to resolving Git from the folder path.
        expect(issueProofs).toEqual([
          expect.objectContaining({ key: expect.any(String) }),
          expect.objectContaining({ key: expect.any(String) }),
        ]);
        yield* fs.writeFileString(
          path.join(root, ".git"),
          "gitdir: " + path.join(root, "beta", ".git") + "\n",
        );
        yield* invoke(request(), reader);
        expect(issueProofs.at(-1)).toBeNull();
      }).pipe(
        Effect.scoped,
        Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  it.live("lists a plain project folder to a thread working in it, and to nothing else", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcs = yield* VcsProcess.VcsProcess;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-folder-" }),
      );
      for (const name of ["alpha", "beta"]) {
        const cwd = path.join(root, name);
        yield* fs.makeDirectory(cwd);
        yield* vcs.run({
          operation: "test.thread-folder",
          command: "git",
          cwd,
          args: ["-C", cwd, "init", "--template="],
        });
      }
      yield* fs.writeFileString(path.join(root, "notes.txt"), "plain\n");
      const context = yield* Layer.build(
        Layer.mergeAll(
          FeatureCheckoutIdentity.layer,
          FeatureProjectRepositories.layer.pipe(Layer.provide(TaskFolderStore.layer)),
        ).pipe(Layer.provideMerge(Layer.mergeAll(layerRecords, layerIdentity))),
      );
      const projects = Context.get(context, ProjectStore.ProjectStoreV2);
      const threads = Context.get(context, ProjectionStore.ProjectionStoreV2);
      const at = DateTime.formatIso(now);
      yield* projects
        .apply({
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          sequence: 5,
          eventId: EventId.make("event:project:plain-root"),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.meta-updated",
          payload: { projectId, updatedAt: at, workspaceRoot: root },
        })
        .pipe(Effect.orDie);
      let moveDuringRead = false;
      let events = 0;
      const moveThread = (worktreePath: string | null) =>
        threads
          .apply({
            id: EventId.make(`event:thread:moved:${++events}`),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: { ...makeThread(threadId, now, { projectId, title: "Thread" }), worktreePath },
          })
          .pipe(Effect.orDie);
      const folderDefinition = defineFeatureOperation({
        localId: "list-folder",
        version: "1",
        scope: "thread",
        access: "read",
        input: Schema.Struct({}),
        output: Schema.Struct({
          offered: Schema.Boolean,
          listed: Schema.NullOr(Schema.Array(Schema.String)),
        }),
        error: Schema.Never,
      });
      const listFolder = implementFeatureOperation(folderDefinition, () =>
        Effect.gen(function* () {
          const { readProjectFolder } = yield* FeatureServiceInvocation;
          if (readProjectFolder === undefined) return { offered: false, listed: null };
          // The thread leaves the project folder while its listing is being read.
          if (moveDuringRead) yield* moveThread(path.join(root, "alpha"));
          const folder = yield* readProjectFolder.pipe(Effect.option);
          return {
            offered: true,
            listed: Option.isSome(folder)
              ? [
                  ...folder.value.files.map(({ path: file }) => file),
                  ...folder.value.repositories.map(({ path: repository }) => repository),
                ].toSorted()
              : null,
          };
        }),
      );
      const folderRelease = releaseWith([
        { localId: folderDefinition.localId, version: "1", scope: "thread", access: "read" },
      ]);
      const pluginScope = yield* Scope.fork(yield* Effect.scope);
      const invoker = (projectFolder: boolean) =>
        makeFeatureInvoker(
          new Map([
            [
              folderRelease.pluginId,
              {
                releaseId: folderRelease.releaseId,
                generation,
                scope: pluginScope,
                operations: compileFeatureOperations(
                  [projectReader(Effect.void), readThread, listFolder],
                  folderRelease,
                ),
                queryWorker: () => Effect.die("A folder listing never asks the worker."),
                projectFolder,
              },
            ],
          ]),
          () => false,
        ).pipe(Effect.provide(context));
      const invokeList = (
        projectFolder: boolean,
        scopes = [...principal.scopes, AuthFilesystemReadScope],
      ) =>
        Effect.flatMap(invoker(projectFolder), (invoke) =>
          invoke(
            request({
              operationId: folderDefinition.localId,
              requestId: "request:list-folder",
              scope: { environmentId, projectId, threadId },
              input: {},
            }),
            { ...principal, scopes },
          ),
        );
      const list = (...args: Parameters<typeof invokeList>) =>
        invokeList(...args).pipe(Effect.map(({ value }) => value));

      expect(yield* list(true)).toEqual({ offered: true, listed: ["alpha", "beta", "notes.txt"] });
      expect(yield* list(false)).toEqual({ offered: false, listed: null });
      expect(yield* list(true, principal.scopes)).toEqual({ offered: false, listed: null });
      // A thread that leaves the project folder during the read gets neither the listing nor an answer.
      moveDuringRead = true;
      expect(yield* failureCode(invokeList(true))).toBe("invalid-scope");
      moveDuringRead = false;
      // A thread in a worktree of one repository is not working in the project folder.
      expect(yield* list(true)).toEqual({ offered: false, listed: null });
      yield* moveThread(null);
      expect(yield* list(true)).toEqual({ offered: true, listed: ["alpha", "beta", "notes.txt"] });
    }).pipe(
      Effect.scoped,
      Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );

  it.effect("binds issue and model reads to a declared local invocation only", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const context = yield* Layer.build(
        FeatureProjectRepositories.layer.pipe(
          Layer.provide(TaskFolderStore.layer),
          Layer.provideMerge(Layer.mergeAll(layerRecords, layerIdentity)),
          Layer.provide(VcsProcess.layer),
          Layer.provide(NodeServices.layer),
        ),
      );
      let retainedIssues: FeatureServiceInvocation["Service"]["readOpenIssues"];
      let retainedPullRequests: FeatureServiceInvocation["Service"]["readOpenPullRequests"];
      let retainedProjectModels: FeatureServiceInvocation["Service"]["generationModels"];
      let retainedModels: FeatureInvocation["Service"]["generationModels"];
      const operations = compileFeatureOperations(
        [
          projectReader(
            Effect.gen(function* () {
              const { readOpenIssues, readOpenPullRequests, generationModels } =
                yield* FeatureServiceInvocation;
              expect(readOpenPullRequests === undefined).toBe(readOpenIssues === undefined);
              expect(generationModels === undefined).toBe(readOpenIssues === undefined);
              if (!readOpenIssues || !readOpenPullRequests) return;
              retainedPullRequests = readOpenPullRequests;
              expect((yield* readOpenPullRequests.pipe(Effect.orDie)).pullRequests).toEqual([]);
              retainedIssues = readOpenIssues;
              expect((yield* readOpenIssues.pipe(Effect.orDie)).issues).toEqual([]);
              retainedProjectModels = generationModels;
              expect(yield* generationModels!.pipe(Effect.orDie)).toMatchObject([
                { model: "fixture" },
              ]);
            }),
          ),
          implementFeatureOperation(threadDefinition, () =>
            Effect.gen(function* () {
              const { scope, generationModels } = yield* FeatureInvocation;
              if (generationModels) {
                retainedModels = generationModels;
                expect(yield* generationModels.pipe(Effect.orDie)).toMatchObject([
                  { model: "fixture" },
                ]);
              }
              return { threadId: scope.threadId };
            }),
          ),
        ],
        release,
      );
      const scope = yield* Scope.fork(yield* Effect.scope);
      for (const allowed of [false, true]) {
        const invoke = yield* makeFeatureInvoker(
          new Map([
            [
              release.pluginId,
              {
                releaseId: release.releaseId,
                generation,
                scope,
                operations,
                queryWorker: undefined,
                openIssues: allowed,
                openPullRequests: allowed,
                hasGenerationTasks: allowed,
              },
            ],
          ]),
          () => false,
          {
            issues: {
              list: (input) =>
                Effect.sync(() => {
                  calls.push(input.projectId ?? "unscoped");
                  return {
                    entries: [],
                    errors: [],
                    nextCursors: {},
                    viewers: {},
                    trackers: [
                      {
                        tracker: IssueTrackerKind.make("github"),
                        configured: true,
                        host: "fixture",
                        projectCount: 1,
                        capabilities: null,
                        detail: null,
                      },
                    ],
                  };
                }),
            },
            pullRequests: {
              repositoryFolders: () => Effect.succeed({ repositories: [], wasListed: () => true }),
              list: (input) =>
                Effect.sync(() => {
                  calls.push(`pull requests of ${input.projectId}`);
                  return {
                    viewers: {},
                    providers: [
                      {
                        host: "fixture",
                        kind: SourceControlProviderKind.make("github"),
                        searchesOnHost: false,
                        projectCount: 1,
                        configured: true,
                        detail: null,
                      },
                    ],
                    entries: [],
                    errors: [],
                    truncated: false,
                    nextCursors: {},
                  };
                }),
            },
            providers: {
              models: (id) =>
                Effect.sync(() => {
                  calls.push(id);
                  return [
                    {
                      instanceId: ProviderInstanceId.make("fixture"),
                      model: "fixture",
                      revision: "one",
                    },
                  ];
                }),
            },
          },
        ).pipe(Effect.provide(context));
        yield* invoke(request(), principal);
        yield* invoke(
          request({
            operationId: threadDefinition.localId,
            scope: { environmentId, projectId, threadId },
          }),
          principal,
        );
        expect(calls).toEqual(
          allowed
            ? [
                `pull requests of ${zeroThreadProjectId}`,
                zeroThreadProjectId,
                zeroThreadProjectId,
                projectId,
              ]
            : [],
        );
      }
      if (!retainedIssues || !retainedPullRequests || !retainedProjectModels || !retainedModels)
        return yield* Effect.die("missing read ports");
      expect(yield* retainedPullRequests.pipe(Effect.flip)).toMatchObject({
        reason: "unavailable",
      });
      expect(yield* retainedIssues.pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      expect(yield* retainedProjectModels.pipe(Effect.flip)).toMatchObject({
        reason: "unavailable",
      });
      expect(yield* retainedModels.pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      expect(calls).toEqual([
        `pull requests of ${zeroThreadProjectId}`,
        zeroThreadProjectId,
        zeroThreadProjectId,
        projectId,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("runs in a registered project with no threads and exposes no thread context", () =>
    Effect.gen(function* () {
      const runtime = yield* build();
      // An ambient FeatureInvocation from the caller must not leak into the project handler.
      const result = yield* runtime.invoke(request(), principal).pipe(
        Effect.provideService(FeatureInvocation, {
          scope: { environmentId, projectId, threadId },
          principal: { sessionId: "ambient" },
          readThreadContext: Effect.succeed({
            environmentId,
            projectId,
            threadId,
            projectTitle: "Ambient project",
            threadTitle: "Ambient thread",
          }),
          readDomainSnapshot: (domainId) =>
            Effect.succeed({
              pluginId: release.pluginId,
              domainId,
              scope: { environmentId, projectId, threadId },
              stateVersion: 1,
              revision: 0,
              state: null,
              relations: [],
            }),
        }),
      );
      expect(result).toEqual({
        requestId: "request:project",
        value: {
          scope: projectScope,
          echo: "hello",
          sessionId: "session:reader",
          threadVisible: false,
          // No project worker is registered and the caller lacks file read access.
          canQueryWorker: false,
        },
      });
      // A project that also has threads is admitted the same way, without naming one.
      expect(
        yield* runtime.invoke(request({ scope: { ...projectScope, projectId } }), principal),
      ).toMatchObject({ value: { scope: { projectId } } });
    }).pipe(Effect.scoped),
  );

  it.effect("fails closed when the scope kind does not match the declared operation", () =>
    Effect.gen(function* () {
      const runtime = yield* build();
      const threadScope = { environmentId, projectId, threadId };
      expect(yield* failureCode(runtime.invoke(request({ scope: threadScope }), principal))).toBe(
        "invalid-scope",
      );
      expect(
        yield* failureCode(
          runtime.invoke(
            request({ operationId: threadDefinition.localId, scope: projectScope }),
            principal,
          ),
        ),
      ).toBe("invalid-scope");
      // The thread path is unchanged for a thread operation.
      expect(
        yield* runtime.invoke(
          request({ operationId: threadDefinition.localId, scope: threadScope }),
          principal,
        ),
      ).toMatchObject({ value: { threadId } });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a project scope that names a thread or omits its kind", () =>
    Effect.gen(function* () {
      const runtime = yield* build();
      for (const scope of [
        { ...projectScope, threadId },
        { environmentId, projectId: zeroThreadProjectId },
        { environmentId, projectId, threadId, type: "project" },
      ]) {
        expect(
          yield* failureCode(
            runtime.invoke(request({ scope: scope as PluginOperationInput["scope"] }), principal),
          ),
        ).toBe("invalid-input");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("rejects unknown projects, foreign environments and missing read access", () =>
    Effect.gen(function* () {
      const runtime = yield* build();
      for (const scope of [
        { ...projectScope, projectId: ProjectId.make("project:unknown") },
        { ...projectScope, environmentId: EnvironmentId.make("environment:other") },
      ]) {
        expect(yield* failureCode(runtime.invoke(request({ scope }), principal))).toBe(
          "invalid-scope",
        );
      }
      expect(yield* failureCode(runtime.invoke(request(), { ...principal, scopes: [] }))).toBe(
        "forbidden",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("withholds a successful result when the workspace moved during the read", () =>
    Effect.gen(function* () {
      const runtime = yield* build((projects) =>
        updateProject(projects, { workspaceRoot: "/moved" }),
      );
      expect(yield* failureCode(runtime.invoke(request(), principal))).toBe("unavailable");
    }).pipe(Effect.scoped),
  );

  it.effect("withholds a plugin error when the project was archived during the read", () =>
    Effect.gen(function* () {
      const runtime = yield* build((projects) =>
        updateProject(projects, { archivedAt: DateTime.formatIso(now) }).pipe(
          Effect.andThen(Effect.fail("private details")),
        ),
      );
      const error = yield* Effect.flip(runtime.invoke(request(), principal));
      expect(error.code).toBe("unavailable");
      expect(error.pluginError).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("rechecks the project after the handler's finalizers run", () =>
    Effect.gen(function* () {
      const runtime = yield* build((projects) =>
        Effect.addFinalizer(() => updateProject(projects, { workspaceRoot: "/moved" })),
      );
      expect(yield* failureCode(runtime.invoke(request(), principal))).toBe("unavailable");
    }).pipe(Effect.scoped),
  );

  it.effect("returns the declared error while the project is current", () =>
    Effect.gen(function* () {
      const runtime = yield* build(() => Effect.fail("read failed"));
      const error = yield* Effect.flip(runtime.invoke(request(), principal));
      expect(error).toMatchObject({ code: "plugin-error", pluginError: "read failed" });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects an already archived project before running the handler", () =>
    Effect.gen(function* () {
      const runtime = yield* build(() => Effect.die("unexpected handler call"));
      yield* updateProject(runtime.projects, { archivedAt: DateTime.formatIso(now) });
      expect(yield* failureCode(runtime.invoke(request(), principal))).toBe("invalid-scope");
    }).pipe(Effect.scoped),
  );

  it("refuses activation when a project operation requires a thread checkout", () => {
    const readProject = projectReader(Effect.void);
    const checkoutProject = {
      ...readProject,
      definition: { ...readProject.definition, requiresCheckout: true },
    };
    expect(() => compileFeatureOperations([checkoutProject, readThread], release)).toThrow();
  });
});
