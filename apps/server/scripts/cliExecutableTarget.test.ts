import { assert, it } from "effect-rstest";

import rootPackageJson from "../../../package.json" with { type: "json" };
import {
  parseNodeReleaseChecksum,
  resolveCliExecutableTarget,
  resolveNodeReleaseArchive,
} from "./cliExecutableTarget.ts";

const nodeVersion = rootPackageJson.engines.node;
const windowsHost = {
  target: "win-x64",
  nodeVersion,
  hostNodeVersion: nodeVersion,
  hostPlatform: "win32" as const,
  hostArch: "x64" as const,
};

it("uses the pinned host Node for an explicit native Windows target", () => {
  const target = resolveCliExecutableTarget(windowsHost);
  assert.equal(target.native, true);
  assert.equal(target.fileName, "t3-win-x64.exe");
});

it("requires the pinned version for explicit as well as implicit native builds", () => {
  for (const target of [undefined, "win-x64"]) {
    assert.throws(
      () =>
        resolveCliExecutableTarget({
          ...windowsHost,
          target,
          hostNodeVersion: "25.7.0",
        }),
      `Native CLI executables must be built with Node ${nodeVersion}`,
    );
  }
});

it("keeps architecture-specific names for foreign targets without rejecting a different host Node", () => {
  for (const host of [
    { hostPlatform: "linux" as const, hostArch: "x64" as const },
    { hostPlatform: "win32" as const, hostArch: "arm64" as const },
  ]) {
    const target = resolveCliExecutableTarget({
      ...windowsHost,
      ...host,
      hostNodeVersion: "25.7.0",
    });
    assert.deepEqual(target, {
      platform: "win",
      arch: "x64",
      native: false,
      fileName: "t3-win-x64.exe",
    });
  }
});

it("preserves default native names and the Linux ARM64 native build", () => {
  assert.deepEqual(resolveCliExecutableTarget({ ...windowsHost, target: undefined }), {
    platform: "win",
    arch: "x64",
    native: true,
    fileName: "t3.exe",
  });
  assert.deepEqual(
    resolveCliExecutableTarget({
      ...windowsHost,
      target: undefined,
      hostPlatform: "linux",
      hostArch: "arm64",
    }),
    {
      platform: "linux",
      arch: "arm64",
      native: true,
      fileName: "t3",
    },
  );
  assert.throws(
    () => resolveCliExecutableTarget({ ...windowsHost, target: "linux-arm64" }),
    "CLI executable target must be one of",
  );
});

it("resolves the exact official Node archive and checksum for cross builds", () => {
  assert.deepEqual(resolveNodeReleaseArchive({ platform: "win", arch: "arm64", nodeVersion }), {
    archiveName: `node-v${nodeVersion}-win-arm64.zip`,
    url: `https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-win-arm64.zip`,
    binaryPathInArchive: `node-v${nodeVersion}-win-arm64/node.exe`,
  });
  assert.equal(
    parseNodeReleaseChecksum(
      `${"a".repeat(64)}  node-v${nodeVersion}-win-x64.zip\n${"b".repeat(64)} *node-v${nodeVersion}-win-arm64.zip\n`,
      `node-v${nodeVersion}-win-arm64.zip`,
    ),
    "b".repeat(64),
  );
});
