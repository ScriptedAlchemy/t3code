// Runs unchanged on main and on the branch: only main's API surface is used.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FeatureCheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";

const environmentId = EnvironmentId.make("environment:probe");
const at = "2026-11-01T00:00:00.000Z";
const testLayer = Layer.mergeAll(FeatureProjectRepositories.layer, FeatureCheckoutIdentity.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer, TaskFolderStore.layer).pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(NodeCrypto.layerDigest),
      ),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      VcsProcess.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  ),
);

const git = Effect.fn("probe.git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const vcs = yield* VcsProcess.VcsProcess;
  return yield* vcs.run({
    operation: "probe",
    command: "git",
    cwd,
    spawnCwd: yield* HostProcess.WorkingDirectory,
    args: ["-C", cwd, ...args],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
});

let sequence = 0;
const makeProject = Effect.fn("probe.makeProject")(function* (projectId: ProjectId, workspaceRoot: string) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    aggregateKind: "project", aggregateId: projectId, occurredAt: at, commandId: null,
    causationEventId: null, correlationId: null, metadata: {}, sequence: ++sequence,
    eventId: EventId.make(`event:${projectId}:created`), type: "project.created",
    payload: { projectId, title: "Probe", workspaceRoot, defaultModelSelection: null, scripts: [],
      trackedFolders: [], createdAt: at, updatedAt: at },
  });
  return Option.getOrThrow(yield* projects.get(projectId));
});

const tmpRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-probe-" }));
});

it.live("M1: --separate-git-dir checkout is listed and captured", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const tmp = yield* tmpRoot;
    const root = path.join(tmp, "separate");
    yield* git(tmp, "init", "--template=", "-b", "main", "--separate-git-dir", path.join(tmp, "repo.git"), root);
    const project = yield* makeProject(ProjectId.make("project:sep"), root);
    const repositories = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
    const listed = yield* repositories.projectRepositories(project);
    expect({
      listed: listed.map((entry) => entry.root),
      capture: yield* checkouts.capture(root).pipe(Effect.isSuccess),
    }).toEqual({ listed: [root], capture: true });
  }).pipe(Effect.provide(testLayer)),
);

const timed = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>, runs = 3) =>
  Effect.gen(function* () {
    const samples: number[] = [];
    let last: A | undefined;
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      last = yield* effect;
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    console.log(`TIMING ${label}: median ${samples[Math.floor(runs / 2)]!.toFixed(0)} ms [${samples.map((s) => s.toFixed(0)).join(", ")}]`);
    return last!;
  });

for (const others of [0, 126]) {
  it.live(`M2: 126 discovered repositories, ${others} other projects`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* tmpRoot;
      const workspace = path.join(tmp, "workspace");
      yield* Effect.forEach(
        Array.from({ length: 126 }, (_, i) => path.join(workspace, `repo-${String(i).padStart(3, "0")}`)),
        (folder) => fs.makeDirectory(folder, { recursive: true }).pipe(Effect.andThen(git(folder, "init", "--template=", "-q"))),
        { concurrency: 16, discard: true },
      );
      yield* Effect.forEach(
        Array.from({ length: others }, (_, i) => i),
        (i) =>
          Effect.gen(function* () {
            const folder = path.join(tmp, "others", `o-${i}`);
            yield* fs.makeDirectory(folder, { recursive: true });
            yield* git(folder, "init", "--template=", "-q");
            yield* makeProject(ProjectId.make(`project:other-${i}`), folder);
          }),
        { concurrency: 1, discard: true },
      );
      const project = yield* makeProject(ProjectId.make("project:big"), workspace);
      const repositories = yield* FeatureProjectRepositories.FeatureProjectRepositories;
      const listed = yield* timed(`projectRepositories others=${others}`, repositories.projectRepositories(project));
      console.log(`COUNT projectRepositories others=${others}: ${listed.length}`);
      const r = repositories as any;
      if (r.projectFolder) {
        const scoped = yield* timed(`projectRepositories(projectFolder) others=${others}`, r.projectRepositories(project, undefined, true) as Effect.Effect<ReadonlyArray<unknown>>);
        console.log(`COUNT projectRepositories(projectFolder) others=${others}: ${scoped.length}`);
        const folder = yield* timed(`projectFolder listing others=${others}`, r.projectFolder(project) as Effect.Effect<{ repositories: ReadonlyArray<unknown> }>);
        console.log(`COUNT projectFolder repositories others=${others}: ${folder.repositories.length}`);
        yield* timed(`projectWorktrees others=${others}`, r.projectWorktrees(project) as Effect.Effect<unknown>);
        yield* timed(`readableFolders others=${others}`, r.readableFolders(project) as Effect.Effect<unknown>);
      }
      yield* timed(`projectInventory others=${others}`, repositories.projectInventory(project));
    }).pipe(Effect.provide(testLayer)),
    120_000,
  );
}
