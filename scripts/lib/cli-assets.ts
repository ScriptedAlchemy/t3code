// oxlint-disable effecttsgo/node-builtin-import -- Build configs read this before any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** SEA assets for every module of the embedded CLI, keyed by their relative URL paths. */
export function cliAssets(cliAssetDir: string): Record<string, string> {
  return Object.fromEntries(
    NodeFS.globSync("**/*.mjs", { cwd: cliAssetDir }).map((name) => [
      name.replaceAll("\\", "/"),
      NodePath.join(cliAssetDir, name),
    ]),
  );
}
