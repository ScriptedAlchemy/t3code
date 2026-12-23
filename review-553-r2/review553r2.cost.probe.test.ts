// Review probe (553 round 2): cost with 126 repositories and 512 worktrees, main vs branch.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- probe
import { execFileSync } from "node:child_process";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";

const environmentId = EnvironmentId.make("environment:cost");
const at = "2026-11-01T00:00:00.000Z";
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e", ...args], { cwd, env });
const REPOS = Number(process.env.R553_REPOS ?? 126);
const WORKTREES = Number(process.env.R553_WORKTREES ?? 512);

let seq = 0;
const makeProject = Effect.fn("probe.makeProject")(function* (
  workspaceRoot: string,
  found: ReadonlyArray<string>,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectId = ProjectId.make(`project:cost-${++seq}`);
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
      trackedFolders: found.map((p) => ({ path: p, name: p.split("/").at(-1)!, discovered: true })),
      createdAt: at,
      updatedAt: at,
    },
  });
  return Option.getOrThrow(yield* projects.get(projectId));
});

it.live(
  `cost: ${REPOS} repositories and ${WORKTREES} worktrees`,
  () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(NodeServices.layer);
      const fs = Context.get(services, FileSystem.FileSystem);
      const p = Context.get(services, Path.Path);
      const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-r553c-" }));
      const build = (name: string) => {
        const root = p.join(tmp, name);
        execFileSync("mkdir", ["-p", root]);
        sh(root, "init", "-q", "-b", "main");
        sh(root, "commit", "-q", "--allow-empty", "-m", "i");
        const nested = Array.from({ length: REPOS }, (_, i) => p.join(root, `r${i}`));
        for (const r of nested) {
          execFileSync("mkdir", ["-p", r]);
          sh(r, "init", "-q", "-b", "main");
          sh(r, "commit", "-q", "--allow-empty", "-m", "i");
        }
        execFileSync("sh", ["-c", `printf 'r*/\\n' > .git/info/exclude`], { cwd: root });
        const trees = Array.from({ length: WORKTREES }, (_, i) => p.join(tmp, `${name}-wt`, `w${i}`));
        for (const w of trees) sh(root, "worktree", "add", "-q", "--detach", w);
        return { root, nested, trees };
      };
      const t0 = Date.now();
      const a = build("a");
      const b = build("b");
      console.log(`COST setup ${Date.now() - t0}ms`);

      let runs = 0;
      const counting = Layer.effect(
        VcsProcess.VcsProcess,
        Effect.gen(function* () {
          const real = yield* VcsProcess.VcsProcess;
          return VcsProcess.VcsProcess.of({
            ...real,
            run: (input) => Effect.suspend(() => ((runs += 1), real.run(input))),
          });
        }),
      ).pipe(Layer.provide(VcsProcess.layer));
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
              counting,
            ),
          ),
          Layer.provide(Layer.succeedContext(services)),
        ),
      );
      yield* Effect.gen(function* () {
        const repositories = yield* FeatureProjectRepositories.FeatureProjectRepositories;
        const projectA = yield* makeProject(a.root, a.nested);
        const projectB = yield* makeProject(b.root, b.nested);
        const threads = yield* ProjectionStore.ProjectionStoreV2;
        for (const [project, trees] of [
          [projectA, a.trees],
          [projectB, b.trees],
        ] as const) {
          let i = 0;
          for (const w of trees) {
            const id = ThreadId.make(`thread:${project.projectId}:${i++}`);
            const thread = makeThread(id, DateTime.makeUnsafe(at), {
              projectId: project.projectId,
              worktreePath: w,
            });
            yield* threads.apply(threadCreatedEvent(`event:${id}`, thread));
          }
        }
        const any = repositories as unknown as Record<string, (...args: unknown[]) => Effect.Effect<unknown, unknown>>;
        const measure = Effect.fnUntraced(function* (
          label: string,
          run: () => Effect.Effect<unknown, unknown>,
        ) {
          const samples: number[] = [];
          let spawned = 0;
          let shape = "";
          for (let k = 0; k < 3; k++) {
            const before = runs;
            const start = Date.now();
            const exit = yield* Effect.exit(run());
            samples.push(Date.now() - start);
            spawned = runs - before;
            shape = exit._tag === "Success" ? summarize(exit.value) : `FAILED ${String(exit.cause).slice(0, 120)}`;
          }
          samples.sort((x, y) => x - y);
          console.log(`COST ${label}: median ${samples[1]}ms (min ${samples[0]}, max ${samples[2]}), git runs ${spawned} :: ${shape}`);
        });
        const summarize = (value: unknown): string => {
          if (Array.isArray(value)) return `array(${value.length})`;
          if (value && typeof value === "object") {
            const v = value as Record<string, unknown>;
            if (Array.isArray(v.repositories)) return `repositories(${v.repositories.length})`;
            if (Array.isArray(v.worktrees))
              return `worktrees(${v.worktrees.length}) truncated=${v.truncated} partial=${v.partial}`;
            if (v.folders instanceof Map) return `folders(${v.folders.size}) complete=${v.complete}`;
          }
          return typeof value;
        };
        yield* measure("inventory (no projectFolder)", () => any.projectInventory!(projectA));
        yield* measure("projectRepositories (no projectFolder)", () => any.projectRepositories!(projectA));
        yield* measure("inventory checkouts for 512 threads (no projectFolder)", () =>
          (any.projectInventory!(projectA) as Effect.Effect<{ checkouts: (p: unknown) => Effect.Effect<unknown> }>).pipe(
            Effect.flatMap((inv) => inv.checkouts(a.trees)),
            Effect.map((m) => [...(m as Map<unknown, unknown>).keys()]),
          ),
        );
        if ("projectWorktrees" in repositories) {
          yield* measure("inventory (projectFolder)", () => any.projectInventory!(projectA, true));
          yield* measure("projectRepositories (projectFolder)", () =>
            any.projectRepositories!(projectA, undefined, true),
          );
          yield* measure("readableFolders (pull requests)", () => any.readableFolders!(projectA));
          yield* measure("projectWorktrees", () => any.projectWorktrees!(projectA));
          yield* measure("workspaceAccess x 64 threads", () =>
            Effect.forEach(a.trees.slice(0, 64), (w) => any.workspaceAccess!(projectA.projectId, w), {
              concurrency: 4,
            }),
          );
          yield* measure("two projects at once: projectWorktrees", () =>
            Effect.all([any.projectWorktrees!(projectA), any.projectWorktrees!(projectB)], {
              concurrency: 2,
            }),
          );
          yield* measure("two projects at once: inventory (projectFolder)", () =>
            Effect.all([any.projectInventory!(projectA, true), any.projectInventory!(projectB, true)], {
              concurrency: 2,
            }),
          );
        }
        yield* measure("two projects at once: inventory (no projectFolder)", () =>
          Effect.all([any.projectInventory!(projectA), any.projectInventory!(projectB)], {
            concurrency: 2,
          }),
        );
      }).pipe(Effect.provide(context));
    }).pipe(Effect.scoped),
  { timeout: 900_000 },
);
