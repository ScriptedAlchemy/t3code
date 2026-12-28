#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { convertUpstreamTest, isTestPath } from "./convert-upstream-test.ts";

interface Entry {
  readonly mode: string;
  readonly oid: string;
}

type Stages = Partial<Record<"0" | "1" | "2" | "3", Entry>>;
type Outcome =
  | { readonly status: "unchanged" }
  | { readonly status: "ready"; readonly code: string }
  | {
      readonly status: "review";
      readonly reasons: readonly string[];
      readonly hunks?: number;
      readonly code?: string;
    };

const quoteFile = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const isRegular = (entry: Entry | undefined): entry is Entry =>
  entry?.mode === "100644" || entry?.mode === "100755";

const isRunnerConfig = (file: string) =>
  /(?:^|\/)(?:package\.json|pnpm-(?:lock|workspace)\.yaml|(?:package-lock|npm-shrinkwrap)\.json|(?:yarn|bun|deno|Cargo|flake|uv)\.lockb?|(?:vitest|vite|rstack|rstest)(?:\.[^/]+)*\.(?:config|shared|workspace|browser|projects)\.[cm]?[jt]s)$/.test(
    file,
  );

const collect = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

const git = Effect.fn("mergeUpstreamTests.git")(function* (cwd: string, args: readonly string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["--literal-pathspecs", ...args], { cwd }),
      );
      const [stdout, stderr, exit] = yield* Effect.all(
        [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exit: Number(exit) };
    }),
  );
});

const gitOutput = Effect.fn("mergeUpstreamTests.gitOutput")(function* (
  cwd: string,
  args: readonly string[],
) {
  const result = yield* git(cwd, args);
  if (result.exit !== 0) {
    return yield* Effect.fail(
      `git ${args.join(" ")} exited with ${result.exit}: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout;
});

function readIndex(raw: string) {
  const files = new Map<string, Stages>();
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const match = /^(\d+) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error("Unexpected git ls-files --stage record");
    const [, mode, oid, stage, file] = match;
    if (
      !mode ||
      !oid ||
      !file ||
      (stage !== "0" && stage !== "1" && stage !== "2" && stage !== "3")
    ) {
      throw new Error("Incomplete git ls-files --stage record");
    }
    const stages = files.get(file) ?? {};
    stages[stage] = { mode, oid };
    files.set(file, stages);
  }
  return files;
}

function readTree(raw: string) {
  const files = new Map<string, Entry>();
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const match = /^(\d+) [a-z]+ ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error("Unexpected git ls-tree record");
    const [, mode, oid, file] = match;
    if (!mode || !oid || !file) throw new Error("Incomplete git ls-tree record");
    files.set(file, { mode, oid });
  }
  return files;
}

const readBlob = Effect.fn("mergeUpstreamTests.readBlob")(function* (root: string, entry: Entry) {
  const bytes = yield* gitOutput(root, ["cat-file", "blob", entry.oid]);
  const code = bytes.toString();
  return code.includes("\0") || !Buffer.from(code).equals(bytes) ? undefined : code;
});

function review(...reasons: string[]): Outcome {
  return { status: "review", reasons };
}

const resolveTest = Effect.fn("mergeUpstreamTests.resolveTest")(function* (
  root: string,
  scratch: string,
  file: string,
  stages: Stages,
): Effect.fn.Return<
  Outcome,
  string | PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const clean = stages[0];
  if (clean) {
    if (!isRegular(clean)) return review("check the non-regular test file");
    const code = yield* readBlob(root, clean);
    if (code === undefined) return review("test is not UTF-8 text");
    const checked = convertUpstreamTest(file, code);
    if (checked.diagnostics.length) {
      return review(
        ...checked.diagnostics.map(({ line, message }) => `merged:${line}: ${message}`),
      );
    }
    if (checked.code.includes(".toHaveClass(")) {
      // Vitest matches one class and Rstest the whole attribute, so a merged line can change meaning.
      const ours = yield* git(root, ["show", `HEAD:${file}`]);
      const known = new Set(ours.stdout.toString().split("\n"));
      const added = checked.code
        .split("\n")
        .flatMap((line, i) => (line.includes(".toHaveClass(") && !known.has(line) ? [i + 1] : []));
      if (added.length) {
        return review(...added.map((line) => `merged:${line}: review browser matcher toHaveClass`));
      }
    }
    return checked.code === code
      ? { status: "unchanged" }
      : { status: "ready", code: checked.code };
  }

  const base = stages[1];
  const ours = stages[2];
  const upstream = stages[3];
  if (
    !isRegular(ours) ||
    !isRegular(upstream) ||
    ours.mode !== upstream.mode ||
    (base && (!isRegular(base) || base.mode !== ours.mode))
  ) {
    return review("resolve the deletion, rename, or file mode conflict");
  }
  const ourText = yield* readBlob(root, ours);
  const upstreamText = yield* readBlob(root, upstream);
  const baseText = base ? yield* readBlob(root, base) : undefined;
  if (ourText === undefined || upstreamText === undefined || (base && baseText === undefined)) {
    return review("test is not UTF-8 text");
  }
  const theirs = convertUpstreamTest(file, upstreamText);
  const ancestor = baseText === undefined ? undefined : convertUpstreamTest(file, baseText);
  const unsupported = [
    ...(ancestor?.diagnostics.map(({ line, message }) => `base:${line}: ${message}`) ?? []),
    ...theirs.diagnostics.map(({ line, message }) => `upstream:${line}: ${message}`),
  ];
  if (unsupported.length) return review(...unsupported);
  if (ourText === theirs.code) return { status: "ready", code: ourText };
  if (!ancestor) return review("both sides added different test code");
  if (ourText === ancestor.code) return { status: "ready", code: theirs.code };
  if (theirs.code === ancestor.code) return { status: "ready", code: ourText };

  const inputs = [
    path.join(scratch, "ours"),
    path.join(scratch, "base"),
    path.join(scratch, "upstream"),
  ];
  const texts = [ourText, ancestor.code, theirs.code];
  yield* Effect.forEach(inputs, (input, i) => fs.writeFileString(input, texts[i]!), {
    concurrency: "unbounded",
  });
  const merged = yield* git(root, [
    "merge-file",
    "--stdout",
    "--diff3",
    "-L",
    "fork",
    "-L",
    "converted base",
    "-L",
    "converted upstream",
    ...inputs,
  ]);
  if (merged.exit !== 0) {
    if (merged.exit < 1 || merged.exit > 127 || merged.stderr.length > 0) {
      return review(`git merge-file failed: ${merged.stderr.toString().trim() || merged.exit}`);
    }
    return {
      status: "review",
      reasons: ["overlapping changes after conversion"],
      hunks: merged.exit,
      code: merged.stdout.toString(),
    };
  }
  const checked = convertUpstreamTest(file, merged.stdout.toString());
  if (checked.diagnostics.length) {
    return review(...checked.diagnostics.map(({ line, message }) => `merged:${line}: ${message}`));
  }
  return { status: "ready", code: checked.code };
});

export const mergeUpstreamTests = Effect.fn("mergeUpstreamTests.run")(function* (
  cwd: string,
  apply: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    (yield* gitOutput(cwd, ["rev-parse", "--show-toplevel"])).toString().trimEnd(),
  );
  const mergeHead = (yield* gitOutput(root, ["rev-parse", "--git-path", "MERGE_HEAD"]))
    .toString()
    .trimEnd();
  const mergeHeadPath = path.resolve(root, mergeHead);
  if (!(yield* fs.exists(mergeHeadPath))) {
    return yield* Effect.fail(
      "Start a normal two-head merge with git merge --no-commit --no-ff <upstream> first",
    );
  }
  const heads = (yield* fs.readFileString(mergeHeadPath)).trim().split("\n");
  if (heads.length !== 1 || !/^[0-9a-f]+$/.test(heads[0]!)) {
    return yield* Effect.fail("Expected exactly one upstream merge head");
  }
  const upstream = heads[0]!;
  const bases = (yield* gitOutput(root, ["merge-base", "--all", "HEAD", upstream]))
    .toString()
    .trim()
    .split("\n");
  if (bases.length !== 1)
    return yield* Effect.fail("Review the multiple merge bases before converting tests");
  const autoMerge = yield* git(root, ["rev-parse", "--verify", "AUTO_MERGE"]);
  let tree = autoMerge.stdout.toString().trim();
  if (autoMerge.exit !== 0) {
    const cleanMerge = yield* git(root, ["merge-tree", "--write-tree", "HEAD", upstream]);
    if (cleanMerge.exit !== 0) {
      return yield* Effect.fail(
        "Expected the ort merge's AUTO_MERGE tree to check for local edits",
      );
    }
    tree = cleanMerge.stdout.toString().trim();
  }
  const originalFiles = readTree(
    (yield* gitOutput(root, ["ls-tree", "-r", "-z", tree])).toString(),
  );
  const index = readIndex((yield* gitOutput(root, ["ls-files", "--stage", "-z"])).toString());
  const changed = (yield* gitOutput(root, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    bases[0]!,
    upstream,
    "--",
  ]))
    .toString()
    .split("\0")
    .filter(Boolean);

  const conflicts = [...index].filter(([, stages]) => !stages[0]);
  const testConflicts = conflicts.filter(([file]) => isTestPath(file));
  const otherConflicts = conflicts.filter(([file]) => !isTestPath(file));
  const configs = [
    ...new Set([...changed, ...otherConflicts.map(([file]) => file)].filter(isRunnerConfig)),
  ].sort();
  const candidates = new Set([
    ...changed.filter(isTestPath),
    ...testConflicts.map(([file]) => file),
  ]);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-upstream-tests-" });
      let resolved = 0;
      let converted = 0;
      let cleanReview = 0;
      for (const file of [...candidates].sort()) {
        const stages = index.get(file);
        if (!stages) continue;
        const outcome = yield* resolveTest(root, scratch, file, stages);
        if (outcome.status === "unchanged") continue;
        const display = yield* quoteFile(file);
        if (outcome.status === "review") {
          if (stages[0]) cleanReview++;
          for (const reason of outcome.reasons) {
            yield* Console.log(
              `REVIEW ${display} ${reason}${outcome.hunks === undefined ? "" : ` (${outcome.hunks} hunks)`}`,
            );
          }
        }
        const output = outcome.code;
        if (output === undefined) continue;
        const original = originalFiles.get(file);
        const destination = path.join(root, file);
        // AUTO_MERGE records the exact ort result before any conflict resolution or local edits.
        const real = yield* fs.realPath(destination).pipe(Effect.orElseSucceed(() => undefined));
        const info = yield* fs.stat(destination).pipe(Effect.orElseSucceed(() => undefined));
        if (
          !isRegular(original) ||
          (stages[0] && (stages[0].oid !== original.oid || stages[0].mode !== original.mode)) ||
          real !== destination ||
          info?.type !== "File" ||
          Option.getOrElse(info.nlink, () => 1n) > 1n
        ) {
          if (stages[0]) cleanReview++;
          yield* Console.log(`REVIEW ${display} the index or worktree differs from AUTO_MERGE`);
          continue;
        }
        const hash = (yield* gitOutput(root, ["hash-object", "--no-filters", "--", file]))
          .toString()
          .trim();
        const alreadyWritten =
          hash !== original.oid && (yield* fs.readFileString(destination)) === output;
        if (hash !== original.oid && !alreadyWritten) {
          if (stages[0]) cleanReview++;
          yield* Console.log(`REVIEW ${display} the worktree differs from AUTO_MERGE`);
          continue;
        }
        if (apply && !alreadyWritten) yield* fs.writeFileString(destination, output);
        if (outcome.status === "review") continue;
        if (apply) yield* gitOutput(root, ["add", "--", file]);
        if (stages[0]) converted++;
        else resolved++;
        const action = stages[0] ? "CONVERT" : "RESOLVE";
        yield* Console.log(`${action} ${display}`);
      }
      for (const file of configs) {
        const display = yield* quoteFile(file);
        yield* Console.log(
          `CONFIG ${display} review runner settings, dependencies, or lockfile changes`,
        );
      }
      for (const [file] of otherConflicts) {
        yield* Console.log(`OTHER ${yield* quoteFile(file)}`);
      }
      const remaining = testConflicts.length - resolved;
      yield* Console.log(
        `Test conflicts ${testConflicts.length} -> ${remaining}; other conflicts ${otherConflicts.length} -> ${otherConflicts.length}`,
      );
      yield* Console.log(
        `Clean test conversions: ${converted}; clean tests needing review: ${cleanReview}; runner configuration paths: ${configs.length}`,
      );
      return { remaining, cleanReview, otherConflicts: otherConflicts.length };
    }),
  );
});

const command = Command.make(
  "merge-upstream-tests",
  {
    cwd: Flag.Directory("cwd").pipe(Flag.withDefault(".")),
    apply: Flag.Boolean("apply").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Write and stage supported test changes"),
    ),
  },
  ({ cwd, apply }) =>
    Effect.gen(function* () {
      const report = yield* mergeUpstreamTests(cwd, apply);
      if (report.remaining || report.cleanReview)
        return yield* Effect.fail("Some tests still need review");
    }),
).pipe(
  Command.withDescription(
    "Review or stage Rstest conversions for an in-progress upstream merge. Defaults to a dry run.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
