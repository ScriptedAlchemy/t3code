import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../vcs/VcsProcess.ts";

export class FeatureProjectRepositoryError extends Schema.TaggedError<FeatureProjectRepositoryError>()(
  "FeatureProjectRepositoryError",
  { reason: Schema.Literal("unavailable"), cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The project repository is unavailable.";
  }
}

export const asUnavailable = (cause: unknown) =>
  new FeatureProjectRepositoryError({ reason: "unavailable", cause });

/** Resolves checkouts for plugin reads, and proves which repository a folder belongs to. */
export const makeCheckoutOwnership = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const gitEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
  };

  const directory = Effect.fn("CheckoutOwnership.directory")(function* (candidate: string) {
    const canonical = yield* fs.realPath(candidate).pipe(Effect.mapError(asUnavailable));
    const stat = yield* fs.lstat(canonical).pipe(Effect.mapError(asUnavailable));
    if (stat.type !== "Directory" || Option.isNone(stat.ino)) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    // Linux filesystems reuse a freed inode at once, so a removed and re-added worktree would
    // keep its dev:ino. Birth time tells the two generations apart.
    const born = Option.match(stat.birthtime, { onNone: () => "", onSome: (at) => at.getTime() });
    return { path: canonical, identity: [stat.dev, stat.ino.value, born].join(":") };
  });

  const resolveCheckout = Effect.fn("CheckoutOwnership.resolveCheckout")(function* (
    candidate: string,
  ) {
    if (!path.isAbsolute(candidate) || path.resolve(candidate) !== candidate) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const root = yield* directory(candidate);
    const result = yield* git
      .run({
        operation: "CheckoutOwnership.resolveCheckout",
        command: "git",
        cwd: root.path,
        spawnCwd,
        args: [
          "--no-optional-locks",
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "-C",
          root.path,
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-common-dir",
          "--absolute-git-dir",
        ],
        env: gitEnv,
        timeoutMs: 5_000,
        maxOutputBytes: 16_384,
        outputMode: "error",
      })
      .pipe(Effect.mapError(asUnavailable));
    const [top, common, gitDirectory, ...rest] = result.stdout.replace(/\n$/, "").split("\n");
    if (
      !top ||
      !common ||
      !gitDirectory ||
      rest.length > 0 ||
      result.stdoutTruncated ||
      result.stdoutInvalidUtf8 ||
      !path.isAbsolute(top) ||
      !path.isAbsolute(common) ||
      !path.isAbsolute(gitDirectory) ||
      (yield* fs.realPath(top).pipe(Effect.mapError(asUnavailable))) !== root.path ||
      root.path.length > 8_192
    ) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const commonDirectory = yield* directory(common);
    return {
      root,
      common: commonDirectory,
      gitDirectory: gitDirectory === common ? commonDirectory : yield* directory(gitDirectory),
    };
  });

  type Checkout = Effect.Success<ReturnType<typeof resolveCheckout>>;

  /** Reads the path one of Git's small link files holds, resolved against that file's folder. */
  const readLink = Effect.fn("CheckoutOwnership.readLink")(function* (file: string, prefix = "") {
    const stat = yield* fs.lstat(file).pipe(Effect.mapError(asUnavailable));
    if (stat.type !== "File" || stat.size > 16_384n) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const content = (yield* fs.readFileString(file).pipe(Effect.mapError(asUnavailable))).replace(
      /\r?\n$/,
      "",
    );
    if (!content.startsWith(prefix) || content.length === prefix.length) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    return path.resolve(path.dirname(file), content.slice(prefix.length));
  });

  /**
   * Resolves a listed worktree only when both sides agree: the checkout names an admin folder of
   * this repository, and that folder names the checkout back. Files are read directly because a
   * Git process per worktree would cost hundreds of spawns. Undefined means another repository's.
   */
  const resolveLinkedWorktree = Effect.fn("CheckoutOwnership.resolveLinkedWorktree")(function* (
    source: Checkout,
    candidate: string,
  ) {
    if (!path.isAbsolute(candidate) || candidate.length > 8_192) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const root = yield* directory(path.resolve(candidate));
    const gitDirectory = yield* directory(
      yield* readLink(path.join(root.path, ".git"), "gitdir: "),
    );
    const container = path.dirname(gitDirectory.path);
    const owner = yield* directory(path.dirname(container));
    const common = yield* directory(yield* readLink(path.join(gitDirectory.path, "commondir")));
    if (
      path.basename(container) !== "worktrees" ||
      owner.identity !== source.common.identity ||
      common.identity !== source.common.identity
    ) {
      return undefined;
    }
    const backlink = yield* readLink(path.join(gitDirectory.path, "gitdir"));
    if (
      path.basename(backlink) !== ".git" ||
      (yield* directory(path.dirname(backlink))).identity !== root.identity
    ) {
      return undefined;
    }
    return { root, common: source.common, gitDirectory };
  });

  /**
   * The folder a repository belongs to by its place in a workspace of Android's repo tool, which
   * links `src/foo/.git` to `.repo/projects/src/foo.git` and records the folder nowhere else.
   */
  const repoToolFolder = (repository: string) => {
    const store = path.sep + path.join(".repo", "projects") + path.sep;
    const at = repository.lastIndexOf(store);
    if (at < 0 || !repository.endsWith(".git")) return undefined;
    const place = repository
      .slice(at + store.length, -".git".length)
      .replaceAll(`.git${path.sep}subprojects${path.sep}`, path.sep);
    return path.join(repository.slice(0, at), place);
  };

  /**
   * A folder's `.git` can name any repository on disk, so it proves nothing by itself. The
   * repository has to sit inside the folder, or name the folder back.
   */
  const ownsRepository = Effect.fn("CheckoutOwnership.ownsRepository")(function* (
    source: Checkout,
  ) {
    const dotGit = path.join(source.root.path, ".git");
    const stat = yield* fs.lstat(dotGit).pipe(Effect.mapError(asUnavailable));
    if (stat.type === "Directory") {
      return (yield* directory(dotGit)).identity === source.common.identity;
    }
    if (source.gitDirectory.identity !== source.common.identity) {
      return (yield* resolveLinkedWorktree(source, source.root.path)) !== undefined;
    }
    const placed = repoToolFolder(source.common.path);
    if (placed !== undefined) {
      const folder = yield* directory(placed).pipe(Effect.option);
      if (Option.isSome(folder)) return folder.value.identity === source.root.identity;
    }
    // A submodule's repository names its folder in core.worktree. Without one Git reports its cwd.
    const named = yield* git
      .run({
        operation: "CheckoutOwnership.ownsRepository",
        command: "git",
        cwd: source.common.path,
        spawnCwd,
        args: [
          "--no-optional-locks",
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "-C",
          source.common.path,
          "--git-dir",
          source.common.path,
          "rev-parse",
          "--show-toplevel",
        ],
        env: gitEnv,
        timeoutMs: 5_000,
        maxOutputBytes: 16_384,
        outputMode: "error",
      })
      .pipe(Effect.mapError(asUnavailable));
    return (yield* directory(named.stdout.replace(/\n$/, ""))).identity === source.root.identity;
  });

  const warned = new Set<string>();
  const requireOwnRepository = Effect.fn("CheckoutOwnership.requireOwnRepository")(function* (
    source: Checkout,
  ) {
    if (yield* ownsRepository(source)) return;
    if (!warned.has(source.root.path)) {
      warned.add(source.root.path);
      yield* Effect.logWarning(
        "Plugins cannot read this folder: its .git points at a repository that does not name the folder back. For a moved worktree, run `git worktree repair` in it. For a separate Git directory, set core.worktree to the folder.",
        { folder: source.root.path, repository: source.common.path },
      );
    }
    return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
  });

  /** The repository checked out at a project's own folder, once the folder is shown to own it. */
  const resolveOwnCheckout = Effect.fn("CheckoutOwnership.resolveOwnCheckout")(function* (
    original: string,
  ) {
    const source = yield* resolveCheckout(original);
    yield* requireOwnRepository(source);
    return source;
  });

  return {
    directory,
    resolveCheckout,
    resolveLinkedWorktree,
    requireOwnRepository,
    resolveOwnCheckout,
  };
});

export type Checkout = Effect.Success<
  ReturnType<Effect.Success<typeof makeCheckoutOwnership>["resolveCheckout"]>
>;
