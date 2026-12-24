// oxlint-disable effecttsgo/node-builtin-import -- a one-off maintenance script with no
// Effect runtime; it only spawns the test runner and reads and writes two files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const MIN_RECORDED_SECONDS = 0.5;

interface RstestJsonReport {
  readonly files: ReadonlyArray<{
    readonly testPath: string;
    readonly duration?: number;
    readonly loadDuration?: number;
  }>;
}

const serverDir = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const weightsPath = NodePath.join(serverDir, "src/testUtils/shardWeights.json");
const reportDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-server-test-report-"));
const reportPath = NodePath.join(reportDir, "report.json");
const reportFile = NodeFS.openSync(reportPath, "w");

// `node --run` finds the package's rs; failed tests still report durations, so ignore exit status.
NodeChildProcess.spawnSync(
  process.execPath,
  ["--run", "test", "--", "--reporters", "json", ...process.argv.slice(2)],
  { cwd: serverDir, stdio: ["ignore", reportFile, "inherit"] },
);
NodeFS.closeSync(reportFile);

// The build step and the tests also print to stdout, so start at the report's own object.
const output = NodeFS.readFileSync(reportPath, "utf8");
const report: RstestJsonReport = JSON.parse(
  output.slice(output.lastIndexOf('{\n  "tool": "rstest"')),
);
NodeFS.rmSync(reportDir, { recursive: true, force: true });

const weights = Object.fromEntries(
  report.files
    .map(
      (file) =>
        [
          file.testPath.replaceAll("\\", "/"),
          Math.round(((file.duration ?? 0) + (file.loadDuration ?? 0)) / 100) / 10,
        ] as const,
    )
    .filter(([, seconds]) => seconds >= MIN_RECORDED_SECONDS)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);

NodeFS.writeFileSync(weightsPath, `${JSON.stringify(weights, null, 2)}\n`);
