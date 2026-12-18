// oxlint-disable effecttsgo/node-builtin-import -- Real git worktree fixtures drive git through child_process.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveOwnedSource } from "./featureSourceOwnership.ts";

// The audit harness points TMPDIR at a dedicated volume; fall back to the OS temp dir elsewhere.
const tempRoot = process.env.TMPDIR?.trim() || NodeOS.tmpdir();

const git = (cwd: string, args: ReadonlyArray<string>): void => {
  try {
    NodeChildProcess.execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    });
  } catch (cause) {
    const stderr =
      cause !== null && typeof cause === "object" && "stderr" in cause
        ? String((cause as { stderr: unknown }).stderr)
        : "";
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr.trim() || String(cause)}`, {
      cause,
    });
  }
};

interface WorktreeFixture {
  readonly fs: FileSystem.FileSystem;
  readonly paths: Path.Path;
  readonly root: string;
  readonly main: string;
  readonly worktree: string;
}

/** A real repository with src/shared.ts and src/main-only.ts plus a linked worktree. */
const setupFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({
    directory: tempRoot,
    prefix: "feature-source-ownership-wt-",
  });
  const main = paths.join(root, "main");
  const worktree = paths.join(root, "wt");

  yield* fs.makeDirectory(paths.join(main, "src"), { recursive: true });
  git(root, ["init", "-q", "-b", "main", main]);
  yield* fs.writeFileString(paths.join(main, "src", "shared.ts"), "main");
  yield* fs.writeFileString(paths.join(main, "src", "main-only.ts"), "main-only");
  git(main, ["add", "."]);
  git(main, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    "initial",
  ]);

  // The random suffix of the scoped temp directory makes the branch unique per fixture run.
  const branch = `wt-${paths.basename(root)}`;
  git(main, ["worktree", "add", "-q", "-b", branch, worktree]);

  return { fs, paths, root, main, worktree } satisfies WorktreeFixture;
});

const provideNode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(NodeServices.layer));

const reasonOf = (checkoutRoot: string, relativePath: string) =>
  resolveOwnedSource(checkoutRoot, relativePath).pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("resolveOwnedSource in real git worktrees", () => {
  it.effect(
    "resolves a file that exists only in the worktree inside the canonical worktree root",
    () =>
      provideNode(
        Effect.gen(function* () {
          const { fs, paths, worktree } = yield* setupFixture;
          yield* fs.writeFileString(paths.join(worktree, "src", "shared.ts"), "worktree");
          yield* fs.writeFileString(paths.join(worktree, "src", "wt-only.ts"), "wt-only");

          const source = yield* resolveOwnedSource(worktree, "src/wt-only.ts");
          const realWorktree = yield* fs.realPath(worktree);
          assert.strictEqual(
            source.absolutePath,
            yield* fs.realPath(paths.join(worktree, "src", "wt-only.ts")),
          );
          assert.ok(source.absolutePath.startsWith(realWorktree + paths.sep));
          assert.strictEqual(source.relativePath, "src/wt-only.ts");
          assert.strictEqual(yield* fs.readFileString(source.absolutePath), "wt-only");
        }),
      ),
  );

  it.effect(
    "resolves the same relative path to the main or worktree copy with distinct real paths",
    () =>
      provideNode(
        Effect.gen(function* () {
          const { fs, paths, main, worktree } = yield* setupFixture;
          yield* fs.writeFileString(paths.join(worktree, "src", "shared.ts"), "worktree");

          const mainSource = yield* resolveOwnedSource(main, "src/shared.ts");
          const worktreeSource = yield* resolveOwnedSource(worktree, "src/shared.ts");

          assert.notStrictEqual(mainSource.absolutePath, worktreeSource.absolutePath);
          assert.strictEqual(yield* fs.readFileString(mainSource.absolutePath), "main");
          assert.strictEqual(yield* fs.readFileString(worktreeSource.absolutePath), "worktree");
          assert.strictEqual(mainSource.relativePath, "src/shared.ts");
          assert.strictEqual(worktreeSource.relativePath, "src/shared.ts");
          assert.strictEqual(
            mainSource.absolutePath,
            yield* fs.realPath(paths.join(main, "src", "shared.ts")),
          );
          assert.strictEqual(
            worktreeSource.absolutePath,
            yield* fs.realPath(paths.join(worktree, "src", "shared.ts")),
          );
        }),
      ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "refuses file and directory symlinks that lead out of the worktree",
    () =>
      provideNode(
        Effect.gen(function* () {
          const { fs, paths, main, worktree } = yield* setupFixture;
          yield* fs.symlink(
            paths.join(main, "src", "shared.ts"),
            paths.join(worktree, "linked.ts"),
          );
          yield* fs.symlink(paths.join(main, "src"), paths.join(worktree, "linked-dir"));

          assert.strictEqual(yield* reasonOf(worktree, "linked.ts"), "outside-checkout");
          assert.strictEqual(yield* reasonOf(worktree, "linked-dir"), "outside-checkout");
          assert.strictEqual(yield* reasonOf(worktree, "linked-dir/shared.ts"), "outside-checkout");
        }),
      ),
  );

  it.effect("reports a file deleted from the worktree as missing while main still serves it", () =>
    provideNode(
      Effect.gen(function* () {
        const { fs, paths, main, worktree } = yield* setupFixture;
        yield* fs.remove(paths.join(worktree, "src", "main-only.ts"));

        assert.strictEqual(yield* reasonOf(worktree, "src/main-only.ts"), "missing");

        const mainSource = yield* resolveOwnedSource(main, "src/main-only.ts");
        assert.strictEqual(yield* fs.readFileString(mainSource.absolutePath), "main-only");
      }),
    ),
  );

  it.effect("refuses the worktree .git pointer file that points at the main repository", () =>
    provideNode(
      Effect.gen(function* () {
        const { fs, paths, worktree } = yield* setupFixture;
        const gitPointer = paths.join(worktree, ".git");
        const stat = yield* fs.stat(gitPointer);
        assert.strictEqual(stat.type, "File");
        assert.ok((yield* fs.readFileString(gitPointer)).startsWith("gitdir:"));

        assert.strictEqual(yield* reasonOf(worktree, ".git"), "outside-checkout");
      }),
    ),
  );
});
