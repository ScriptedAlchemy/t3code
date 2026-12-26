#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import {
  markerResource,
  projectReadsIdentity,
  projectReadsRelease,
  readProjectWork,
} from "@t3tools/plugin-thread-context/project-reads-metadata";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { makePullRequestServiceHarness } from "../testkit/PullRequestServiceHarness.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { serveInstalledNode } from "../src/plugins/installedNodeArtifacts.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";

class ProjectReadsProofError extends Schema.TaggedError<
  ProjectReadsProofError,
  { readonly brand: unique symbol }
>()("ProjectReadsProofError", { stage: Schema.String, cause: Schema.Defect() }) {}
const assert = <A>(stage: string, check: () => A) =>
  Effect.try({ try: check, catch: (cause) => new ProjectReadsProofError({ stage, cause }) });

const environmentId = EnvironmentId.make("project-reads-environment");
const projectId = ProjectId.make("project-reads-project");
const plainProjectId = ProjectId.make("project-reads-plain");
const github = SourceControlProviderKind.make("github");
const headSha = "0123456789abcdef0123456789abcdef01234567";
const reader = {
  sessionId: "project-reads-reader",
  scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
};
const decodeOutput = Schema.decodeUnknownEffect(readProjectWork.output);

const git = Effect.fn("ProjectReadsProof.git")(function* (
  root: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  yield* vcs.run({
    operation: "ProjectReadsProof.git",
    command: "git",
    cwd: root,
    args: [
      "-C",
      root,
      ...["core.hooksPath=.", "user.name=Proof", "user.email=proof@example.test"].flatMap(
        (setting) => ["-c", setting],
      ),
      "-c",
      "commit.gpgSign=false",
      ...args,
    ],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
});

const check = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-reads-proof-" }),
  );
  const root = path.join(directory, "project");
  const linked = path.join(directory, "linked");
  const mark = (checkout: string, text: string) =>
    fs.writeFileString(path.join(checkout, "marker.txt"), text);
  yield* fs.makeDirectory(root);
  yield* mark(root, "main checkout");
  yield* git(root, "init", "--template=", "-b", "main");
  yield* git(root, "add", ".");
  yield* git(root, "commit", "-m", "initial");
  yield* git(root, "worktree", "add", "-b", "feature/linked", linked);
  yield* mark(linked, "linked checkout");
  const plain = path.join(directory, "plain");
  for (const name of ["one", "two"]) {
    yield* fs.makeDirectory(path.join(plain, name), { recursive: true });
    yield* git(path.join(plain, name), "init", "--template=", "-b", "main");
    yield* mark(path.join(plain, name), name);
  }
  yield* mark(plain, "loose");
  yield* fs.writeFileString(path.join(plain, ".env"), "TOKEN=secret");

  const example = yield* path.fromFileUrl(
    new URL("../../../examples/plugin-thread-context/", import.meta.url),
  );
  const resourceRoot = path.join(directory, "resources");
  const staged = path.join(
    resourceRoot,
    featureResourceDirectory(projectReadsIdentity.pluginId, projectReadsIdentity.releaseId),
  );
  yield* fs.makeDirectory(staged, { recursive: true });
  yield* fs.copyFile(
    path.join(example, "resources", markerResource.path),
    path.join(staged, markerResource.path),
  );

  const artifacts = path.join(example, "dist", "project-reads");
  const nodeFiles = new Map<string, Uint8Array>();
  for (const file of yield* fs.readDirectory(artifacts, { recursive: true })) {
    const entry = path.join(artifacts, file);
    if ((yield* fs.stat(entry)).type === "File")
      nodeFiles.set("/" + file.split(path.sep).join("/"), yield* fs.readFile(entry));
  }

  const at = DateTime.formatIso(yield* DateTime.now);
  let hostReads = 0;
  const { service: pullRequests } = yield* makePullRequestServiceHarness({
    projects: [
      {
        id: projectId,
        title: "Project reads",
        workspaceRoot: root,
        repositoryIdentity: {
          canonicalKey: "github.com/acme/web",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/acme/web.git",
          },
          provider: github,
          displayName: "acme/web",
        },
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    ],
    providers: [
      fakePullRequestProvider(github, {
        listChangeRequests: () =>
          Effect.sync(() => {
            hostReads += 1;
            return {
              items: [
                {
                  number: 7,
                  title: "A pull request no thread links",
                  url: "https://github.com/acme/web/pull/7",
                  author: { login: "octocat", name: null, avatarUrl: null },
                  headBranch: "feature/elsewhere",
                  headSha,
                  baseBranch: "main",
                  state: "open" as const,
                  isDraft: true,
                  mergeability: "unknown" as const,
                  additions: 0,
                  deletions: 0,
                  createdAt: at,
                  updatedAt: at,
                  reviewRequestLogins: [],
                  labels: [],
                },
              ],
              truncated: false,
              continues: false,
            };
          }),
      }),
    ],
  });

  const stores = Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer,
    FeatureStateStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  const infrastructure = yield* Layer.build(
    FeatureHostLayers.layerProjects.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          stores,
          VcsProcess.layer,
          ServerConfig.layerTest(root, path.join(directory, "home")),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
      ),
    ),
  );
  const projects = Context.get(infrastructure, ProjectStore.ProjectStoreV2);
  const event = (sequence: number, id = projectId) => ({
    aggregateKind: "project" as const,
    aggregateId: id,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    sequence,
    eventId: EventId.make(`project-reads-event-${sequence}`),
  });
  yield* projects.apply({
    ...event(1),
    type: "project.created",
    payload: {
      projectId,
      title: "Project reads",
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* projects.apply({
    ...event(2, plainProjectId),
    type: "project.created",
    payload: {
      projectId: plainProjectId,
      title: "Plain folder",
      workspaceRoot: plain,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });

  const served = yield* serveInstalledNode({
    nodeFiles,
    selection: {
      format: 1,
      plugins: [{ enabled: true, release: projectReadsRelease("/mf-manifest.json") }],
    },
  });
  const { entry } = served.plugins[0]!.release.artifacts.node;
  const open = Effect.fn("ProjectReadsProof.open")(function* (declared: boolean) {
    const selection = {
      format: 1,
      plugins: [{ enabled: true, release: projectReadsRelease(entry, declared) }],
    };
    const host = yield* Scope.fork(yield* Effect.scope, "sequential");
    const shared: Array<boolean> = [];
    const context = yield* Layer.buildWithScope(
      FeatureRuntime.layerFromSelection(selection, async (release) => {
        const remote = (await loadNodePluginArtifact(
          {
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            artifact: release.artifacts.node,
          },
          featureNodeShares,
        )) as typeof import("@t3tools/plugin-thread-context/project-reads-server");
        shared.push(
          remote.runtimeIdentity.FeatureServiceInvocation === FeatureServiceInvocation &&
            remote.runtimeIdentity.effectGen === Effect.gen,
        );
        return remote;
      }).pipe(
        Layer.provide(
          Layer.succeed(
            FeatureRuntime.FeatureResourceRoots,
            new Map([[projectReadsIdentity.pluginId, resourceRoot]]),
          ),
        ),
        Layer.provide(Layer.succeed(PullRequestService.PullRequestService, pullRequests)),
      ),
      host,
    ).pipe(Effect.provide(infrastructure));
    const runtime = Context.get(context, FeatureRuntime.FeatureRuntime);
    const generation = yield* assert("activation", () => {
      NodeAssert.deepStrictEqual(shared, [true]);
      const active = runtime.catalog[0];
      NodeAssert.ok(active?.available && active.generation);
      return active.generation;
    });
    const read = (input: typeof readProjectWork.input.Type, principal = reader, id = projectId) =>
      runtime
        .invoke(
          {
            ...projectReadsIdentity,
            generation,
            operationId: readProjectWork.localId,
            operationVersion: readProjectWork.version,
            requestId: "project-reads-request",
            scope: { type: "project", environmentId, projectId: id },
            input,
          },
          principal,
        )
        .pipe(Effect.flatMap(({ value }) => decodeOutput(value)));
    return { read, close: Scope.close(host, Exit.void) };
  });

  const undeclared = yield* open(false);
  const nothing = yield* undeclared.read({ folder: true }, reader, plainProjectId);
  yield* assert("a release without the declarations", () => {
    NodeAssert.deepStrictEqual(nothing, {
      worktrees: null,
      marker: null,
      root: null,
      folder: null,
      pullRequests: null,
    });
    NodeAssert.equal(hostReads, 0);
  });
  yield* undeclared.close;

  const { read, close } = yield* open(true);
  const [first, second] = yield* Effect.all([read({}), read({})], { concurrency: 2 });
  const id = yield* assert("federated reads", () => {
    const [worktree] = first.worktrees?.worktrees ?? [];
    NodeAssert.ok(worktree);
    NodeAssert.equal(first.worktrees?.worktrees.length, 1);
    NodeAssert.equal(worktree.branch, "feature/linked");
    NodeAssert.match(worktree.head ?? "", /^[a-f0-9]{40}$/);
    NodeAssert.equal(first.worktrees?.partial, false);
    NodeAssert.deepStrictEqual(first.pullRequests, {
      pullRequests: [
        {
          repository: "acme/web",
          number: 7,
          title: "A pull request no thread links",
          isDraft: true,
          author: "octocat",
          headBranch: "feature/elsewhere",
          headSha,
          url: "https://github.com/acme/web/pull/7",
        },
      ],
      truncated: false,
      failures: [],
      observedAt: first.pullRequests?.observedAt,
    });
    NodeAssert.ok(first.pullRequests?.observedAt);
    NodeAssert.deepStrictEqual(second.pullRequests, first.pullRequests);
    NodeAssert.equal(hostReads, 1, "concurrent plugin reads share one code host request");
    NodeAssert.ok(!JSON.stringify(first).includes(directory), "no checkout path is disclosed");
    return worktree.id;
  });
  const queried = yield* read({ worktreeId: id });
  yield* assert("the worker read the linked checkout", () =>
    NodeAssert.equal(queried.marker, "linked checkout"),
  );
  const withoutFiles = yield* read({}, { ...reader, scopes: [AuthOrchestrationReadScope] });
  yield* assert("a caller without file access", () => {
    NodeAssert.equal(withoutFiles.worktrees, null);
    NodeAssert.equal(withoutFiles.pullRequests?.pullRequests.length, 1);
  });
  const { folder } = yield* read({ folder: true }, reader, plainProjectId);
  yield* assert("a plain project folder", () => {
    NodeAssert.deepStrictEqual(folder?.files, [{ path: "marker.txt", size: 5 }]);
    NodeAssert.deepStrictEqual(
      folder.repositories.map((entry) => entry.path),
      ["one", "two"],
    );
    NodeAssert.ok(!JSON.stringify(folder).includes(directory), "no folder path is disclosed");
  });
  const withoutFolder = yield* read(
    { folder: true },
    { ...reader, scopes: [AuthOrchestrationReadScope] },
    plainProjectId,
  );
  yield* assert("a caller without file access gets no folder", () =>
    NodeAssert.equal(withoutFolder.folder, null),
  );
  const folderOfCheckout = yield* read({ folder: true }).pipe(Effect.flip);
  yield* git(plain, "init", "--template=");
  const becameCheckout = yield* read({ folder: true }, reader, plainProjectId).pipe(Effect.flip);
  const byPath = yield* read({ worktreeId: linked }).pipe(Effect.flip);
  yield* git(root, "worktree", "remove", "--force", linked);
  yield* git(root, "worktree", "add", linked, "feature/linked");
  const replaced = yield* read({ worktreeId: id }).pipe(Effect.flip);
  const config = path.join(root, ".git", "config");
  const intact = yield* fs.readFileString(config);
  yield* fs.writeFileString(config, intact + "\n[broken\n");
  const corrupt = yield* read({});
  yield* fs.writeFileString(config, intact);
  yield* assert("an unreadable repository is reported by both reads", () => {
    NodeAssert.deepStrictEqual(corrupt.worktrees, {
      worktrees: [],
      truncated: false,
      partial: true,
    });
    NodeAssert.deepStrictEqual(corrupt.pullRequests?.failures, ["failed"]);
  });
  const proven = yield* read({ root: true });
  const link = path.join(root, ".git");
  const store = path.join(directory, "store");
  yield* fs.rename(link, store);
  yield* fs.writeFileString(link, `gitdir: ${store}\n`);
  const separate = yield* read({ root: true });
  yield* git(root, "--git-dir", store, "config", "core.worktree", plain);
  const unproven = yield* read({ root: true });
  yield* git(root, "--git-dir", store, "config", "core.worktree", root);
  const repaired = yield* read({ root: true });
  yield* assert("a folder its repository does not name is called unproven until repaired", () => {
    NodeAssert.deepStrictEqual(
      [proven, separate, unproven, repaired].map((result) => result.root),
      ["read", "unproven-checkout", "unproven-checkout", "read"],
    );
    NodeAssert.deepStrictEqual(unproven.worktrees, {
      worktrees: [],
      truncated: false,
      partial: true,
    });
    const { pullRequests } = unproven;
    NodeAssert.deepStrictEqual(pullRequests?.pullRequests, []);
    NodeAssert.deepStrictEqual(pullRequests?.failures, ["failed"]);
    NodeAssert.equal(repaired.pullRequests?.pullRequests.length, 1);
    NodeAssert.deepStrictEqual(repaired.pullRequests?.failures, []);
  });
  yield* projects.apply({
    ...event(3),
    type: "project.meta-updated",
    payload: { projectId, updatedAt: at, archivedAt: at },
  });
  const archived = yield* read({}).pipe(Effect.flip);
  yield* close;
  const disabled = yield* read({}).pipe(Effect.flip);
  yield* assert("refusals", () =>
    NodeAssert.deepStrictEqual(
      [folderOfCheckout, becameCheckout, byPath, replaced, archived, disabled].map((refusal) =>
        "code" in refusal ? refusal.code : refusal._tag,
      ),
      [
        "plugin-error",
        "plugin-error",
        "plugin-error",
        "plugin-error",
        "invalid-scope",
        "unavailable",
      ],
    ),
  );
  yield* Console.log(
    "Emitted project reads passed: shared SDK identity, linked worktree listing and worker query, open pull requests with one host read, a plain project folder, undeclared release, missing file access, path and replaced ids, an unreadable repository, a separate Git directory, a wrong worktree and its repair, archived project, and disable.",
  );
});

if (import.meta.main) {
  check.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)),
        NodeCrypto.layer,
        SecureRandom.layerWebCrypto,
        NodeServices.layer,
      ),
    ),
    NodeRuntime.runMain,
  );
}
