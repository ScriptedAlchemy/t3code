// Review probe (553 round 2): compare main and branch on real Git layouts, without projectFolder.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- probe
import { execFileSync } from "node:child_process";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";

const environmentId = EnvironmentId.make("environment:probe");
const at = "2026-11-01T00:00:00.000Z";
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const sh = (cwd: string, ...args: string[]) => {
  execFileSync("mkdir", ["-p", `${cwd}`]);
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e", ...args], { cwd, env });
};

let seq = 0;
const makeProject = Effect.fn("probe.makeProject")(function* (workspaceRoot: string) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectId = ProjectId.make(`project:probe-${++seq}`);
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    sequence: seq,
    eventId: EventId.make(`event:${projectId}:created`),
    type: "project.created",
    payload: {
      projectId,
      title: "Workspace",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  return Option.getOrThrow(yield* projects.get(projectId));
});

const layouts = {
  ordinary: (tmp: string, p: Path.Path) => {
    const w = p.join(tmp, "ordinary");
    execFileSync("mkdir", ["-p", w]);
    sh(w, "init", "-q", "-b", "main");
    execFileSync("sh", ["-c", "echo a > a.txt"], { cwd: w });
    sh(w, "add", ".");
    sh(w, "commit", "-qm", "i");
    return w;
  },
  "separate git dir, committed": (tmp: string, p: Path.Path) => {
    const w = p.join(tmp, "sep");
    execFileSync("mkdir", ["-p", p.join(tmp, "store")]);
    sh(tmp, "init", "-q", "-b", "main", "--separate-git-dir", p.join(tmp, "store", "sep.git"), w);
    execFileSync("sh", ["-c", "echo a > a.txt"], { cwd: w });
    sh(w, "add", ".");
    sh(w, "commit", "-qm", "i");
    return w;
  },
  "separate git dir, new with untracked files": (tmp: string, p: Path.Path) => {
    const w = p.join(tmp, "sepnew");
    execFileSync("mkdir", ["-p", p.join(tmp, "store")]);
    sh(tmp, "init", "-q", "-b", "main", "--separate-git-dir", p.join(tmp, "store", "sepnew.git"), w);
    execFileSync("sh", ["-c", "echo a > a.txt"], { cwd: w });
    return w;
  },
  "separate git dir, files rewritten by an editor": (tmp: string, p: Path.Path) => {
    const w = p.join(tmp, "sepedit");
    execFileSync("mkdir", ["-p", p.join(tmp, "store")]);
    sh(tmp, "init", "-q", "-b", "main", "--separate-git-dir", p.join(tmp, "store", "sepedit.git"), w);
    execFileSync("sh", ["-c", "for i in 1 2 3; do echo $i > f$i.txt; done"], { cwd: w });
    sh(w, "add", ".");
    sh(w, "commit", "-qm", "i");
    // Atomic save: write a new file and rename over the old one (new inode), as most editors do.
    execFileSync("sh", ["-c", "for i in 1 2 3; do echo x > .t && mv .t f$i.txt; done"], { cwd: w });
    return w;
  },
  "symlinked .git to a store": (tmp: string, p: Path.Path) => {
    const w = p.join(tmp, "symstore");
    execFileSync("mkdir", ["-p", w, p.join(tmp, "store")]);
    sh(w, "init", "-q", "-b", "main");
    execFileSync("sh", ["-c", "echo a > a.txt"], { cwd: w });
    sh(w, "add", ".");
    sh(w, "commit", "-qm", "i");
    execFileSync("mv", [p.join(w, ".git"), p.join(tmp, "store", "symstore.git")]);
    execFileSync("ln", ["-s", p.join(tmp, "store", "symstore.git"), p.join(w, ".git")]);
    return w;
  },
  "symlinked .git into a folder named .git": (tmp: string, p: Path.Path) => {
    const w = p.join(tmp, "symdot");
    const store = p.join(tmp, "dotstore", "symdot");
    execFileSync("mkdir", ["-p", w, store]);
    sh(w, "init", "-q", "-b", "main");
    execFileSync("sh", ["-c", "echo a > a.txt"], { cwd: w });
    sh(w, "add", ".");
    sh(w, "commit", "-qm", "i");
    execFileSync("mv", [p.join(w, ".git"), p.join(store, ".git")]);
    execFileSync("ln", ["-s", p.join(store, ".git"), p.join(w, ".git")]);
    return w;
  },
  "worktree moved by hand": (tmp: string, p: Path.Path) => {
    const main = p.join(tmp, "wtmain");
    execFileSync("mkdir", ["-p", main]);
    sh(main, "init", "-q", "-b", "main");
    sh(main, "commit", "-q", "--allow-empty", "-m", "i");
    sh(main, "worktree", "add", "-q", "-b", "topic", p.join(tmp, "wt-old"));
    execFileSync("mv", [p.join(tmp, "wt-old"), p.join(tmp, "wt-moved")]);
    return p.join(tmp, "wt-moved");
  },
} as const;

for (const [name, build] of Object.entries(layouts)) {
  it.live(`inventory and repositories without projectFolder: ${name}`, () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(NodeServices.layer);
      const fs = Context.get(services, FileSystem.FileSystem);
      const p = Context.get(services, Path.Path);
      const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-r553-" }));
      const root = build(tmp, p);
      const context = yield* Layer.build(
        FeatureProjectRepositories.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer, TaskFolderStore.layer).pipe(
                Layer.provide(SqlitePersistence.layerMemory),
                Layer.provide(NodeCrypto.layerDigest),
              ),
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(environmentId),
              }),
              Layer.succeed(HostProcess.HomeDirectory, p.join(tmp, "home")),
              VcsProcess.layer,
            ),
          ),
          Layer.provide(Layer.succeedContext(services)),
        ),
      );
      const result = yield* Effect.gen(function* () {
        const repositories = yield* FeatureProjectRepositories.FeatureProjectRepositories;
        const project = yield* makeProject(root);
        const inventory = yield* (
          repositories.projectInventory as (p: ProjectStore.ProjectRow) => Effect.Effect<{
            repositories: ReadonlyArray<{ root: string }>;
          }, unknown>
        )(project).pipe(Effect.option);
        const listed = yield* repositories.projectRepositories(project).pipe(Effect.option);
        return {
          inventory: Option.map(inventory, (i) => i.repositories.map((r) => p.relative(tmp, r.root))),
          listed: Option.map(listed, (l) => l.map((r) => p.relative(tmp, r.root))),
        };
      }).pipe(Effect.provide(context));
      console.log(`PROBE[${name}]`, JSON.stringify(result));
      expect(Option.getOrUndefined(result.inventory)).toEqual([p.relative(tmp, root)]);
      expect(Option.getOrUndefined(result.listed)).toEqual([p.relative(tmp, root)]);
    }).pipe(Effect.scoped),
  );
}
