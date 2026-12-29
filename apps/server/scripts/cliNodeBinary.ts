// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers, t3code/no-global-process-runtime -- Standalone CLI packaging runs before the Effect runtime and downloads Node from nodejs.org.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  parseNodeReleaseChecksum,
  resolveNodeReleaseArchive,
  type CliExecutableArch,
  type CliExecutablePlatform,
} from "./cliExecutableTarget.ts";

function runTool(command: string, args: ReadonlyArray<string>): Promise<void> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(command, args, { windowsHide: true }, (error, _stdout, stderr) => {
      if (error === null) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${command} failed${stderr.trim() ? `: ${stderr.trim()}` : `: ${error.message}`}`,
          { cause: error },
        ),
      );
    });
  });
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }
  }
  throw new Error(`Failed to download ${url}`, { cause: lastError });
}

function sha256(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

async function extractNodeBinary(input: {
  readonly archivePath: string;
  readonly archiveDir: string;
  readonly binaryPathInArchive: string;
  readonly outputPath: string;
  readonly platform: CliExecutablePlatform;
}): Promise<void> {
  const tempDir = await NodeFS.promises.mkdtemp(NodePath.join(input.archiveDir, ".extract-"));
  try {
    if (input.platform === "win") {
      if (process.platform === "win32") {
        const archivePath = input.archivePath.replaceAll("'", "''");
        const destination = tempDir.replaceAll("'", "''");
        await runTool("powershell", [
          "-NoLogo",
          "-NoProfile",
          "-Command",
          `Expand-Archive -LiteralPath '${archivePath}' -DestinationPath '${destination}' -Force`,
        ]);
        const archiveRoot = input.binaryPathInArchive.split("/")[0]!;
        await NodeFS.promises.copyFile(
          NodePath.join(tempDir, archiveRoot, "node.exe"),
          input.outputPath,
        );
      } else {
        await runTool("unzip", [
          "-j",
          "-o",
          input.archivePath,
          input.binaryPathInArchive,
          "-d",
          tempDir,
        ]);
        await NodeFS.promises.copyFile(NodePath.join(tempDir, "node.exe"), input.outputPath);
      }
    } else {
      await runTool("tar", [
        input.platform === "linux" ? "-xJf" : "-xzf",
        input.archivePath,
        "-C",
        tempDir,
        "--strip-components=2",
        input.binaryPathInArchive,
      ]);
      await NodeFS.promises.copyFile(NodePath.join(tempDir, "node"), input.outputPath);
      await NodeFS.promises.chmod(input.outputPath, 0o755);
    }
  } finally {
    await NodeFS.promises.rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Return a checksum-verified Node binary for a target. Release workflows pass a
 * pre-verified target binary; developer cross builds download and verify it on demand.
 */
export async function ensureNodeBinary(input: {
  readonly platform: CliExecutablePlatform;
  readonly arch: CliExecutableArch;
  readonly nodeVersion: string;
  readonly binaryPath?: string;
  readonly stagingDir: string;
}): Promise<string> {
  const suppliedPath = input.binaryPath?.trim();
  if (suppliedPath) {
    const resolved = NodePath.resolve(suppliedPath);
    const stat = await NodeFS.promises.stat(resolved).catch(() => undefined);
    if (!stat?.isFile()) {
      throw new Error(`T3CODE_CLI_TARGET_NODE_BINARY does not point to a file: ${resolved}`);
    }
    return resolved;
  }

  const version = input.nodeVersion.replace(/^v/, "");
  const archive = resolveNodeReleaseArchive({ ...input, nodeVersion: version });
  const archiveDir = NodePath.join(input.stagingDir, `${input.platform}-${input.arch}`);
  const binaryPath = NodePath.join(archiveDir, input.platform === "win" ? "node.exe" : "node");
  await NodeFS.promises.mkdir(archiveDir, { recursive: true });
  const manifest = new TextDecoder().decode(
    await fetchBytes(`https://nodejs.org/dist/v${version}/SHASUMS256.txt`),
  );
  const expectedChecksum = parseNodeReleaseChecksum(manifest, archive.archiveName);
  const archivePath = NodePath.join(archiveDir, archive.archiveName);

  const archiveBytes = await fetchBytes(archive.url);
  const actualChecksum = sha256(archiveBytes);
  if (actualChecksum !== expectedChecksum) {
    throw new Error(
      `Checksum mismatch for ${archive.archiveName}: expected ${expectedChecksum}, got ${actualChecksum}.`,
    );
  }
  await NodeFS.promises.writeFile(archivePath, archiveBytes);
  await extractNodeBinary({
    archivePath,
    archiveDir,
    binaryPathInArchive: archive.binaryPathInArchive,
    outputPath: binaryPath,
    platform: input.platform,
  });
  return binaryPath;
}
