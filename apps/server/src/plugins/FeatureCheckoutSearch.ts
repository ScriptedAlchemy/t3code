import {
  FEATURE_CHECKOUT_BYTES_MAX,
  type FeatureCheckoutBytesQuery,
  type FeatureCheckoutExclusionsPage,
  type FeatureCheckoutExclusionsQuery,
  type FeatureCheckoutSearchFrame,
  type FeatureCheckoutSearchQuery,
} from "@t3tools/plugin-api/feature-project-workers";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { isCheckoutFileName, type CheckoutByteRead } from "../workspace/WorkspaceFileSystem.ts";

export interface CheckoutSearchResult {
  readonly found: ReadonlyMap<string, ReadonlyArray<number>>;
  readonly unsearched: ReadonlyArray<string>;
}

type Terms = FeatureCheckoutSearchQuery["terms"];

class CheckoutSearchError extends Schema.TaggedError<CheckoutSearchError>()(
  "CheckoutSearchError",
  {},
) {}

// Git matches bytes or Unicode characters, depending on the platform. ASCII classes and unescaped
// letters mean the same in both, where `\w` and `\xe9` do not.
const WORD = "[A-Za-z0-9_]";
const escapeAscii = (text: string) =>
  text.replace(/[\0-\x7f]/g, (char) =>
    /\w/.test(char) ? char : "\\x" + char.charCodeAt(0).toString(16).padStart(2, "0"),
  );
const literalPattern = (literal: string) => {
  // `trim` would also take the last byte of a letter such as `à`.
  const text = literal.replace(/^[ \t]+|[ \t]+$/g, "");
  const body = text
    .split(/[ \t]+/)
    .map(escapeAscii)
    .join("[ \\t]*");
  // Let Git skip straight to a possible first character before checking its left boundary.
  const start = body.replace(/^\w/, (first) => `${first}(?<!${WORD}${first})`);
  return start + (/\w$/.test(text) ? `(?!${WORD})` : "");
};
const longest = (texts: ReadonlyArray<string>) =>
  texts.reduce((best, text) => (text.length > best.length ? text : best), "");

/** The literal as UTF-16 bytes in either order. Without ASCII text, any NUL has to do. */
const widePattern = (literal: string) =>
  [...longest(literal.match(/[!-~]+/g) ?? [])].map(escapeAscii).join("\\x00") || "\\x00";

// Each alternative starts with one escaped ASCII byte or one literal code point. Share that
// first match across module suffixes and encodings instead of retrying every branch at every byte.
const gitPattern = (patterns: ReadonlyArray<string>) => {
  const groups = Map.groupBy(new Set(patterns), (pattern) => /^(?:\\x..|.)/su.exec(pattern)![0]);
  return Array.from(groups, ([first, group]) =>
    group.length === 1
      ? group[0]!
      : first + "(?:" + group.map((pattern) => pattern.slice(first.length)).join("|") + ")",
  ).join("|");
};

/**
 * Git selects lines by the longest literal of each term. The scanner then checks whole terms, which
 * keeps the pattern free of backtracking and lets overlapping terms share a line.
 */
export const makeSearchScanner = (terms: Terms) => {
  const anchors = terms.map(longest);
  const widePatterns = anchors.map(widePattern);
  const pattern = gitPattern([...anchors.map(literalPattern), ...widePatterns]);
  const wide = new RegExp([...new Set(widePatterns)].join("|"));
  const tests = terms.map((literals) =>
    literals.map(
      (literal) => new RegExp(literalPattern(Buffer.from(literal).toString("latin1")), "g"),
    ),
  );
  const holds = (line: string, literals: ReadonlyArray<RegExp>) => {
    let from = 0;
    for (const literal of literals) {
      literal.lastIndex = from;
      if (!literal.test(line)) return false;
      from = literal.lastIndex;
    }
    return true;
  };

  const found = new Map<string, Set<number>>();
  /** Files that hold a UTF-16 term, or a line too long for a file that a worker may read. */
  const unsearched = new Set<string>();
  let path: string | undefined;
  let held = "";
  const endLine = (name: string) => {
    if (unsearched.has(name)) return;
    if (held.length > FEATURE_CHECKOUT_BYTES_MAX || wide.test(held)) {
      unsearched.add(name);
      return;
    }
    const matched = found.get(name) ?? new Set<number>();
    for (const [index, literals] of tests.entries()) {
      if (!matched.has(index) && holds(held, literals)) matched.add(index);
    }
    if (matched.size > 0) found.set(name, matched);
  };
  /** Takes `git grep -z` output: a path, a NUL, then the line. */
  const write = (chunk: Uint8Array) => {
    const text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
    for (let at = 0; at < text.length;) {
      const end = text.indexOf(path === undefined ? "\0" : "\n", at);
      const piece = text.slice(at, end < 0 ? undefined : end);
      if (path === undefined || held.length <= FEATURE_CHECKOUT_BYTES_MAX) held += piece;
      if (end < 0) return;
      if (path === undefined) path = Buffer.from(held, "latin1").toString("utf8");
      else {
        endLine(path);
        path = undefined;
      }
      held = "";
      at = end + 1;
    }
  };
  return {
    pattern,
    write,
    found,
    unsearched,
    /** False if the output stopped inside a record. */
    complete: () => path === undefined && held === "",
  };
};

const PROBE_FILES = 32;

/**
 * Leaves out what this invocation may not read. A folder decision that cannot be proven counts only
 * for files that are gone, and a match whose file T3 would refuse to read withdraws the search.
 *
 * A match comes from Git's index, and Git has just compared each file on disk with it, which finds
 * files behind a link too. So their names decide, unless T3 keeps files of its own in the checkout.
 */
export const admitSearch = Effect.fn("FeatureCheckoutSearch.admitSearch")(function* <E, R>(
  { found, unsearched }: CheckoutSearchResult,
  readExclusions: (
    query: FeatureCheckoutExclusionsQuery,
  ) => Effect.Effect<FeatureCheckoutExclusionsPage, E, R>,
  readBytes: (query: FeatureCheckoutBytesQuery) => Effect.Effect<ReadonlyArray<CheckoutByteRead>>,
  holdsServerFiles: boolean,
  /** Files that earlier searches of this question found gone. Its folder decisions are verified at the end. */
  gone: Set<string>,
) {
  const { sep } = yield* Path.Path;
  const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const folders = [...new Set([...found.keys(), ...unsearched].map(folderOf))].filter(Boolean);
  // The checkout's own root needs no decision.
  const decisions = new Map<string, "included" | "excluded" | "unknown">([["", "included"]]);
  if (Arr.isArrayNonEmpty(folders)) {
    const page = yield* readExclusions({ paths: folders });
    if (page.state !== "ready") return yield* new CheckoutSearchError();
    folders.forEach((folder, index) => decisions.set(folder, page.decisions[index] ?? "unknown"));
  }
  const decided = (decision: string) => (path: string) =>
    decisions.get(folderOf(path)) === decision;

  /** Applies the rules of `checkoutBytes` without loading any contents. */
  const probe = Effect.fnUntraced(function* (paths: ReadonlyArray<string>) {
    const batches = yield* Effect.forEach(
      Arr.chunksOf(paths, PROBE_FILES).filter(Arr.isReadonlyArrayNonEmpty),
      (batch) => readBytes({ files: Arr.map(batch, (path) => ({ path })), maxBytes: 0 }),
      { concurrency: 4 },
    );
    return new Map(batches.flat().map((result, index) => [paths[index]!, result.state]));
  });

  const unproven = yield* probe(
    [...found.keys(), ...unsearched].filter((path) => decided("unknown")(path) && !gone.has(path)),
  );
  for (const [path, state] of unproven) {
    if (state === "missing") gone.add(path);
    else if (state !== "denied") return yield* new CheckoutSearchError();
  }

  const included = [...found.keys()].filter(decided("included"));
  if (!included.every((path) => isCheckoutFileName(path, sep)))
    return yield* new CheckoutSearchError();
  const states = holdsServerFiles ? yield* probe(included) : undefined;
  const admitted = new Map<string, ReadonlyArray<number>>();
  const changed: Array<string> = [];
  for (const path of included) {
    const state = states?.get(path);
    if (state === "denied" || state === "unavailable") return yield* new CheckoutSearchError();
    if (state === "changed" || state === "missing") changed.push(path);
    else admitted.set(path, found.get(path)!);
  }
  return {
    found: admitted,
    unsearched: [...unsearched.filter(decided("included")), ...changed],
  } satisfies CheckoutSearchResult;
});

/** Splits a result by encoded size. An entry larger than `maxBytes` gets a frame of its own. */
export const searchFrames = ({ found, unsearched }: CheckoutSearchResult, maxBytes: number) => {
  const pack = <A>(
    items: ReadonlyArray<A>,
    frame: (batch: ReadonlyArray<A>) => FeatureCheckoutSearchFrame,
  ) => {
    const batches: Array<Array<A>> = [];
    let left = 0;
    for (const item of items) {
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (batches.length === 0 || size > left) {
        batches.push([]);
        left = maxBytes;
      }
      batches.at(-1)!.push(item);
      left -= size;
    }
    return batches.map(frame);
  };
  return [
    ...pack(
      Array.from(found, ([path, terms]) => ({ path, terms })),
      (batch) => ({ found: batch }),
    ),
    ...pack(unsearched, (batch) => ({ unsearched: batch })),
  ];
};
