// oxlint-disable effecttsgo/node-builtin-import -- Rstack discovery runs outside the application runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(
  new URL("./bin/rs.js", import.meta.resolve("rstack/package.json")),
);

// Use the recorded median for new files.
const UNRECORDED_FILE_SECONDS = 0.6;

function parseShard(shard: string) {
  const match = /^(\d+)\/(\d+)$/.exec(shard);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count) {
    throw new Error("Shard must be index/count with 1 <= index <= count");
  }
  return { index, count };
}

function recordedSeconds(root: string): Readonly<Record<string, number>> {
  const weights = NodePath.join(root, "src/testUtils/shardWeights.json");
  return NodeFS.existsSync(weights) ? JSON.parse(NodeFS.readFileSync(weights, "utf8")) : {};
}

// Rstest shards by file count. A few server files take minutes, so split by recorded time instead.
// Every shard derives the same split, so each file runs exactly once.
function pickShard(root: string, files: Array<string>, shard: string) {
  const { index, count } = parseShard(shard);
  const recorded = recordedSeconds(root);
  const weighted = files
    .map((file) => {
      const key = NodePath.relative(root, file).replaceAll("\\", "/");
      return { file, key, seconds: recorded[key] ?? UNRECORDED_FILE_SECONDS };
    })
    .toSorted((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const loads = Array.from({ length: count }, () => 0);
  return weighted
    .filter(({ seconds }) => {
      const lightest = loads.indexOf(Math.min(...loads));
      loads[lightest]! += seconds;
      return lightest === index - 1;
    })
    .map(({ file }) => file);
}

export function listTestFiles(root: string, shard?: string, config?: string) {
  if (shard !== undefined) parseShard(shard);
  const temporary = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-test-files-"));
  try {
    const report = NodePath.join(temporary, "files.json");
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        cli,
        "test",
        "list",
        "--files-only",
        "--json",
        report,
        ...(config ? ["--config", config] : []),
      ],
      { cwd: root, stdio: ["ignore", "ignore", "inherit"] },
    );
    const entries: Array<{ file: string }> = JSON.parse(NodeFS.readFileSync(report, "utf8"));
    const files = entries.map(({ file }) => NodePath.resolve(root, file));
    return shard === undefined ? files : pickShard(root, files, shard);
  } finally {
    NodeFS.rmSync(temporary, { recursive: true, force: true });
  }
}
