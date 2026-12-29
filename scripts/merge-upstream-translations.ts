#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot maintainer script; synchronous Node APIs keep it small.
// Resolves conflicted translation catalogs during an upstream merge by message key. Keys from both
// sides stay, because a string one side dropped can still be used by the other; `pnpm run
// i18n:generate` then prunes unused keys. A key both sides translated differently is left unstaged.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

type Catalog = Readonly<Record<string, unknown>>;

export function mergeCatalogs(base: Catalog, ours: Catalog, theirs: Catalog) {
  const merged: Record<string, unknown> = { ...ours };
  const conflicts: string[] = [];
  for (const [key, value] of Object.entries(theirs)) {
    if (!(key in ours) || NodeUtil.isDeepStrictEqual(ours[key], base[key])) merged[key] = value;
    else if (
      !NodeUtil.isDeepStrictEqual(value, ours[key]) &&
      !NodeUtil.isDeepStrictEqual(value, base[key])
    )
      conflicts.push(key);
  }
  return { merged, conflicts };
}

if (import.meta.main) {
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 28 });
  const root = git("rev-parse", "--show-toplevel").trimEnd();
  const files = git("-C", root, "diff", "--name-only", "--diff-filter=U", "-z")
    .split("\0")
    .filter((file) => /\/i18n\/translations\/[^/]+\.json$/.test(file));
  for (const file of files) {
    const [base, ours, theirs] = [1, 2, 3].map(
      (stage) => JSON.parse(git("-C", root, "show", `:${stage}:${file}`)) as Catalog,
    );
    const { merged, conflicts } = mergeCatalogs(base!, ours!, theirs!);
    NodeFS.writeFileSync(NodePath.join(root, file), `${JSON.stringify(merged, null, 2)}\n`);
    for (const key of conflicts) console.log(`REVIEW ${file} ${key} kept the fork's translation`);
    if (conflicts.length > 0) process.exitCode = 1;
    else git("-C", root, "add", "--", file);
    console.log(`MERGED ${file} ${Object.keys(merged).length} keys`);
  }
}
