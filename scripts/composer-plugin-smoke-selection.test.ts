// oxlint-disable effecttsgo/node-builtin-import -- Exercise the actual selection CLI used by packaging.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { packagedComposerSelection } from "./composer-plugin-smoke-selection.ts";

it.each([
  { args: [], follow: false, intentPolicy: false },
  { args: ["--follow"], follow: true, intentPolicy: false },
  { args: ["--intent-policy"], follow: false, intentPolicy: true },
  { args: ["--follow", "--intent-policy"], follow: true, intentPolicy: true },
])("selects optional composer releases with flags $args", ({ args, follow, intentPolicy }) => {
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "composer-plugin-smoke-selection.ts"), ...args],
    { encoding: "utf8" },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(packagedComposerSelection(follow, intentPolicy));
});
