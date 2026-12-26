// oxlint-disable effecttsgo/node-builtin-import -- Rstack loads this helper before the test runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const TEST_FILE = /\.(test|spec|story)\.[cm]?[jt]sx?$/;

/** Repo-relative test files for a run naming only existing files. Other runs load all projects. */
export async function cliTestFiles(argv = process.argv, cwd = process.cwd()) {
  if (argv[2] !== "test" || !["run", "list"].includes(argv[3] ?? "")) return undefined;
  // Unknown options fall back to normal discovery so an option value can never select a project.
  let filters: string[];
  try {
    filters = NodeUtil.parseArgs({
      args: argv.slice(4),
      allowPositionals: true,
      options: {
        config: { type: "string", short: "c" },
        "test-name-pattern": { type: "string", short: "t" },
        testNamePattern: { type: "string" },
        reporters: { type: "string" },
        project: { type: "string" },
        "pool.maxWorkers": { type: "string" },
        passWithNoTests: { type: "boolean" },
        "pass-with-no-tests": { type: "boolean" },
        "files-only": { type: "boolean" },
        filesOnly: { type: "boolean" },
      },
    }).positionals;
  } catch {
    return undefined;
  }
  if (filters.length === 0) return undefined;
  const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
  const files: string[] = [];
  for (const filter of filters) {
    const file = NodePath.resolve(cwd, filter.replace(/^"(.*)"$/, "$1").replace(/:\d+$/, ""));
    if (!TEST_FILE.test(file)) return undefined;
    files.push(file);
  }
  // Bound outstanding filesystem requests even when the entire suite is passed by name.
  for (let index = 0; index < files.length; index += 16) {
    const batch = files.slice(index, index + 16);
    const stats = await Promise.all(batch.map((file) => NodeFSP.stat(file).catch(() => undefined)));
    if (stats.some((info) => !info?.isFile())) return undefined;
  }
  return files.map((file) => NodePath.relative(repoRoot, file).replaceAll("\\", "/"));
}
