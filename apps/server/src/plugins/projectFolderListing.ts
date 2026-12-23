import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A folder is read entry by entry so one huge folder cannot exceed the budget.
import * as NodeFSP from "node:fs/promises";

import {
  asUnavailable,
  FeatureProjectRepositoryError,
  type CheckoutOwnership,
} from "./checkoutOwnership.ts";

const TIME_LIMIT_MS = 5_000;
export const FOLDER_LIMITS = { files: 10_000, entries: 40_000, depth: 16 };
/** What Git itself looks for to recognize a repository without a `.git`. */
const BARE_REPOSITORY = ["HEAD", "objects", "refs"];

export interface FolderListing {
  readonly files: ReadonlyArray<{ readonly path: string; readonly size: number }>;
  readonly truncated: boolean;
  readonly partial: boolean;
}

type ReadDirectory = CheckoutOwnership["Service"]["directory"];
type Directory = Effect.Success<ReturnType<ReadDirectory>>;

/** Folders that hold other applications' data without a leading dot in their name. */
const APPLICATION_DATA = new Set(["library", "appdata", "application data"]);
/** What editors, people and backup or encryption tools add to a name without changing what it holds. */
const COPY_SUFFIX =
  /(?:\.(?:backup|bak|old|orig|save|copy|tmp|swp|enc|age|local|\d+)|~|[-_ ](?:copy|backup|old)(?: \d+)?| \d+| ?\(\d+\))$/;
const CREDENTIAL_EXTENSION =
  /\.(?:pem|key|p8|p12|pfx|ppk|jks|keystore|kdbx?|agilekeychain|1pif|1pux|opvault|keychain(?:-db)?|gpg|pgp|ovpn|env|tfstate|tfvars|htpasswd|pgpass|crt|cer|der|mobileprovision|provisionprofile)$/;
const CREDENTIAL_NAME =
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:[-_. ].*)?|_?netrc|wallet\.dat|(?:.+\.)?env\.(?:ci|dev|development|example|prod|production|sample|stag(?:e|ing)|test))$/;
const DATA_EXTENSION =
  /\.(?:json|ya?ml|toml|ini|cfg|conf|config|txt|csv|xml|properties|md|docx?|xlsx?|numbers|pages|rtf|pdf|log|sql|db|sqlite3?)$/;
const CREDENTIAL_WORDS =
  /(?:^|[-_. ])(?:credentials?|secrets?|(?:api|access|private|signing|encryption)[-_ ]?keys?|(?:access|api|auth|bearer|bot|github|gitlab|npm|refresh|slack)[-_ ]?tokens?|service[-_ ]?account|adminsdk|(?:recovery|backup)[-_ ]?codes?|(?:seed|recovery)[-_ ]?phrases?|mnemonics?)(?:[-_. ]|$)|passwords?|passwd|^(?:tokens?|keys?|env|kubeconfig)$/;
/** Too common as folder names, so only a data file with this name is left out. */
const CREDENTIAL_DATA = /^(?:auth|cookies|dump|pass)$/;

/** Names no plugin is told about. Leaving one out is never reported. */
const isPrivateName = (name: string) => {
  let lower = name.toLowerCase();
  // terraform.tfstate.backup and "passwords 2.txt" hold what the original held.
  for (let next = lower; ; lower = next) {
    next = lower.replace(COPY_SUFFIX, "");
    if (next === lower || next === "") break;
  }
  const stem = lower.replace(DATA_EXTENSION, "").replace(COPY_SUFFIX, "");
  return (
    lower.startsWith(".") ||
    lower === "node_modules" ||
    CREDENTIAL_EXTENSION.test(lower) ||
    CREDENTIAL_NAME.test(lower) ||
    (DATA_EXTENSION.test(lower) && CREDENTIAL_DATA.test(stem)) ||
    // Source such as secrets.ts keeps its extension here and is listed.
    (!/\.[a-z0-9]+$/.test(stem) && CREDENTIAL_WORDS.test(stem))
  );
};
// Control characters could forge lines in a list, and U+FFFD stands for bytes that are not UTF-8.
const isPrintable = (name: string) => !/[\p{Cc}\uFFFD\\]/u.test(name);

/** A directory's identity starts with its device. */
const volumeOf = ({ identity }: Directory) => identity.slice(0, identity.indexOf(":"));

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
  limits = FOLDER_LIMITS,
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
  const enclosingRepository = Effect.fnUntraced(function* (start: string) {
    for (let folder = start; ; folder = path.dirname(folder)) {
      if (yield* mayExist(path.join(folder, ".git"))) return folder;
      const bare = yield* Effect.forEach(BARE_REPOSITORY, (name) =>
        mayExist(path.join(folder, name)),
      );
      if (bare.every(Boolean)) return folder;
      if (path.dirname(folder) === folder) return undefined;
    }
  });

  /**
   * Whether this is the home folder, a folder around it, or a hidden or application data folder in
   * it. Folders are compared by identity: `/Users/Ann`, `/users/ann` and
   * `/System/Volumes/Data/Users/ann` are one folder.
   */
  const isPersonal = Effect.fnUntraced(function* (root: Directory) {
    const userHome = yield* directory(home);
    const isHome = (folder: string) =>
      directory(folder).pipe(
        Effect.map(({ identity }) => identity === userHome.identity),
        Effect.orElseSucceed(() => false),
      );
    // Home sits below any folder around it by the last parts of its own path, whatever comes first.
    const parts = userHome.path.slice(path.parse(userHome.path).root.length).split(path.sep);
    for (let count = 0; count <= parts.length; count++) {
      if (yield* isHome(path.join(root.path, ...parts.slice(parts.length - count)))) return true;
    }
    const inside: string[] = [];
    for (let folder = root.path; path.dirname(folder) !== folder; folder = path.dirname(folder)) {
      inside.push(path.basename(folder).toLowerCase());
      if (yield* isHome(path.dirname(folder))) {
        return inside.some((name) => name.startsWith(".") || APPLICATION_DATA.has(name));
      }
    }
    return false;
  });

  /**
   * Admits a registered folder that no repository contains. Personal folders are refused: their
   * names alone tell too much, and no one works there.
   */
  const capture = Effect.fn("ProjectFolderListing.capture")(function* (registered: string) {
    if (!path.isAbsolute(registered)) return yield* refused();
    const root = yield* directory(registered);
    if (yield* isPersonal(root)) return yield* refused();
    if (yield* enclosingRepository(root.path)) return yield* refused();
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
   * Lists names and sizes breadth first, so a limit cuts the deepest files. Links and other
   * volumes are left out, and nothing below a repository is read. `isWithheld` folders are skipped
   * before anything could mark the listing incomplete.
   */
  const list = Effect.fn("ProjectFolderListing.list")(function* (
    root: Directory,
    isWithheld: (folder: Directory) => boolean,
    withheldCount = 0,
  ) {
    const deadline = (yield* Clock.currentTimeMillis) + TIME_LIMIT_MS;
    const files: Array<FolderListing["files"][number]> = [];
    let truncated = false;
    let partial = false;
    let budget = limits.entries;
    let level = [""];
    for (let depth = 0; level.length > 0; depth++) {
      const next: string[] = [];
      for (const relative of level) {
        const below = (name: string) => (relative === "" ? name : `${relative}/${name}`);
        const expected = relative === "" ? root.path : path.join(root.path, relative);
        const before = yield* directory(expected).pipe(Effect.orElseSucceed(() => undefined));
        if (before !== undefined && (isWithheld(before) || volumeOf(before) !== volumeOf(root)))
          continue;
        if (
          depth > limits.depth ||
          budget <= 0 ||
          files.length >= limits.files ||
          (yield* Clock.currentTimeMillis) > deadline
        ) {
          return { files, truncated: true, partial };
        }
        // A folder that became a link resolves elsewhere.
        if (before?.path !== expected || (relative === "" && before.identity !== root.identity)) {
          partial = true;
          continue;
        }
        const read = yield* Effect.tryPromise({
          try: (signal) => entriesOf(expected, budget + withheldCount, signal),
          catch: asUnavailable,
        }).pipe(Effect.orElseSucceed(() => undefined));
        if (read === undefined) {
          partial = true;
          continue;
        }
        // Allow room for each possible withheld root, then charge only entries in view.
        const directories = read.entries.filter(
          (entry) => entry.isDirectory() && isPrintable(entry.name) && !isPrivateName(entry.name),
        );
        const withheld = new Set(
          withheldCount === 0
            ? []
            : yield* Effect.filter(
                directories,
                (entry) =>
                  directory(path.join(expected, entry.name)).pipe(
                    Effect.map(isWithheld),
                    Effect.orElseSucceed(() => false),
                  ),
                { concurrency: 8 },
              ),
        );
        const included = read.entries.filter((entry) => !withheld.has(entry));
        const entries = included.slice(0, budget);
        budget -= entries.length;
        const names = new Set(entries.map((entry) => entry.name));
        const hasGit = entries.some((entry) => entry.name.toLowerCase() === ".git");
        if (relative !== "" && (hasGit || BARE_REPOSITORY.every((name) => names.has(name)))) {
          continue;
        }
        if (!read.complete || entries.length < included.length) {
          truncated = true;
          // The unread rest could hold the `.git` that makes these another repository's files.
          if (relative !== "") continue;
        }
        const visible = entries
          .filter((entry) => !isPrivateName(entry.name))
          .toSorted((a, b) => (a.name < b.name ? -1 : 1));
        const room = limits.files - files.length;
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
    return { files, truncated, partial } satisfies FolderListing;
  });

  // A task can contain additional worktrees after its record was written. Search the
  // task itself, without following symlinks or opening other repositories' worktree lists.
  const taskCheckouts = (roots: ReadonlyArray<string>) =>
    Effect.tryPromise({
      try: async (signal) => {
        const pending = [...roots];
        const linked: string[] = [];
        let remaining = limits.entries;
        for (const folder of pending) {
          if (remaining <= 0) break;
          const stream = await NodeFSP.opendir(folder).catch(() => undefined);
          if (!stream) continue;
          for await (const entry of stream) {
            signal.throwIfAborted();
            if (--remaining < 0) break;
            if (entry.name === ".git") {
              if (entry.isFile()) linked.push(folder);
            } else if (entry.isDirectory() && entry.name !== "node_modules") {
              pending.push(path.join(folder, entry.name));
            }
          }
        }
        return { linked, partial: remaining <= 0 };
      },
      catch: asUnavailable,
    }).pipe(
      Effect.timeout("250 millis"),
      Effect.orElseSucceed(() => ({ linked: [], partial: true })),
    );

  return { capture, verify, list, enclosingRepository, taskCheckouts };
});
