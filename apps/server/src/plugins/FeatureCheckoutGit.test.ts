import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { FeatureCheckoutGitReply } from "@t3tools/plugin-api/feature-project-workers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckoutGit from "./FeatureCheckoutGit.ts";

const snapshot = { version: 1, kind: "snapshot" } as const;
const fixtureLayer = Layer.mergeAll(
  VcsProcess.layer,
  SecureRandom.layerWebCrypto,
  NodeCrypto.layerDigest,
).pipe(Layer.provideMerge(NodeServices.layer));

const fixture = Effect.fn("FeatureCheckoutGitTest.fixture")(function* (locale?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const vcs = yield* VcsProcess.VcsProcess;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const calls: Array<VcsProcess.VcsProcessInput> = [];
  const serverFolder = locale ? path.join(root, "server") : spawnCwd;
  if (locale) yield* fs.makeDirectory(serverFolder);
  const api = yield* Effect.service(CheckoutGit.FeatureCheckoutGit).pipe(
    Effect.provide(
      CheckoutGit.layer.pipe(
        Layer.provide(
          Layer.succeed(VcsProcess.VcsProcess, {
            run: (input) => {
              calls.push(input);
              return vcs.run({
                ...input,
                env: {
                  HOME: home,
                  XDG_CONFIG_HOME: path.join(home, ".config"),
                  GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
                  GIT_CONFIG_NOSYSTEM: "1",
                  ...input.env,
                  ...(locale && { LC_ALL: locale }),
                },
              });
            },
          }),
        ),
      ),
    ),
    Effect.provideService(HostProcess.WorkingDirectory, serverFolder),
  );
  const git = Effect.fn("FeatureCheckoutGitTest.git")(function* (...args: ReadonlyArray<string>) {
    const result = yield* vcs.run({
      operation: "test.feature-checkout-git",
      command: "git",
      cwd: root,
      spawnCwd,
      args: [
        "-C",
        root,
        "-c",
        "user.name=Git Evidence Test",
        "-c",
        "user.email=git@example.test",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=.",
        "-c",
        "core.fsync=none",
        ...args,
      ],
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
      },
    });
    return result.stdout.trim();
  });
  const write = (name: string, text: string) => fs.writeFileString(path.join(root, name), text);
  yield* git("init", "--template=", "-b", "main");
  return { api, calls, fs, git, home, path, root, write };
});

const ready = (value: FeatureCheckoutGitReply) => {
  assert(value.state === "ready" && value.kind === "snapshot");
  return value;
};

it.live(
  "reads a non-origin default and exact staged, untracked and renamed paths through VcsProcess",
  () =>
    Effect.gen(function* () {
      const { api, calls, git, fs, root, path, write } = yield* fixture();
      yield* write("the original.txt", "original\n");
      yield* write("deletion", "delete me\n");
      yield* git("add", ".");
      yield* git("commit", "-m", "initial");
      const base = yield* git("rev-parse", "HEAD");
      yield* git("remote", "add", "upstream", "https://invalid.example.test/private/repo");
      yield* git("update-ref", "refs/remotes/upstream/trunk", base);
      yield* git("symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/trunk");
      yield* git("mv", "the original.txt", "the rename.txt");
      yield* fs.remove(path.join(root, "deletion"));
      yield* write("new", "untracked\n");
      const threadId = ThreadId.make("thread:git-evidence");
      const scope = { verify: Effect.void, association: { threadId } };
      const reader = api.bind(root, scope);
      const page = ready(yield* reader.read(snapshot, 32_000));
      expect(page).toMatchObject({
        head: { ref: "refs/heads/main", oid: base },
        defaultRef: { ref: "refs/remotes/upstream/trunk", oid: base, source: "remote-head" },
        shallow: false,
        divergence: { ref: "refs/remotes/upstream/trunk", ahead: 0, behind: 0 },
        association: { threadId },
        partial: false,
        refs: [{ ref: "refs/heads/main", oid: base, at: expect.any(Number) }],
        changes: [
          { path: "deletion", previousPath: null, index: ".", working: "D" },
          { path: "the rename.txt", previousPath: "the original.txt", index: "R", working: "." },
          { path: "new", previousPath: null, index: "?", working: "?" },
        ],
      });
      const driverHead = yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const local = yield* driver.statusDetailsLocal(root, {
          includeNumstat: false,
          includeDivergence: false,
        });
        return { local, defaultBranch: yield* driver.resolveDefaultBranchName(root, "upstream") };
      }).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(root, { prefix: "checkout-git-driver-" })),
          ),
        ),
      );
      expect(page.head).toEqual({
        ref: "refs/heads/" + driverHead.local.branch,
        oid: driverHead.local.headSha,
      });
      expect(page.defaultRef?.ref).toEqual("refs/remotes/upstream/" + driverHead.defaultBranch);
      expect(JSON.stringify(page)).not.toContain(root);
      expect(JSON.stringify(page)).not.toContain("invalid.example.test");

      yield* git("commit", "-m", "rename");
      const tip = yield* git("rev-parse", "HEAD");
      expect(yield* reader.verify).toBe(false);
      yield* git("update-ref", "refs/remotes/upstream/review", base);
      yield* git("branch", "--set-upstream-to=upstream/review", "main");
      const after = api.bind(root, scope);
      const pinned = ready(yield* after.read(snapshot, 32_000));
      expect(pinned.divergence).toEqual({
        ref: "refs/remotes/upstream/review",
        ahead: 1,
        behind: 0,
      });
      yield* git("update-ref", "refs/remotes/upstream/unrelated", tip);
      expect(yield* after.verify).toBe(true);
      const query = {
        version: 1,
        kind: "compare",
        revision: pinned.revision,
        path: "the rename.txt",
        base,
        tip,
      } as const;
      expect(yield* after.read(query, 32_000)).toMatchObject({
        kind: "compare",
        mergeBase: base,
        before: { path: "the original.txt" },
        after: { path: "the rename.txt" },
        directBase: null,
        rename: { from: "the original.txt", to: "the rename.txt", similarity: 100 },
        partial: false,
      });
      expect(yield* after.read({ ...query, path: "the original.txt" }, 32_000)).toMatchObject({
        before: { path: "the original.txt" },
        after: null,
        rename: { from: "the original.txt", to: "the rename.txt" },
      });
      expect(calls.filter(({ args }) => args.includes("diff-tree"))).toHaveLength(1);
      expect(yield* after.read({ ...query, path: "../private" }, 32_000)).toEqual({
        state: "invalid-input",
      });
      expect(yield* after.read({ ...query, base: "a".repeat(base.length) }, 32_000)).toEqual({
        state: "unavailable",
      });
      expect(calls.filter(({ args }) => args.includes("status"))).toHaveLength(2);
      expect(
        calls.every(({ env, args }) => env?.GIT_NO_LAZY_FETCH === "1" && !args.includes("fetch")),
      ).toBe(true);
      yield* git("update-ref", "refs/remotes/upstream/review", tip);
      expect(yield* after.verify).toBe(false);
      const moved = api.bind(root, scope);
      expect(ready(yield* moved.read(snapshot, 32_000)).defaultRef?.oid).toBe(base);
      yield* git("update-ref", "refs/remotes/upstream/trunk", tip);
      expect(yield* moved.verify).toBe(false);
    }).pipe(Effect.provide(fixtureLayer)),
);

it.live("binds pages to their invocation and refuses changed refs, indexes and scope", () =>
  Effect.gen(function* () {
    const { api, calls, git, path, root, write } = yield* fixture();
    const scope = { verify: Effect.void, association: {} };
    const unborn = ready(yield* api.bind(root, scope).read(snapshot, 32_000));
    expect(unborn).toMatchObject({
      head: { ref: "refs/heads/main", oid: null },
      defaultRef: null,
      divergence: null,
    });
    yield* git("commit", "--allow-empty", "-m", "initial");
    const oid = yield* git("rev-parse", "HEAD");
    yield* Effect.forEach(
      Array.from({ length: 8 }, (_, i) => i),
      (i) => write(`new-${i}`, "untracked\n"),
    );
    const reader = api.bind(root, scope);
    const first = ready(yield* reader.read(snapshot, 520));
    assert.isDefined(first.cursor);
    expect(first.defaultRef).toEqual({ ref: "refs/heads/main", oid, source: "local-branch" });
    const next = ready(yield* reader.read({ ...snapshot, cursor: first.cursor }, 520));
    expect(next.revision).toBe(first.revision);
    expect(calls.filter(({ args }) => args.includes("status"))).toHaveLength(2);
    const foreign = api.bind(root, scope);
    expect(yield* foreign.read({ ...snapshot, cursor: first.cursor }, 520)).toEqual({
      state: "stale",
    });
    yield* git("branch", "new-ref");
    expect(yield* reader.read({ ...snapshot, cursor: first.cursor }, 520)).toEqual({
      state: "stale",
    });

    const afterRef = api.bind(root, scope);
    const paged = ready(yield* afterRef.read(snapshot, 520));
    assert.isDefined(paged.cursor);
    yield* git("add", "new-0");
    expect(yield* afterRef.read({ ...snapshot, cursor: paged.cursor }, 520)).toEqual({
      state: "stale",
    });
    const denied = api.bind(root, { ...scope, verify: Effect.fail({ _tag: "ScopeRevoked" }) });
    expect(yield* denied.read(snapshot, 520)).toEqual({ state: "stale" });
    const linked = path.join(root, "linked-checkout");
    yield* git("worktree", "add", "--detach", linked, oid);
    const selected = api.bind(linked, {
      ...scope,
      association: { worktreeId: "selected-worktree" },
    });
    const linkedPage = ready(yield* selected.read(snapshot, 32_000));
    expect(linkedPage.association).toEqual({ worktreeId: "selected-worktree" });
    expect(linkedPage.head).toEqual({ ref: null, oid });
    yield* git("worktree", "remove", linked);
    yield* git("worktree", "add", "--detach", linked, oid);
    expect(yield* selected.verify).toBe(false);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.live(
  "reports detached shallow divergence as unknown and returns conflict stages for exactly one path",
  () =>
    Effect.gen(function* () {
      const { api, fs, git, root, path, write } = yield* fixture();
      yield* write("conflicted", "base\n");
      yield* git("add", ".");
      yield* git("commit", "-m", "base");
      const base = yield* git("rev-parse", "HEAD");
      yield* git("checkout", "-b", "side");
      yield* write("conflicted", "side\n");
      yield* git("commit", "-am", "side");
      const side = yield* git("rev-parse", "HEAD");
      yield* git("checkout", "--detach", base);
      yield* write("conflicted", "detached\n");
      yield* git("commit", "-am", "detached");
      const tip = yield* git("rev-parse", "HEAD");
      yield* git("merge", "--no-edit", side).pipe(Effect.flip);
      const scope = { verify: Effect.void, association: {} };
      const reader = api.bind(root, scope);
      const page = ready(yield* reader.read(snapshot, 32_000));
      expect(page.head).toEqual({ ref: null, oid: tip });
      expect(page.changes).toEqual([
        { path: "conflicted", previousPath: null, index: "U", working: "U" },
      ]);
      expect(
        yield* reader.read(
          {
            version: 1,
            kind: "compare",
            revision: page.revision,
            base: side,
            tip,
            path: "conflicted",
          },
          32_000,
        ),
      ).toMatchObject({
        mergeBase: base,
        index: [{ stage: 1 }, { stage: 2 }, { stage: 3 }],
      });
      yield* fs.writeFileString(path.join(root, ".git", "shallow"), `${tip}\n`);
      const shallow = ready(yield* api.bind(root, scope).read(snapshot, 32_000));
      expect(shallow).toMatchObject({ shallow: true, divergence: null });
    }).pipe(Effect.provide(fixtureLayer)),
);

it.live("honors global excludes and flags only changed files that need a global filter", () =>
  Effect.gen(function* () {
    const { api, fs, git, home, path, root, write } = yield* fixture();
    const marker = path.join(home, "filter-ran");
    yield* fs.writeFileString(path.join(home, "ignore"), "*.log\n");
    yield* fs.writeFileString(
      path.join(home, ".gitconfig"),
      `[core]\n\texcludesFile = ~/ignore\n[filter "pointer"]\n\tclean = "touch '${marker}'; echo pointer"\n`,
    );
    yield* write(".gitattributes", "*.dat filter=pointer\n");
    yield* write("asset.dat", "pointer\n");
    yield* write("plain.txt", "before\n");
    yield* git("add", ".");
    yield* git("commit", "-m", "initial");
    yield* write("plain.txt", "after the edit\n");
    yield* write("debug.log", "globally ignored\n");
    yield* write("new", "untracked\n");
    const scope = { verify: Effect.void, association: {} };
    const plain = { path: "plain.txt", previousPath: null, index: ".", working: "M" };
    const added = { path: "new", previousPath: null, index: "?", working: "?" };
    expect(ready(yield* api.bind(root, scope).read(snapshot, 32_000))).toMatchObject({
      changes: [plain, added],
      partial: false,
    });

    yield* write("asset.dat", "content\n");
    expect(ready(yield* api.bind(root, scope).read(snapshot, 32_000)).partial).toBe(true);
    expect(yield* fs.exists(marker)).toBe(false);
  }).pipe(Effect.provide(fixtureLayer)),
);

// Git matches Unicode characters on Windows whatever the locale says, and bytes elsewhere.
it.live.each(["C", "C.UTF-8"])("selects the same search candidates in locale %s", (locale) =>
  Effect.gen(function* () {
    const { api, fs, git, home, path, root, write } = yield* fixture(locale);
    const marker = path.join(home, "filter-ran");
    yield* fs.writeFileString(
      path.join(home, ".gitconfig"),
      "[core]\n\tattributesFile = ~/attrs\n",
    );
    yield* fs.writeFileString(path.join(home, "attrs"), "*.lfs filter=missing\n");
    yield* write("touching.json", '"/plugins를"\n');
    yield* write("accent.ts", "let voilà = 1;\n");
    yield* write("overlap.ts", "load red green blue\n");
    yield* write("star.ts", "export  * from './a';\nimport * as p from './lib/plugins';\n");
    yield* write("product.ts", "export const size = 2 * 3; // plugins_all myplugins reexport *\n");
    yield* write("wide.txt", "");
    yield* fs.writeFile(path.join(root, "wide.txt"), Buffer.from("use plugins\n", "utf16le"));
    yield* write("asset.lfs", "pointer\n");
    yield* write("asset.dat", "pointer\n");
    yield* write(".gitattributes", "*.dat filter=local\n");
    for (const name of ["edited.ts", "assumed.ts", "deleted.ts"]) yield* write(name, "plugins\n");
    yield* git("add", ".");
    yield* git("commit", "-m", "initial");
    yield* git("config", "filter.local.clean", `touch '${marker}'; cat`);
    yield* git("config", "grep.lineNumber", "true");
    yield* git("update-index", "--assume-unchanged", "assumed.ts");
    yield* write("edited.ts", "nothing\n");
    yield* write("asset.dat", "changed\n");
    yield* fs.remove(path.join(root, "deleted.ts"));
    yield* write("untracked.ts", "plugins\n");
    yield* write("staged.ts", "plugins\n");
    yield* git("add", "staged.ts");
    yield* fs.remove(marker, { force: true });
    // A copied checkout can have stale index timestamps even on files with no edits.
    yield* fs.utimes(path.join(root, "star.ts"), 1_700_000_000, 1_700_000_000);
    const index = path.join(root, ".git", "index");
    const before = yield* fs.readFile(index);

    const reader = api.bind(root, { verify: Effect.void, association: {} });
    const result = yield* reader.search([
      ["plugins"],
      ["voilà"],
      ["red green"],
      ["green blue"],
      ["export *"],
      ["* as", "from", "plugins'"],
      ["* as", "plugins'", "from"],
    ]);
    expect(Object.fromEntries(result.found)).toEqual({
      "touching.json": [0],
      "accent.ts": [1],
      "overlap.ts": [2, 3],
      "star.ts": [0, 4, 5],
      "staged.ts": [0],
    });
    expect(result.unsearched.toSorted()).toEqual([
      "asset.dat",
      "asset.lfs",
      "assumed.ts",
      "deleted.ts",
      "edited.ts",
      "wide.txt",
    ]);
    expect(yield* fs.readFile(index)).toEqual(before);
    expect(yield* fs.exists(marker)).toBe(false);

    // Objects that Git cannot read must not look like files without a match.
    yield* fs.remove(path.join(root, ".git", "objects"), { recursive: true });
    expect(yield* Effect.isFailure(reader.search([["plugins"]]))).toBe(true);
  }).pipe(Effect.provide(fixtureLayer)),
);
