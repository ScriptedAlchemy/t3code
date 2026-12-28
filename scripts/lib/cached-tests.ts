// oxlint-disable effecttsgo/node-builtin-import -- Vite loads this before dependency installation and service initialization.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface CachedTestTask {
  command: string;
  cwd?: string;
  dependsOn?: Array<string>;
  cache:
    | false
    | {
        input: Array<string | { auto: true }>;
        output: Array<string>;
        untrackedEnv: Array<string>;
      };
}

interface TaskRunSummary {
  tasks: Array<{
    task_name: string;
    command: string;
    result: { CacheHit?: { source: string; saved_duration_ms: number } };
  }>;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

// vp keeps one last-summary.json per cache, rewritten by every `vp run`, so a run is
// recognized by an uncached task that every test depends on and that carries its id.
const runTask = "test-cache:run";
const runCommand = (run: string) => `node -e "" ${run}`;

export function readRunSummary(cacheRoot: string, run: string): TaskRunSummary | undefined {
  try {
    for (const entry of NodeFS.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      try {
        const summary: TaskRunSummary = JSON.parse(
          NodeFS.readFileSync(NodePath.join(cacheRoot, entry.name, "last-summary.json"), "utf8"),
        );
        if (summary.tasks.some((task) => task.command === runCommand(run))) return summary;
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
}

export function matchesTestPath(file: string, filters: Array<string>) {
  return (
    filters.length === 0 ||
    filters.some((filter) => filter === "" || file === filter || file.startsWith(`${filter}/`))
  );
}

// The request arrives as a file because Linux caps one environment string at 128 KiB, which the
// checkout's full test list nearly fills.
export function cachedTestTasks(
  requestFile: string | undefined,
  root = NodePath.resolve(import.meta.dirname, "../.."),
): Record<string, CachedTestTask> {
  if (!requestFile) return {};
  const request: unknown = JSON.parse(NodeFS.readFileSync(requestFile, "utf8"));
  if (
    typeof request !== "object" ||
    request === null ||
    !("files" in request) ||
    !Array.isArray(request.files) ||
    !("groupSize" in request) ||
    typeof request.groupSize !== "number" ||
    !Number.isSafeInteger(request.groupSize) ||
    request.groupSize < 1 ||
    !("run" in request) ||
    typeof request.run !== "string" ||
    !/^[\w-]+$/.test(request.run)
  ) {
    throw new Error("Invalid cached test request");
  }
  const uncached = "uncached" in request ? request.uncached : [];
  if (!Array.isArray(uncached) || !uncached.every((file) => typeof file === "string")) {
    throw new Error("Invalid uncached test files");
  }
  // Vite+ takes ready tasks in descending name order. Rank before grouping so
  // the server sequencer's longest files keep priority throughout the shard.
  const ranks = new Map<string, number>();
  const rankWidth = String(request.files.length).length;
  for (const file of request.files) {
    if (
      typeof file !== "string" ||
      NodePath.isAbsolute(file) ||
      file.split(/[\\/]/).includes("..") ||
      !/\.(?:test|spec|story)\.[cm]?[jt]sx?$/.test(file)
    ) {
      throw new Error("Cached tests must be test files inside the checkout");
    }
    if (!ranks.has(file)) ranks.set(file, request.files.length - ranks.size);
  }
  const tasks: Record<string, CachedTestTask> = {};
  const sorted = [...ranks.keys()].sort();
  const packages = new Map<string, Array<string>>();
  const owners = new Map<string, string>();
  for (const file of sorted) {
    const folder = NodePath.dirname(NodePath.join(root, file));
    let directory = owners.get(folder);
    if (directory === undefined) {
      directory = folder;
      while (directory !== root && !NodeFS.existsSync(NodePath.join(directory, "package.json"))) {
        directory = NodePath.dirname(directory);
      }
      owners.set(folder, directory);
    }
    const entries = packages.get(directory) ?? [];
    entries.push(file);
    packages.set(directory, entries);
  }
  for (const [directory, entries] of packages) {
    const manifest: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, "package.json"), "utf8"),
    );
    const script =
      directory !== root &&
      typeof manifest === "object" &&
      manifest !== null &&
      "scripts" in manifest &&
      typeof manifest.scripts === "object" &&
      manifest.scripts !== null &&
      "test" in manifest.scripts &&
      typeof manifest.scripts.test === "string"
        ? manifest.scripts.test
        : "rs test run";
    const cwd = NodePath.relative(root, directory);
    if (!/^rs test run(?: |$)/.test(script)) {
      throw new Error(`Unsupported test command in ${directory}`);
    }
    const dependencies = [runTask];
    // Exact includes avoid scanning unrelated directories in single-project runs.
    // Multi-project configs use their own includes to route files by environment.
    const hasSingleProject =
      cwd.replaceAll("\\", "/") === "apps/server" ||
      !NodeFS.existsSync(NodePath.join(directory, "rstack.config.ts"));
    const cacheable = entries.filter((file) => !uncached.includes(file));
    const groups: Array<Array<string>> = [];
    for (let index = 0; index < cacheable.length; index += request.groupSize) {
      groups.push(cacheable.slice(index, index + request.groupSize));
    }
    groups.push(...entries.filter((file) => uncached.includes(file)).map((file) => [file]));
    for (const group of groups) {
      const key = NodeCrypto.createHash("sha256").update(group.join("\0")).digest("hex");
      const cached = !uncached.includes(group[0]!);
      const args = group.flatMap((file) => {
        const relative = NodePath.relative(directory, NodePath.join(root, file)).replaceAll(
          "\\",
          "/",
        );
        return cached && hasSingleProject
          ? ["--include", shellQuote(relative.replace(/[\\*?[\]{}()!+@|]/g, "\\$&"))]
          : [shellQuote(`"./${relative}"`)];
      });
      const rank = group.reduce((best, file) => Math.max(best, ranks.get(file)!), 0);
      tasks[`test-cache:${String(rank).padStart(rankWidth, "0")}-${key}`] = {
        dependsOn: dependencies,
        command: `${script} ${args.join(" ")}`,
        ...(cwd ? { cwd } : {}),
        cache: cached
          ? {
              // Rstest rewrites its results file on every run, so concurrent tasks would invalidate each other.
              input: [
                { auto: true },
                "!**/node_modules/.vite/**",
                "!**/node_modules/.cache/.rstest-results/**",
              ],
              output: [],
              untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
            }
          : false,
      };
    }
  }
  return {
    ...tasks,
    [runTask]: { command: runCommand(request.run), cache: false },
    "test-cache": { command: 'node -e ""', dependsOn: Object.keys(tasks), cache: false },
  };
}
