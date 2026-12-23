// oxlint-disable effecttsgo/node-builtin-import -- Rstack discovery runs outside the application runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const cli = NodeURL.fileURLToPath(
  new URL("./bin/rs.js", import.meta.resolve("rstack/package.json")),
);

export function listTestFiles(root: string, shard?: string, config?: string) {
  if (shard !== undefined) {
    const match = /^(\d+)\/(\d+)$/.exec(shard);
    const index = Number(match?.[1]);
    const count = Number(match?.[2]);
    if (
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(count) ||
      index < 1 ||
      index > count
    ) {
      throw new Error("Shard must be index/count with 1 <= index <= count");
    }
  }
  const temporary = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-test-files-"));
  try {
    // Rstest logs its shard summary even when the discovery results are JSON.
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
        ...(shard ? ["--shard", shard] : []),
        ...(config ? ["--config", config] : []),
      ],
      { cwd: root, stdio: ["ignore", "ignore", "inherit"] },
    );
    const entries: Array<{ file: string }> = JSON.parse(NodeFS.readFileSync(report, "utf8"));
    return entries.map(({ file }) => NodePath.resolve(root, file));
  } finally {
    NodeFS.rmSync(temporary, { recursive: true, force: true });
  }
}
