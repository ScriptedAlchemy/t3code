// No linux-arm64: --build-sea output cannot load on 16/64 KiB page kernels, so it builds natively.
const SEA_TARGETS = {
  "darwin-arm64": { platform: "darwin", arch: "arm64" },
  "darwin-x64": { platform: "darwin", arch: "x64" },
  "linux-x64": { platform: "linux", arch: "x64" },
  "win-arm64": { platform: "win", arch: "arm64" },
  "win-x64": { platform: "win", arch: "x64" },
} as const;

export type CliExecutablePlatform = "darwin" | "linux" | "win";
export type CliExecutableArch = "arm64" | "x64";

export interface ResolvedCliExecutableTarget {
  readonly platform: CliExecutablePlatform;
  readonly arch: CliExecutableArch;
  readonly fileName: string;
  readonly native: boolean;
}

export function normalizeCliPlatform(platform: NodeJS.Platform): CliExecutablePlatform {
  if (platform === "win32") return "win";
  if (platform === "darwin" || platform === "linux") return platform;
  throw new Error(`Unsupported CLI executable platform: ${platform}.`);
}

export function normalizeCliArch(arch: NodeJS.Architecture): CliExecutableArch {
  if (arch === "arm64" || arch === "x64") return arch;
  throw new Error(`Unsupported CLI executable architecture: ${arch}.`);
}

/**
 * Resolve the executable target while retaining the release's exact Node version pin.
 * Explicit targets get an architecture-specific filename; native builds use the running
 * Node binary, while cross-target builds need a target Node binary of the same version.
 */
export function resolveCliExecutableTarget(input: {
  readonly target: string | undefined;
  readonly nodeVersion: string;
  readonly hostNodeVersion: string;
  readonly hostPlatform: NodeJS.Platform;
  readonly hostArch: NodeJS.Architecture;
}): ResolvedCliExecutableTarget {
  const target = input.target?.trim();
  const hostPlatform = normalizeCliPlatform(input.hostPlatform);
  const hostArch = normalizeCliArch(input.hostArch);

  if (target !== undefined) {
    if (!Object.hasOwn(SEA_TARGETS, target)) {
      throw new Error(
        `CLI executable target must be one of ${Object.keys(SEA_TARGETS).join(", ")}, got "${target}".`,
      );
    }
    const selected = SEA_TARGETS[target as keyof typeof SEA_TARGETS];
    const native = selected.platform === hostPlatform && selected.arch === hostArch;
    if (native && input.hostNodeVersion !== input.nodeVersion) {
      throw new Error(
        `Native CLI executables must be built with Node ${input.nodeVersion}; running ${input.hostNodeVersion}.`,
      );
    }
    return {
      ...selected,
      native,
      fileName: `t3-${target}${selected.platform === "win" ? ".exe" : ""}`,
    };
  }

  if (input.hostNodeVersion !== input.nodeVersion) {
    throw new Error(
      `Native CLI executables must be built with Node ${input.nodeVersion}; running ${input.hostNodeVersion}.`,
    );
  }
  return {
    platform: hostPlatform,
    arch: hostArch,
    native: true,
    fileName: hostPlatform === "win" ? "t3.exe" : "t3",
  };
}

export interface NodeReleaseArchive {
  readonly archiveName: string;
  readonly url: string;
  readonly binaryPathInArchive: string;
}

/** Node's official archive names, used for both verified release downloads and developer builds. */
export function resolveNodeReleaseArchive(input: {
  readonly platform: CliExecutablePlatform;
  readonly arch: CliExecutableArch;
  readonly nodeVersion: string;
}): NodeReleaseArchive {
  const version = input.nodeVersion.replace(/^v/, "");
  const extension =
    input.platform === "win" ? "zip" : input.platform === "linux" ? "tar.xz" : "tar.gz";
  const archiveName = `node-v${version}-${input.platform}-${input.arch}.${extension}`;
  const baseName = `node-v${version}-${input.platform}-${input.arch}`;
  return {
    archiveName,
    url: `https://nodejs.org/dist/v${version}/${archiveName}`,
    binaryPathInArchive: input.platform === "win" ? `${baseName}/node.exe` : `${baseName}/bin/node`,
  };
}

/** Parse one archive's checksum from Node's SHASUMS256.txt manifest. */
export function parseNodeReleaseChecksum(manifest: string, archiveName: string): string {
  for (const line of manifest.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line);
    if (match?.[2] === archiveName) return match[1]!.toLowerCase();
  }
  throw new Error(`Node.js SHASUMS256.txt does not contain ${archiveName}.`);
}
