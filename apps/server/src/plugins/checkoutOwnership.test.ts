import * as NodeServices from "@effect/platform-node/NodeServices";
import type { VcsError } from "@t3tools/contracts/vcs";
import { describe, expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckoutOwnership from "./checkoutOwnership.ts";
import { makeWorkerQueryChannel } from "./workerQueryChannel.ts";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const fixture = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkout-ownership-" }),
  );
  const probe: { calls: number; afterAnswer: Effect.Effect<void> } = {
    calls: 0,
    afterAnswer: Effect.void,
  };
  const counted = VcsProcess.VcsProcess.of({
    ...vcs,
    run: (input) =>
      vcs.run(input).pipe(
        Effect.tap(() => {
          if (input.operation !== "CheckoutOwnership.resolveCheckout") return Effect.void;
          probe.calls++;
          return probe.afterAnswer;
        }),
      ),
  });
  const ownership = yield* CheckoutOwnership.CheckoutOwnership.pipe(
    Effect.provide(CheckoutOwnership.layer),
    Effect.provideService(VcsProcess.VcsProcess, counted),
  );
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    vcs.run({ operation: "test.checkoutOwnership.git", command: "git", cwd, args });
  const init = Effect.fn(function* (name: string) {
    const folder = paths.join(fixture, name);
    yield* fs.makeDirectory(folder);
    yield* git(folder, "init", "--template=");
    return folder;
  });
  /** How often Git ran for this check, and whether the folder still passed it. */
  const check = Effect.fn(function* (folder: string) {
    const before = probe.calls;
    const passed = yield* ownership.resolveOwnCheckout(folder, "identity").pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    return { passed, asked: probe.calls - before };
  });
  /** Git answers twice before its answer is reused. */
  const settle = Effect.fn(function* (folder: string) {
    expect(yield* check(folder)).toEqual({ passed: true, asked: 1 });
    expect(yield* check(folder)).toEqual({ passed: true, asked: 1 });
    expect(yield* check(folder)).toEqual({ passed: true, asked: 0 });
  });
  return { fs, paths, probe, ownership, git, init, check, settle, fixture };
});

const layerTest = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

describe("checkout ownership", () => {
  it.live("asks Git twice, then reuses its answer across edits and commits", () =>
    Effect.gen(function* () {
      const { fs, paths, git, init, check, settle } = yield* setup;
      const repo = yield* init("repo");
      yield* settle(repo);
      yield* fs.writeFileString(paths.join(repo, "notes.txt"), "notes\n");
      yield* git(repo, "add", "notes.txt");
      yield* git(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "a");
      expect(yield* check(repo)).toEqual({ passed: true, asked: 0 });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("proves a checkout of thousands of files once per batch and starts Git only twice", () =>
    Effect.gen(function* () {
      const { fs, paths, probe, ownership, init } = yield* setup;
      const repo = yield* init("repo");
      const names = Array.from({ length: 4_000 }, (_, index) => `${index}.ts`);
      yield* Effect.forEach(names, (name) => fs.writeFileString(paths.join(repo, name), name), {
        concurrency: 16,
      });
      // Git adds such a section for each tracked branch.
      const branches = Array.from(
        { length: 1_500 },
        (_, index) => `[branch "topic-${index}"]\n\tremote = origin\n\tmerge = refs/heads/topic\n`,
      );
      yield* fs.writeFileString(paths.join(repo, ".git", "config"), branches.join(""), {
        flag: "a",
      });

      const counts = { proofs: 0, reads: 0 };
      const query = makeWorkerQueryChannel({
        owner: yield* Effect.scope,
        limitFor: () => 65_536,
        start: (_, lines) =>
          lines.pipe(
            Stream.map((line) => JSON.parse(line)),
            Stream.filter(({ read }) => !read || read.checkoutBytes.state === "ready"),
            Stream.map(({ id }) => {
              const files = names.splice(0, 32).map((path) => ({ path }));
              return files.length > 0
                ? { id, read: { checkoutBytes: { files, maxBytes: 1_048_576 } } }
                : { id, value: "done" };
            }),
          ),
      });
      const answer = yield* query("query", repo, null, undefined, {
        verify: Effect.suspend(() => {
          counts.proofs++;
          return ownership.resolveOwnCheckout(repo);
        }).pipe(Effect.asVoid),
        read: ({ files }) =>
          Effect.suspend(() => {
            counts.reads++;
            return Effect.forEach(files, ({ path }) =>
              fs.readFile(paths.join(repo, path)).pipe(
                Effect.map((bytes) => ({
                  state: "read" as const,
                  size: bytes.length,
                  bytes: Buffer.from(bytes),
                  version: "a".repeat(64),
                  sha256: "b".repeat(64),
                })),
                Effect.orDie,
              ),
            );
          }),
      });
      expect(answer).toBe("done");
      expect(counts).toEqual({ proofs: 126, reads: 125 });
      expect(probe.calls).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("reuses the answer for a linked worktree and asks again once it is removed", () =>
    Effect.gen(function* () {
      const { paths, git, init, check, settle, fixture } = yield* setup;
      const repo = yield* init("repo");
      const author = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
      yield* git(repo, ...author, "commit", "--allow-empty", "-m", "a");
      const linked = paths.join(fixture, "linked");
      yield* git(repo, "worktree", "add", "--detach", linked);
      yield* settle(linked);
      yield* git(repo, "worktree", "remove", linked);
      expect((yield* check(linked)).passed).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  type Setup = Effect.Success<typeof setup>;
  const changes: ReadonlyArray<
    readonly [
      name: string,
      passed: boolean,
      change: (
        test: Setup,
        repo: string,
      ) => Effect.Effect<unknown, PlatformError.PlatformError | VcsError>,
    ]
  > = [
    [
      "the repository names another folder",
      false,
      ({ git, fixture }, repo) => git(repo, "config", "core.worktree", fixture),
    ],
    [
      "a worktree config appears",
      true,
      ({ fs, paths }, repo) =>
        fs.writeFileString(paths.join(repo, ".git", "config.worktree"), "[core]\n"),
    ],
    [
      "the config keeps its size and time",
      true,
      ({ fs, paths }, repo) =>
        Effect.gen(function* () {
          const file = paths.join(repo, ".git", "config");
          const at = 1_700_000_000;
          const text = yield* fs.readFileString(file);
          yield* fs.writeFileString(file, text.replace("bare = false", "bare = FALSE"));
          yield* fs.utimes(file, at, at);
        }),
    ],
    [
      "the repository is gone",
      false,
      ({ fs, paths }, repo) => fs.remove(paths.join(repo, ".git"), { recursive: true }),
    ],
    [
      "the repository is no longer valid",
      false,
      ({ fs, paths }, repo) => fs.remove(paths.join(repo, ".git", "HEAD")),
    ],
    [
      "another repository takes its place",
      true,
      ({ fs, git }, repo) =>
        fs
          .rename(repo, `${repo}-old`)
          .pipe(
            Effect.andThen(fs.makeDirectory(repo)),
            Effect.andThen(git(repo, "init", "--template=")),
          ),
    ],
  ];
  it.live.each(changes)("asks Git again when %s", ([, passed, change]) =>
    Effect.gen(function* () {
      const test = yield* setup;
      const repo = yield* test.init("repo");
      yield* test.settle(repo);
      yield* change(test, repo);
      const result = yield* test.check(repo);
      expect(result.passed).toBe(passed);
      // Git reports a failure without an answer, so only a success is counted.
      if (passed) expect(result.asked).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("does not trust an answer when the config changed while Git ran", () =>
    Effect.gen(function* () {
      const { git, probe, init, check, fixture } = yield* setup;
      const repo = yield* init("repo");
      expect(yield* check(repo)).toEqual({ passed: true, asked: 1 });
      probe.afterAnswer = git(repo, "config", "core.worktree", fixture).pipe(
        Effect.asVoid,
        Effect.orDie,
      );
      expect(yield* check(repo)).toEqual({ passed: true, asked: 1 });
      probe.afterAnswer = Effect.void;
      expect((yield* check(repo)).passed).toBe(false);
      expect((yield* check(repo)).passed).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
