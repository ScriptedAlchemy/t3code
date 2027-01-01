import {
  type FeatureCheckoutGitQuery,
  type FeatureCheckoutGitReply,
  type FeatureCheckoutSearchQuery,
} from "@t3tools/plugin-api/feature-project-workers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { type CheckoutSearchResult, makeSearchScanner } from "./FeatureCheckoutSearch.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckoutOwnership from "./checkoutOwnership.ts";
import type { CheckoutIdentity } from "./FeatureCheckoutIdentity.ts";

type Snapshot = Extract<FeatureCheckoutGitReply, { kind: "snapshot" }>;
type Comparison = Extract<FeatureCheckoutGitReply, { kind: "compare" }>;
type GitOutput = VcsProcess.VcsProcessOutput;

export interface CheckoutGitScope {
  readonly verify: Effect.Effect<void, { readonly _tag: string }>;
  readonly association: Snapshot["association"];
  /** The checkout `verify` proves unchanged, so a query of the same path need not prove it again. */
  readonly checkout?: CheckoutIdentity;
}

export interface CheckoutGitRead {
  readonly read: (
    query: FeatureCheckoutGitQuery,
    budget: number,
  ) => Effect.Effect<FeatureCheckoutGitReply>;
  readonly verify: Effect.Effect<boolean>;
  /**
   * Searches Git's index, not the files on disk. The caller proves the checkout around it and
   * withholds paths that the invocation may not read.
   */
  readonly search: (
    terms: FeatureCheckoutSearchQuery["terms"],
  ) => Effect.Effect<CheckoutSearchResult, { readonly _tag: string }>;
}

export const InvocationScope = Context.Reference<CheckoutGitScope | undefined>(
  "t3/plugins/FeatureCheckoutGit/InvocationScope",
  { defaultValue: () => undefined },
);

export const BoundRead = Context.Reference<Pick<CheckoutGitRead, "read" | "verify"> | undefined>(
  "t3/plugins/FeatureCheckoutGit/BoundRead",
  { defaultValue: () => undefined },
);

export class FeatureCheckoutGit extends Context.Service<
  FeatureCheckoutGit,
  {
    readonly bind: (root: string, scope: CheckoutGitScope) => CheckoutGitRead;
  }
>()("t3/plugins/FeatureCheckoutGit") {}

class GitEvidenceError extends Schema.TaggedError<GitEvidenceError>()("GitEvidenceError", {
  state: Schema.Literals(["unavailable", "stale", "invalid-input"]),
}) {}

const isGitEvidenceError = Schema.is(GitEvidenceError);
const unavailable = new GitEvidenceError({ state: "unavailable" });
const stale = new GitEvidenceError({ state: "stale" });
const invalid = new GitEvidenceError({ state: "invalid-input" });

const SCAN_BYTES = 2 * 1024 * 1024;
/** A listing of about 250,000 files. A larger checkout cannot be searched. */
const LISTING_BYTES = 32 * 1024 * 1024;
const PAGE_ROWS = 128;
const RENAME_LIMIT = 500;
const CONTENT_CONFIG =
  "^(core\\.(excludesfile|attributesfile|autocrlf|eol)|filter\\..*\\.(clean|process))$";
/** Attributes that make a file on disk differ from the text Git stored. */
const CONVERTING_ATTRIBUTES = ["filter", "ident", "working-tree-encoding"];
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const validPath = (path: string) =>
  path.length > 0 &&
  path.length <= 4096 &&
  !/^[a-z]:|[\\\0]/i.test(path) &&
  path.split("/").every((piece) => piece !== "" && piece !== "." && piece !== "..");

const complete = (output: GitOutput) =>
  output.exitCode === 0 &&
  !output.stdoutTruncated &&
  !output.stdoutInvalidUtf8 &&
  !output.stderrTruncated &&
  output.stderr.length === 0;

// The final item can be a truncated record. It is usable only when it ends in the separator.
const records = (stdout: string, separator: string) => stdout.split(separator).slice(0, -1);

const changedPaths = (output: GitOutput) => {
  const changes: Array<Snapshot["changes"][number]> = [];
  let partial = !complete(output);
  if (output.exitCode !== 0 || output.stdoutInvalidUtf8) return { changes, partial: true };
  const rows = records(output.stdout, "\0");
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const kind = row[0];
    if (kind === "#") continue;
    const columns = kind === "2" ? 9 : kind === "u" ? 10 : kind === "1" ? 8 : 1;
    const parts = row.split(" ");
    const path = parts.slice(columns).join(" ");
    const previousPath = kind === "2" ? rows[++i] : null;
    if (
      (kind !== "?" && kind !== "1" && kind !== "2" && kind !== "u") ||
      !validPath(path) ||
      (previousPath !== null && (!previousPath || !validPath(previousPath)))
    ) {
      partial = true;
      continue;
    }
    const xy = kind === "?" ? "??" : parts[1];
    if (!xy || xy.length !== 2) {
      partial = true;
      continue;
    }
    // Status intentionally skips dirty rolled-up submodule contents.
    if (parts[2]?.startsWith("S") && kind !== "?") partial = true;
    changes.push({ path, previousPath: previousPath ?? null, index: xy[0]!, working: xy[1]! });
  }
  return { changes, partial };
};

const DEFAULT_NAMES = ["main", "master"];

type RefRow = Snapshot["refs"][number] & { symref: string; upstream: string };

const defaultRef = (
  refs: ReadonlyMap<string, RefRow>,
  primary: string | undefined,
): Snapshot["defaultRef"] => {
  const remoteHead = (name: string) => {
    const prefix = `refs/remotes/${name}/`;
    const tip = refs.get(prefix + "HEAD");
    // Git resolves a symbolic ref's object and omits dangling refs.
    return tip?.symref.startsWith(prefix) && tip.symref !== tip.ref
      ? { ref: tip.symref, oid: tip.oid, source: "remote-head" as const }
      : null;
  };
  const remoteDefault = primary ? (remoteHead("origin") ?? remoteHead(primary)) : null;
  if (remoteDefault) return remoteDefault;
  const prefix = primary ? `refs/remotes/${primary}/` : "refs/heads/";
  for (const name of DEFAULT_NAMES) {
    const tip = refs.get(prefix + name);
    if (tip)
      return { ref: tip.ref, oid: tip.oid, source: primary ? "remote-branch" : "local-branch" };
  }
  return null;
};

const snapshotPage = (
  { refs, changes, ...snapshot }: Snapshot,
  offset: number,
  budget: number,
): Snapshot | { state: "unavailable" } => {
  const pageRefs: Array<Snapshot["refs"][number]> = [];
  const pageChanges: Array<Snapshot["changes"][number]> = [];
  const cursor = (position: number) => `${snapshot.revision}:${position}`;
  const encoder = new TextEncoder();
  const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  const template = {
    ...snapshot,
    refs: pageRefs,
    changes: pageChanges,
    cursor: cursor(refs.length + changes.length),
  };
  let remaining = budget - bytes(template);
  if (remaining < 0) return { state: "unavailable" };
  let partial = snapshot.partial;
  const end = refs.length + changes.length;
  let next = offset;
  while (next < end && next - offset < PAGE_ROWS) {
    const item = refs[next] ?? changes[next - refs.length]!;
    const size = bytes(item) + 1;
    if (size > remaining) {
      if (next !== offset) break;
      // A single long path must not block the rest of the snapshot.
      partial = true;
      next++;
      continue;
    }
    remaining -= size;
    if ("ref" in item) pageRefs.push(item);
    else pageChanges.push(item);
    next++;
  }
  return {
    ...snapshot,
    refs: pageRefs,
    changes: pageChanges,
    partial,
    ...(next < end && { cursor: cursor(next) }),
  };
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* VcsProcess.VcsProcess;
  const ownership = yield* CheckoutOwnership.CheckoutOwnership;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const platform = yield* HostProcess.Platform;
  const random = yield* SecureRandom.SecureRandom;

  const bind: FeatureCheckoutGit["Service"]["bind"] = (root, scope) => {
    type Checkout = CheckoutOwnership.Checkout;
    let saved:
      | {
          checkout: Checkout;
          stamp: string;
          refStamp: string;
          remoteRefs: ReadonlyArray<string>;
          data: Snapshot;
        }
      | undefined;
    let invalidated = false;
    const comparisons = new Map<
      string,
      {
        mergeBase: string | null;
        renames: ReadonlyArray<NonNullable<Comparison["rename"]>>;
        partial: boolean;
      }
    >();

    const run = (
      checkout: Checkout,
      args: ReadonlyArray<string>,
      maxOutputBytes = SCAN_BYTES,
      config: "isolated" | "user" = "isolated",
      streams: Pick<VcsProcess.VcsProcessInput, "stdin" | "onStdoutChunk"> = {},
    ) =>
      git.run({
        ...streams,
        operation: "FeatureCheckoutGit.read",
        command: "git",
        cwd: checkout.root.path,
        spawnCwd,
        args: [
          // The server may run inside this checkout, where Git would list only its own folder.
          "-C",
          checkout.root.path,
          "--no-optional-locks",
          "--literal-pathspecs",
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "--git-dir",
          checkout.gitDirectory.path,
          "--work-tree",
          checkout.root.path,
          ...args,
        ],
        env: {
          ...(config === "isolated" && {
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
          }),
          GIT_CONFIG_COUNT: "0",
          GIT_CONFIG_PARAMETERS: undefined,
          GIT_CONFIG: undefined,
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "",
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
        },
        allowNonZeroExit: true,
        maxOutputBytes,
        timeoutMs: 10_000,
      });

    const fileStamp = (file: string) =>
      fs.lstat(file).pipe(
        Effect.map((info) =>
          [
            info.type,
            info.dev,
            Option.getOrUndefined(info.ino),
            info.size,
            Option.getOrUndefined(info.mtime)?.getTime(),
          ].join(":"),
        ),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("missing")),
      );

    const getStamp = (checkout: Checkout) =>
      Effect.forEach(
        [
          path.join(checkout.gitDirectory.path, "HEAD"),
          path.join(checkout.gitDirectory.path, "index"),
          path.join(checkout.gitDirectory.path, "config.worktree"),
          path.join(checkout.common.path, "config"),
          path.join(checkout.common.path, "shallow"),
          path.join(checkout.common.path, "info", "grafts"),
        ],
        fileStamp,
        { concurrency: "unbounded" },
      ).pipe(Effect.map((parts) => parts.join("\0")));

    const readRefs = (checkout: Checkout, dates: boolean, patterns: ReadonlyArray<string>) =>
      run(checkout, [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)" +
          (dates ? "%00%(committerdate:unix)" : ""),
        ...patterns,
      ]).pipe(Effect.filterOrFail(complete, () => unavailable));

    const observe = ownership.resolveOwnCheckout(root, "identity");
    const current = Effect.fn("FeatureCheckoutGit.verify")(function* () {
      yield* scope.verify.pipe(Effect.mapError(() => stale));
      const snapshot = saved;
      if (!snapshot) return;
      const checkout = yield* observe;
      const [stamp, refs] = yield* Effect.all(
        [getStamp(checkout), readRefs(checkout, false, ["refs/heads", ...snapshot.remoteRefs])],
        { concurrency: 2 },
      );
      if (
        checkout.root.identity !== snapshot.checkout.root.identity ||
        checkout.gitDirectory.identity !== snapshot.checkout.gitDirectory.identity ||
        checkout.common.identity !== snapshot.checkout.common.identity ||
        stamp !== snapshot.stamp ||
        refs.stdout !== snapshot.refStamp
      )
        return yield* stale;
    });

    // Isolated reads miss the user's own Git config. Its data settings are safe to apply.
    const readUserConfig = Effect.fnUntraced(function* (checkout: Checkout) {
      const config = yield* run(
        checkout,
        ["config", "--null", "--type=path", "--get-regexp", CONTENT_CONFIG],
        65_536,
        "user",
      ).pipe(Effect.orElseSucceed(() => undefined));
      const known =
        config !== undefined && (complete(config) || (config.exitCode === 1 && !config.stderr));
      const entries = known ? records(config.stdout, "\0") : [];
      const settings = entries.flatMap((entry) =>
        entry.startsWith("core.") ? ["-c", entry.replace("\n", "=")] : [],
      );
      return { known, entries, settings };
    });

    // The user's filters are commands, so a file that needs one makes the status incomplete.
    const readStatus = Effect.fn("FeatureCheckoutGit.status")(function* (checkout: Checkout) {
      const filters = yield* run(
        checkout,
        ["config", "--name-only", "--get-regexp", "^filter\\."],
        16_384,
      );
      if (filters.exitCode !== 1 || filters.stdout || filters.stderr)
        return { status: undefined, partial: true };
      const { known, entries, settings } = yield* readUserConfig(checkout);
      const [status, unfiltered] = yield* Effect.all(
        [
          run(checkout, [
            ...settings,
            "status",
            "--porcelain=v2",
            "--branch",
            "--no-ahead-behind",
            "--untracked-files=all",
            "--ignore-submodules=dirty",
            "--renames",
            "-z",
          ]).pipe(Effect.orElseSucceed(() => undefined)),
          entries.some((entry) => entry.startsWith("filter."))
            ? run(checkout, [
                ...settings,
                "--no-literal-pathspecs",
                "diff-files",
                "--name-only",
                "-z",
                "--diff-filter=d",
                "--ignore-submodules=all",
                "--",
                ":(exclude,attr:!filter)",
                ":(exclude,attr:-filter)",
                ":(exclude,attr:filter)",
              ]).pipe(
                Effect.map((output) => !complete(output) || output.stdout !== ""),
                Effect.orElseSucceed(() => true),
              )
            : Effect.succeed(false),
        ],
        { concurrency: 2 },
      );
      return { status, partial: !known || unfiltered };
    });

    const collect = Effect.fn("FeatureCheckoutGit.snapshot")(function* () {
      yield* current();
      const checkout = yield* observe;
      const stamp = yield* getStamp(checkout);
      const [refs, remoteOutput, headFile, shallowResult, { status, partial: statusPartial }] =
        yield* Effect.all(
          [
            readRefs(checkout, true, ["refs/heads"]),
            run(checkout, ["remote"], 32_768),
            fs.readFileString(path.join(checkout.gitDirectory.path, "HEAD")),
            run(checkout, ["rev-parse", "--is-shallow-repository"], 128),
            readStatus(checkout),
          ],
          { concurrency: "unbounded" },
        );
      if (!complete(shallowResult) || !/^(?:true|false)\n$/.test(shallowResult.stdout))
        return yield* unavailable;
      const shallow = shallowResult.stdout === "true\n";
      const headContent = headFile.replace(/\r?\n$/, "");
      const headRef = headContent.startsWith("ref: refs/heads/") ? headContent.slice(5) : null;
      if (headRef === null && !OID.test(headContent)) return yield* unavailable;
      const byName = new Map<string, RefRow>();
      const rawRows = records(refs.stdout, "\n");
      const remotes = complete(remoteOutput) ? records(remoteOutput.stdout, "\n") : [];
      const primary = remotes.includes("origin") ? "origin" : remotes[0];
      // Only the default and current upstream affect this snapshot. Include missing
      // candidates in every verification so creating one invalidates the cursor.
      const remoteRefs = new Set<string>();
      if (primary) {
        remoteRefs.add("refs/remotes/origin/HEAD");
        for (const name of ["HEAD", ...DEFAULT_NAMES])
          remoteRefs.add(`refs/remotes/${primary}/${name}`);
      }
      const tracking =
        headRef && rawRows.find((row) => row.startsWith(headRef + "\0"))?.split("\0")[3];
      if (tracking?.startsWith("refs/remotes/")) remoteRefs.add(tracking);
      if (remoteRefs.size) {
        const selected = yield* readRefs(checkout, true, [...remoteRefs]);
        rawRows.push(...records(selected.stdout, "\n"));
      }
      const refKeys: Array<string> = [];
      let partial = !complete(remoteOutput);
      for (const row of rawRows) {
        const [ref, oid, symref, upstream, date] = row.split("\0");
        if (!ref || !oid || !OID.test(oid) || symref === undefined || upstream === undefined)
          return yield* unavailable;
        const at = date ? Number(date) * 1000 : null;
        if (at === null || !Number.isSafeInteger(at)) partial = true;
        byName.set(ref, { ref, oid, symref, upstream, at: Number.isSafeInteger(at) ? at : null });
        refKeys.push([ref, oid, symref, upstream].join("\0") + "\n");
      }
      const head = {
        ref: headRef,
        oid: headRef === null ? headContent : (byName.get(headRef)?.oid ?? null),
      };
      const base = complete(remoteOutput) ? defaultRef(byName, primary) : null;
      const upstream = headRef === null ? "" : (byName.get(headRef)?.upstream ?? "");
      const target = upstream ? byName.get(upstream) : base;
      let divergence: Snapshot["divergence"] = null;
      if (head.oid && target && (!shallow || head.oid === target.oid)) {
        const counts = yield* run(
          checkout,
          ["rev-list", "--left-right", "--count", `${head.oid}...${target.oid}`],
          128,
        ).pipe(Effect.orElseSucceed(() => undefined));
        const match = counts && complete(counts) && /^(\d+)\t(\d+)\n$/.exec(counts.stdout);
        if (match)
          divergence = { ref: target.ref, ahead: Number(match[1]), behind: Number(match[2]) };
      }
      const working = status ? changedPaths(status) : { changes: [], partial: true };
      const statusOid = status && /^# branch\.oid ([^\0]+)/.exec(status.stdout)?.[1];
      if (statusOid && statusOid !== (head.oid ?? "(initial)")) return yield* stale;
      const data: Snapshot = {
        state: "ready",
        kind: "snapshot",
        revision: yield* random.uuidV4(),
        head,
        defaultRef: base,
        shallow,
        divergence,
        association: scope.association,
        refs: [...byName.values()].flatMap(({ ref, oid, at, symref }) =>
          ref.startsWith("refs/heads/") && !symref ? [{ ref, oid, at }] : [],
        ),
        changes: working.changes,
        partial: partial || statusPartial || working.partial,
      };
      saved = { checkout, stamp, refStamp: refKeys.join(""), remoteRefs: [...remoteRefs], data };
      yield* current();
      return saved;
    });

    const treeEntry = Effect.fn("FeatureCheckoutGit.treeEntry")(function* (
      checkout: Checkout,
      commit: string,
      path: string,
    ) {
      const result = yield* run(
        checkout,
        ["ls-tree", "--full-tree", "-z", commit, "--", path],
        16_384,
      );
      if (!complete(result)) return yield* unavailable;
      for (const row of records(result.stdout, "\0")) {
        const tab = row.indexOf("\t");
        if (tab < 0 || row.slice(tab + 1) !== path) continue;
        const [mode, type, blob] = row.slice(0, tab).split(" ");
        if (type === "tree") return null;
        if (mode && blob && OID.test(blob)) return { mode, blob, path };
      }
      return null;
    });

    const exactCommit = Effect.fn("FeatureCheckoutGit.exactCommit")(function* (
      checkout: Checkout,
      oid: string,
    ) {
      const result = yield* run(checkout, ["cat-file", "-t", oid], 128);
      if (!complete(result) || result.stdout !== "commit\n") return yield* unavailable;
    });

    const compareCommits = Effect.fn("FeatureCheckoutGit.compareCommits")(function* (
      checkout: Checkout,
      base: string,
      tip: string,
    ) {
      const key = base + ":" + tip;
      const previous = comparisons.get(key);
      if (previous) return previous;
      yield* Effect.all([exactCommit(checkout, base), exactCommit(checkout, tip)], {
        concurrency: 2,
      });
      const fork = yield* run(checkout, ["merge-base", "--all", base, tip], 4096);
      const candidate = fork.stdout.trim();
      const mergeBase = complete(fork) && OID.test(candidate) ? candidate : null;
      let partial = mergeBase === null;
      const renames: Array<NonNullable<Comparison["rename"]>> = [];
      if (mergeBase && mergeBase !== tip) {
        // Git needs the whole pair to find moves into a requested path.
        const delta = yield* run(checkout, [
          "diff-tree",
          "--no-commit-id",
          "-r",
          "--name-status",
          "-z",
          "--no-ext-diff",
          "--no-textconv",
          "--find-renames",
          `-l${RENAME_LIMIT}`,
          mergeBase,
          tip,
          "--",
        ]);
        partial ||= !complete(delta);
        if (delta.exitCode === 0 && !delta.stdoutInvalidUtf8) {
          const fields = records(delta.stdout, "\0");
          for (let i = 0; i + 1 < fields.length;) {
            const code = fields[i++]!;
            const from = fields[i++]!;
            if (!code.startsWith("R")) continue;
            const to = fields[i++];
            if (to && validPath(from) && validPath(to)) {
              renames.push({ from, to, similarity: Number(code.slice(1)) });
            } else {
              partial = true;
            }
          }
        }
      }
      const comparison = { mergeBase, renames, partial };
      if (comparisons.size >= 4) comparisons.clear();
      comparisons.set(key, comparison);
      return comparison;
    });

    const compare = Effect.fn("FeatureCheckoutGit.compare")(function* (
      { checkout, data }: NonNullable<typeof saved>,
      query: Extract<FeatureCheckoutGitQuery, { kind: "compare" }>,
    ) {
      const { base, tip, path } = query;
      if (!validPath(path) || !OID.test(base) || !OID.test(tip)) return yield* invalid;
      const comparison = yield* compareCommits(checkout, base, tip);
      const { mergeBase, renames } = comparison;
      const rename =
        renames.find((row) => row.to === path) ?? renames.find((row) => row.from === path) ?? null;
      const beforePath = rename?.to === path ? rename.from : path;
      const beforeIsBase = mergeBase === base && beforePath === path;
      const [before, after, directBase, indexResult] = yield* Effect.all(
        [
          mergeBase && !beforeIsBase
            ? treeEntry(checkout, mergeBase, beforePath)
            : Effect.succeed(null),
          base !== tip ? treeEntry(checkout, tip, path) : Effect.succeed(null),
          treeEntry(checkout, base, path),
          run(checkout, ["ls-files", "--stage", "-z", "--", path], 32_768),
        ],
        { concurrency: 4 },
      );
      const partial = comparison.partial || !complete(indexResult) || data.shallow;
      const index: Array<Comparison["index"][number]> = [];
      if (complete(indexResult)) {
        for (const row of records(indexResult.stdout, "\0")) {
          const tab = row.indexOf("\t");
          if (tab < 0 || row.slice(tab + 1) !== path) continue;
          const [mode, blob, stage] = row.slice(0, tab).split(" ");
          if (
            mode &&
            blob &&
            OID.test(blob) &&
            (stage === "0" || stage === "1" || stage === "2" || stage === "3")
          ) {
            const value = stage === "0" ? 0 : stage === "1" ? 1 : stage === "2" ? 2 : 3;
            index.push({ mode, blob, stage: value, path });
          }
        }
      }
      yield* current();
      return {
        state: "ready",
        kind: "compare",
        base,
        tip,
        mergeBase,
        before: beforeIsBase ? directBase : before,
        after: base === tip ? directBase : after,
        directBase,
        index,
        rename,
        partial,
      } satisfies Comparison;
    });

    const read = Effect.fn("FeatureCheckoutGit.read")(
      function* (query: FeatureCheckoutGitQuery, budget: number) {
        if (invalidated) return yield* stale;
        if (query.kind === "compare") {
          if (saved?.data.revision !== query.revision) return yield* stale;
          yield* current();
          return yield* compare(saved, query);
        }
        if (!query.cursor) {
          if (saved) yield* current();
          const snapshot = saved ?? (yield* collect());
          return snapshotPage(snapshot.data, 0, budget);
        }
        const [revision, position, extra] = query.cursor.split(":");
        const offset = Number(position);
        if (
          !saved ||
          revision !== saved.data.revision ||
          !position ||
          extra !== undefined ||
          !Number.isInteger(offset) ||
          offset <= 0 ||
          offset >= saved.data.refs.length + saved.data.changes.length
        )
          return yield* stale;
        yield* current();
        return snapshotPage(saved.data, offset, budget);
      },
      Effect.catch((error) => {
        const expected = isGitEvidenceError(error);
        const state = expected ? error.state : "unavailable";
        if (saved && (!expected || state === "stale")) invalidated = true;
        return Effect.succeed({ state } satisfies FeatureCheckoutGitReply);
      }),
    );

    const search: CheckoutGitRead["search"] = Effect.fn("FeatureCheckoutGit.search")(
      function* (terms) {
        const checkout = yield* observe;
        const [{ known, settings }, filters] = yield* Effect.all(
          [
            readUserConfig(checkout),
            run(
              checkout,
              ["config", "--null", "--name-only", "--get-regexp", "^filter\\."],
              65_536,
            ),
          ],
          { concurrency: 2 },
        );
        if (!known || !(complete(filters) || (filters.exitCode === 1 && !filters.stderr)))
          return yield* unavailable;
        const drivers = new Set(
          records(filters.stdout, "\0").map((key) => key.slice(0, key.lastIndexOf("."))),
        );
        // `-c` ends a key at the first "=", so this driver could not be turned off.
        if ([...drivers].some((driver) => driver.includes("="))) return yield* unavailable;
        // Comparing a file can run the repository's own filter commands. Weak stat settings would
        // hide an edit that kept the size and time.
        const config = [
          ...settings,
          ...["core.trustctime=true", "core.checkStat=default"].flatMap((entry) => ["-c", entry]),
          ...[...drivers].flatMap((driver) =>
            ["clean=", "process=", "required=false"].flatMap((entry) => [
              "-c",
              `${driver}.${entry}`,
            ]),
          ),
        ];
        const list = run(checkout, ["ls-files", "-s", "-v", "-z"], LISTING_BYTES).pipe(
          Effect.filterOrFail(complete, () => unavailable),
        );
        const listing = yield* list;
        const files = records(listing.stdout, "\0").flatMap((row) => {
          const tab = row.indexOf("\t");
          const [tag, mode, , stage] = row.slice(0, tab).split(" ");
          // Any other tag tells Git not to look at the file on disk.
          return mode?.startsWith("100")
            ? [{ path: row.slice(tab + 1), settled: tag === "H" && stage === "0" }]
            : [];
        });
        const scanner = makeSearchScanner(terms);
        const [matches, changed, attributes] = yield* Effect.all(
          [
            run(
              checkout,
              [
                "grep",
                "--cached",
                "--full-name",
                "--no-recurse-submodules",
                "--no-textconv",
                "--no-color",
                "--no-line-number",
                "--no-column",
                "--no-heading",
                "--no-break",
                "--text",
                "--null",
                "--perl-regexp",
                "-e",
                scanner.pattern,
              ],
              4096,
              "isolated",
              { onStdoutChunk: scanner.write },
            ),
            // After a checkout is copied, diff-files can report every file as modified.
            // Status checks the contents and --no-optional-locks keeps the refresh in memory.
            run(
              checkout,
              [
                ...config,
                "status",
                "--porcelain=v2",
                "--no-renames",
                "--untracked-files=no",
                "--ignore-submodules=all",
                "-z",
              ],
              LISTING_BYTES,
            ).pipe(Effect.map(changedPaths)),
            run(
              checkout,
              [...config, "check-attr", "--stdin", "-z", ...CONVERTING_ATTRIBUTES],
              LISTING_BYTES,
              "isolated",
              { stdin: files.map(({ path }) => path + "\0").join("") },
            ),
          ],
          { concurrency: "unbounded" },
        );
        // Exit 1 means that nothing matched.
        if (
          (matches.exitCode !== 0 && matches.exitCode !== 1) ||
          matches.stderr !== "" ||
          matches.stderrTruncated ||
          !scanner.complete() ||
          changed.partial ||
          !complete(attributes)
        )
          return yield* unavailable;
        // These reads opened the index one by one. It must have held the same files throughout.
        if ((yield* list).stdout !== listing.stdout) return yield* unavailable;

        const differs = new Set(scanner.unsearched);
        for (const change of changed.changes) {
          if (change.working !== ".") differs.add(change.path);
        }
        const values = records(attributes.stdout, "\0");
        if (values.length !== files.length * CONVERTING_ATTRIBUTES.length * 3)
          return yield* unavailable;
        for (let i = 0; i < values.length; i += 3) {
          const value = values[i + 2];
          if (value !== "unspecified" && value !== "unset") differs.add(values[i]!);
        }
        const found = new Map<string, ReadonlyArray<number>>();
        const unsearched = new Set<string>();
        for (const { path, settled } of files) {
          const held = scanner.found.get(path);
          if (!settled || differs.has(path)) unsearched.add(path);
          else if (held)
            found.set(
              path,
              [...held].toSorted((left, right) => left - right),
            );
          else continue;
          // A worker cannot read a file whose name this protocol cannot carry.
          if (!validPath(path)) return yield* unavailable;
        }
        return { found, unsearched: [...unsearched] };
      },
    );

    const verify = Effect.suspend(() =>
      invalidated
        ? Effect.succeed(false)
        : !saved
          ? Effect.succeed(true)
          : current().pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
    );
    return { read, verify, search };
  };

  return FeatureCheckoutGit.of({ bind });
});

export const layer = Layer.effect(FeatureCheckoutGit, make).pipe(
  Layer.provide(CheckoutOwnership.layer),
);
