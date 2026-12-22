import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A folder is read entry by entry so one huge folder cannot exceed the budget.
import * as NodeFSP from "node:fs/promises";

import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  asUnavailable,
  FeatureProjectRepositoryError,
  type CheckoutOwnership,
} from "./checkoutOwnership.ts";

const FILE_LIMIT = 10_000;
const ENTRY_LIMIT = 40_000;
const DEPTH_LIMIT = 16;
const TIME_LIMIT_MS = 5_000;
/** What Git itself looks for to recognize a repository without a `.git`. */
const BARE_REPOSITORY = ["HEAD", "objects", "refs"];

export interface FolderListing {
  readonly files: ReadonlyArray<{ readonly path: string; readonly size: number }>;
  /** Folders with a repository of their own. Nothing below them is read. */
  readonly repositories: ReadonlyArray<string>;
  readonly truncated: boolean;
  readonly partial: boolean;
}

type ReadDirectory = CheckoutOwnership["Service"]["directory"];
type Directory = Effect.Success<ReturnType<ReadDirectory>>;

/** Folders that hold other applications' data without a leading dot in their name. */
const APPLICATION_DATA = new Set(["library", "appdata", "application data"]);
const CREDENTIAL_EXTENSION =
  /\.(?:pem|key|p8|p12|pfx|ppk|jks|keystore|kdbx?|agilekeychain|1pif|1pux|opvault|keychain(?:-db)?|gpg|pgp|ovpn|env|tfstate|tfvars|htpasswd|pgpass)$/;
const CREDENTIAL_NAME =
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.pub)?|_?netrc|kubeconfig|env|wallet\.dat)$/;
const DATA_EXTENSION =
  /\.(?:json|ya?ml|toml|ini|cfg|conf|config|txt|csv|xml|properties|md|docx?|xlsx?|numbers|pages|rtf|pdf)$/;
const CREDENTIAL_WORDS =
  /(?:^|[-_. ])(?:credentials?|secrets?|passwords?|passwd|(?:api|access|private)[-_ ]?keys?|service[-_ ]?account|(?:recovery|backup)[-_ ]?codes?)(?:[-_. ]|$)|^(?:tokens?|keys?)$/;

/** Names no plugin is told about. Leaving one out is never reported. */
const isPrivateName = (name: string) => {
  const lower = name.toLowerCase();
  const stem = lower.replace(DATA_EXTENSION, "");
  return (
    lower.startsWith(".") ||
    lower === "node_modules" ||
    // terraform.tfstate.backup and secrets.env.old hold what the original held.
    CREDENTIAL_EXTENSION.test(lower.replace(/\.(?:backup|bak|old|orig|save)$/, "")) ||
    CREDENTIAL_NAME.test(lower) ||
    // Source such as secrets.ts keeps its extension here and is listed.
    (!/\.[a-z0-9]+$/.test(stem) && CREDENTIAL_WORDS.test(stem))
  );
};
// Control characters could forge lines in a list, and U+FFFD stands for bytes that are not UTF-8.
const isPrintable = (name: string) => !/[\p{Cc}\uFFFD\\]/u.test(name);

const entriesOf = async (folder: string, limit: number, signal: AbortSignal) => {
  const entries = [];
  for await (const entry of await NodeFSP.opendir(folder)) {
    signal.throwIfAborted();
    if (entries.length === limit) return { entries, complete: false };
    entries.push(entry);
  }
  return { entries, complete: true };
};

export const makeProjectFolderListing = Effect.fn("ProjectFolderListing.make")(function* (
  directory: ReadDirectory,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const refused = () => new FeatureProjectRepositoryError({ reason: "unavailable" });

  /** Anything but a clear "not found" counts, so a broken or unreadable `.git` still does. */
  const mayExist = (target: string) =>
    fs.lstat(target).pipe(
      Effect.as(true),
      Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
    );
  const isInRepository = Effect.fnUntraced(function* (start: string) {
    for (let folder = start; ; folder = path.dirname(folder)) {
      if (yield* mayExist(path.join(folder, ".git"))) return true;
      const bare = yield* Effect.forEach(BARE_REPOSITORY, (name) =>
        mayExist(path.join(folder, name)),
      );
      if (bare.every(Boolean)) return true;
      if (path.dirname(folder) === folder) return false;
    }
  });

  /**
   * Admits a registered folder that no repository contains. The home folder, the folders around
   * it and application data are refused: their names alone tell too much, and no one works there.
   */
  const capture = Effect.fn("ProjectFolderListing.capture")(function* (registered: string) {
    if (!path.isAbsolute(registered)) return yield* refused();
    const root = yield* directory(registered);
    const userHome = yield* fs.realPath(home).pipe(Effect.mapError(asUnavailable));
    if (isWithinRoot(path, userHome, root.path)) return yield* refused();
    if (
      isWithinRoot(path, root.path, userHome) &&
      path
        .relative(userHome, root.path)
        .split(path.sep)
        .some((name) => name.startsWith(".") || APPLICATION_DATA.has(name.toLowerCase()))
    ) {
      return yield* refused();
    }
    if (yield* isInRepository(root.path)) return yield* refused();
    return root;
  });

  /** Fails unless the registered path still names the captured folder and it is still plain. */
  const verify = Effect.fn("ProjectFolderListing.verify")(function* (
    registered: string,
    captured: Directory,
  ) {
    const current = yield* capture(registered);
    if (current.path !== captured.path || current.identity !== captured.identity) {
      return yield* refused();
    }
  });

  /**
   * Lists names and sizes breadth first, so a limit cuts the deepest files. Links are left out,
   * and `isWithheld` folders are skipped before anything could mark the listing incomplete.
   */
  const list = Effect.fn("ProjectFolderListing.list")(function* (
    root: Directory,
    isWithheld: (folder: Directory) => boolean,
  ) {
    const deadline = (yield* Clock.currentTimeMillis) + TIME_LIMIT_MS;
    const files: Array<FolderListing["files"][number]> = [];
    const repositories: string[] = [];
    let truncated = false;
    let partial = false;
    let budget = ENTRY_LIMIT;
    let level = [""];
    for (let depth = 0; level.length > 0; depth++) {
      if (depth > DEPTH_LIMIT) {
        truncated = true;
        break;
      }
      const next: string[] = [];
      for (const relative of level) {
        if (
          budget <= 0 ||
          files.length >= FILE_LIMIT ||
          (yield* Clock.currentTimeMillis) > deadline
        ) {
          return { files, repositories, truncated: true, partial };
        }
        const below = (name: string) => (relative === "" ? name : `${relative}/${name}`);
        const expected = relative === "" ? root.path : path.join(root.path, relative);
        const before = yield* directory(expected).pipe(Effect.orElseSucceed(() => undefined));
        if (before !== undefined && isWithheld(before)) continue;
        // A folder that became a link resolves elsewhere.
        if (before?.path !== expected || (relative === "" && before.identity !== root.identity)) {
          partial = true;
          continue;
        }
        const read = yield* Effect.tryPromise({
          try: (signal) => entriesOf(expected, budget, signal),
          catch: asUnavailable,
        }).pipe(Effect.orElseSucceed(() => undefined));
        if (read === undefined) {
          partial = true;
          continue;
        }
        budget -= read.entries.length;
        const names = new Set(read.entries.map((entry) => entry.name));
        const hasGit = read.entries.some((entry) => entry.name.toLowerCase() === ".git");
        if (relative !== "" && (hasGit || BARE_REPOSITORY.every((name) => names.has(name)))) {
          repositories.push(relative);
          continue;
        }
        if (!read.complete) {
          truncated = true;
          // The unread rest could hold the `.git` that makes these another repository's files.
          if (relative !== "") continue;
        }
        const visible = read.entries
          .filter((entry) => !isPrivateName(entry.name))
          .toSorted((a, b) => (a.name < b.name ? -1 : 1));
        const room = FILE_LIMIT - files.length;
        const candidates = visible.filter((entry) => entry.isFile() && isPrintable(entry.name));
        if (candidates.length > room) truncated = true;
        const measured = yield* Effect.forEach(
          candidates.slice(0, room),
          ({ name }) =>
            fs.lstat(path.join(expected, name)).pipe(
              Effect.map((stat) =>
                stat.type === "File"
                  ? {
                      path: below(name),
                      size: Number(stat.size),
                    }
                  : undefined,
              ),
              Effect.orElseSucceed(() => undefined),
            ),
          { concurrency: 16 },
        );
        const after = yield* directory(expected).pipe(Effect.orElseSucceed(() => undefined));
        if (after?.path !== before.path || after.identity !== before.identity) {
          partial = true;
          continue;
        }
        files.push(...measured.filter((file) => file !== undefined));
        if (visible.some((entry) => entry.isFile() && !isPrintable(entry.name))) partial = true;
        for (const entry of visible) {
          if (entry.isDirectory() && isPrintable(entry.name)) {
            next.push(below(entry.name));
          }
        }
      }
      level = next;
    }
    return { files, repositories, truncated, partial } satisfies FolderListing;
  });

  return { capture, verify, list };
});
