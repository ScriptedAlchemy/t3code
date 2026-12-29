// oxlint-disable-next-line effecttsgo/node-builtin-import -- Matches the hashing used beside it for checkout versions.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../vcs/VcsProcess.ts";

export class FeatureProjectRepositoryError extends Schema.TaggedError<FeatureProjectRepositoryError>()(
  "FeatureProjectRepositoryError",
  {
    /** `unproven-checkout`: the check finished, and the repository does not name the folder back. */
    reason: Schema.Literals(["unavailable", "unproven-checkout"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "The project repository is unavailable.";
  }
}

export const asUnavailable = (cause: unknown) =>
  new FeatureProjectRepositoryError({ reason: "unavailable", cause });

export const isMissing = (error: FeatureProjectRepositoryError) =>
  PlatformError.isPlatformError(error.cause) && error.cause.reason._tag === "NotFound";

const unproven = () => new FeatureProjectRepositoryError({ reason: "unproven-checkout" });

const MAX_ANSWERS = 256;
/** Git adds a section per tracked branch, so the config of a long-lived repository passes 100 KB. */
const MAX_WITNESS_BYTES = 1024 * 1024;

const make = Effect.gen(function* () {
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

  // Untraced: one question about a large checkout asks for thousands of folders.
  const directory = Effect.fnUntraced(function* (candidate: string) {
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

  type GitAnswer = { readonly top: string; readonly common: string; readonly gitDirectory: string };
  const answers = new Map<string, { answer: GitAnswer; witness: string; trusted: boolean }>();

  const readEntry = Effect.fn("CheckoutOwnership.readEntry")(
    function* (file: string, content: boolean) {
      const stat = yield* fs.lstat(file);
      const kept = [stat.type, stat.dev, Option.getOrUndefined(stat.ino), stat.mode];
      kept.push(Option.getOrUndefined(stat.uid));
      if (!content || stat.type === "Directory") return kept.join(":");
      // Git follows a linked config, whose target this would not see change.
      if (stat.type !== "File" || stat.size > MAX_WITNESS_BYTES) return yield* unproven();
      const digest = NodeCrypto.createHash("sha256").update(yield* fs.readFile(file));
      return [...kept, digest.digest("hex")].join(":");
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("missing")),
  );

  /** Everything on disk that Git's answer for this folder depends on, or undefined if unreadable. */
  const readWitness = (root: string, { common, gitDirectory }: GitAnswer) =>
    Effect.all(
      [
        readEntry(path.join(root, ".git"), true),
        readEntry(gitDirectory, false),
        readEntry(path.join(gitDirectory, "HEAD"), false),
        readEntry(path.join(gitDirectory, "commondir"), true),
        readEntry(path.join(gitDirectory, "config.worktree"), true),
        readEntry(common, false),
        readEntry(path.join(common, "config"), true),
        readEntry(path.join(common, "objects"), false),
        readEntry(path.join(common, "refs"), false),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((entries) => [common, gitDirectory, ...entries].join("\n")),
      Effect.orElseSucceed(() => undefined),
    );

  const askGit = Effect.fn("CheckoutOwnership.askGit")(function* (root: { readonly path: string }) {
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
      root.path.length > 8_192
    ) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    return { top, common, gitDirectory };
  });

  const resolveCheckout = Effect.fn("CheckoutOwnership.resolveCheckout")(function* (
    candidate: string,
  ) {
    if (!path.isAbsolute(candidate) || path.resolve(candidate) !== candidate) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const root = yield* directory(candidate);
    // A worker query checks its checkout before and after every batch, and starting Git costs far
    // more than reading these files. Folder identities are still read on every call.
    const saved = answers.get(root.path);
    const before = saved && (yield* readWitness(root.path, saved.answer));
    const unchanged = before !== undefined && before === saved?.witness;
    const answer = saved?.trusted && unchanged ? saved.answer : yield* askGit(root);
    const { top, common, gitDirectory } = answer;
    const named = yield* directory(top).pipe(Effect.catchIf(isMissing, () => Effect.undefined));
    if (named?.identity !== root.identity) {
      // A folder below a checkout has no `.git`. One with its own was sent elsewhere by its config.
      yield* fs.lstat(path.join(root.path, ".git")).pipe(Effect.mapError(asUnavailable));
      return yield* unproven();
    }
    const commonDirectory = yield* directory(common);
    const checkout = {
      root,
      common: commonDirectory,
      gitDirectory: gitDirectory === common ? commonDirectory : yield* directory(gitDirectory),
    };
    if (answer !== saved?.answer) {
      const witness = yield* readWitness(root.path, answer);
      answers.delete(root.path);
      if (witness !== undefined) {
        // Files can change while Git runs. Trust an answer once Git repeats it over the same files.
        const trusted =
          unchanged &&
          witness === before &&
          (["top", "common", "gitDirectory"] as const).every(
            (key) => answer[key] === saved?.answer[key],
          );
        answers.set(root.path, { answer, witness, trusted });
        if (answers.size > MAX_ANSWERS) answers.delete(answers.keys().next().value!);
      }
    }
    return checkout;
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

  // This locates a candidate only. Before using a match, prove the checkout in both directions.
  const locateCheckout = Effect.fn("CheckoutOwnership.locateCheckout")(function* (folder: string) {
    const root = yield* directory(folder);
    const dotGit = path.join(root.path, ".git");
    const stat = yield* fs.lstat(dotGit).pipe(Effect.mapError(asUnavailable));
    if (stat.type === "Directory" || stat.type === "SymbolicLink") {
      const common = yield* directory(dotGit);
      return { root, common, gitDirectory: common };
    }
    const gitDirectory = yield* directory(yield* readLink(dotGit, "gitdir: "));
    const link = path.join(gitDirectory.path, "commondir");
    const common = (yield* fs.exists(link).pipe(Effect.mapError(asUnavailable)))
      ? yield* directory(yield* readLink(link))
      : gitDirectory;
    return { root, common, gitDirectory };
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
    const named = yield* directory(path.dirname(backlink)).pipe(
      // A worktree moved by hand: the repository still names the folder it left. Reading this
      // folder again tells that from a worktree deleted since the check began.
      Effect.catchIf(isMissing, () => directory(root.path).pipe(Effect.as(undefined))),
    );
    if (path.basename(backlink) !== ".git" || named?.identity !== root.identity) return undefined;
    return { root, common: source.common, gitDirectory };
  });

  /**
   * The folder a repository belongs to by its place in a workspace of Android's repo tool, which
   * links `src/foo/.git` to `.repo/projects/src/foo.git` and records the folder nowhere else.
   */
  const repoToolFolder = (repository: string) => {
    // The workspace's own manifest checkout sits beside its repository.
    if (repository.endsWith(path.sep + path.join(".repo", "manifests.git"))) {
      return repository.slice(0, -".git".length);
    }
    const store = path.sep + path.join(".repo", "projects") + path.sep;
    const at = repository.lastIndexOf(store);
    if (at < 0 || !repository.endsWith(".git")) return undefined;
    const place = repository
      .slice(at + store.length, -".git".length)
      .replaceAll(`.git${path.sep}subprojects${path.sep}`, path.sep);
    return path.join(repository.slice(0, at), place);
  };

  // A standalone Git directory need not record a checkout. This can establish
  // identity for legacy reads, never authority to read that store's remote or files.
  type LinkCheck = "ownership" | "identity";

  /** A link to a repository is insufficient unless the repository also identifies this checkout. */
  const ownsRepository = Effect.fn("CheckoutOwnership.ownsRepository")(function* (
    source: Checkout,
    check: LinkCheck,
  ) {
    const dotGit = path.join(source.root.path, ".git");
    const stat = yield* fs.lstat(dotGit).pipe(Effect.mapError(asUnavailable));
    if (stat.type === "Directory") {
      return (yield* directory(dotGit)).identity === source.common.identity;
    }
    if (source.gitDirectory.identity !== source.common.identity) {
      return yield* resolveLinkedWorktree(source, source.root.path).pipe(
        Effect.map((linked) => linked?.gitDirectory.identity === source.gitDirectory.identity),
      );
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
    const folder = yield* directory(named.stdout.replace(/\n$/, ""));
    if (folder.identity === source.root.identity) return true;
    return (
      check === "identity" &&
      folder.identity === source.common.identity &&
      !source.common.path.split(path.sep).some((part) => part.toLowerCase() === ".git")
    );
  });

  const requireOwnRepository = Effect.fn("CheckoutOwnership.requireOwnRepository")(function* (
    source: Checkout,
    check: LinkCheck = "ownership",
  ) {
    if (!(yield* ownsRepository(source, check))) return yield* unproven();
  });

  const refused = new Set<string>();
  /** Remembers a folder whose check said no, until a later check of it passes. */
  const recordRefusal = <A, R>(
    folder: string,
    check: Effect.Effect<A, FeatureProjectRepositoryError, R>,
  ) =>
    check.pipe(
      Effect.tap(() => Effect.sync(() => refused.delete(folder))),
      Effect.tapError((error) => {
        if (error.reason !== "unproven-checkout" || refused.has(folder)) return Effect.void;
        refused.add(folder);
        return Effect.logWarning(
          "Plugins cannot read this folder: its .git points at a repository that does not name the folder back. For a moved worktree, run `git worktree repair` in it. For a separate Git directory, set core.worktree to the folder.",
          { folder },
        );
      }),
    );

  /** The repository checked out at a project's own folder, once the folder is shown to own it. */
  const resolveOwnCheckout = Effect.fn("CheckoutOwnership.resolveOwnCheckout")(function* (
    original: string,
    check: LinkCheck = "ownership",
  ) {
    return yield* recordRefusal(
      original,
      resolveCheckout(original).pipe(Effect.tap((source) => requireOwnRepository(source, check))),
    );
  });

  /** Which of these folders a plugin was refused and still would be. Costs nothing for the rest. */
  const stillRefused = Effect.fn("CheckoutOwnership.stillRefused")(function* (
    folders: ReadonlyArray<string>,
  ) {
    const checked = yield* Effect.forEach(
      new Set(folders.filter((folder) => refused.has(folder))),
      (folder) =>
        resolveOwnCheckout(folder).pipe(
          Effect.as(undefined),
          Effect.catch(({ reason }) =>
            Effect.succeed(reason === "unproven-checkout" ? folder : undefined),
          ),
        ),
      { concurrency: 4 },
    );
    return checked.filter((folder) => folder !== undefined);
  });

  return {
    directory,
    locateCheckout,
    resolveCheckout,
    resolveLinkedWorktree,
    requireOwnRepository,
    recordRefusal,
    resolveOwnCheckout,
    hasRefusals: () => refused.size > 0,
    stillRefused,
  };
});

/** One instance serves every plugin read, so a refusal is logged once and the app can show it. */
export class CheckoutOwnership extends Context.Service<
  CheckoutOwnership,
  Effect.Success<typeof make>
>()("t3/plugins/checkoutOwnership") {}

export const layer = Layer.effect(CheckoutOwnership, make);

export type Checkout = Effect.Success<ReturnType<CheckoutOwnership["Service"]["resolveCheckout"]>>;
