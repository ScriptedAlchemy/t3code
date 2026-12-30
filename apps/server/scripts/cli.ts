#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DEVELOPMENT_ICON_OVERRIDES } from "../../../scripts/lib/brand-assets.ts";
import { cliAssets } from "../../../scripts/lib/cli-assets.ts";
import { findEsmImportsOfExternalPackages } from "../../../scripts/lib/cli-executable-imports.ts";
import rootPackageJson from "../../../package.json" with { type: "json" };
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  normalizeCliArch,
  normalizeCliPlatform,
  resolveCliExecutableTarget,
  type CliExecutableArch,
  type CliExecutablePlatform,
} from "./cliExecutableTarget.ts";
import { ensureNodeBinary } from "./cliNodeBinary.ts";
import {
  ServerCliBootstrapTooLargeError,
  ServerCliBuildAssetMissingError,
  ServerCliCommandExitError,
  ServerCliDevelopmentIconSourceMissingError,
  ServerCliDevelopmentIconTargetMissingError,
  ServerCliExecutableImportError,
  ServerCliNodeBinaryError,
} from "./cliErrors.ts";

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("../../..", import.meta.url))),
);

const runCommand = Effect.fn("runCommand")(function* (command: ChildProcess.StandardCommand) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);
  const exitCode = yield* child.exitCode;

  if (exitCode !== 0) {
    return yield* new ServerCliCommandExitError({
      command: command.command,
      args: command.args.map(String),
      cwd: command.options.cwd,
      exitCode,
    });
  }
});

const prepareNodeBinary = Effect.fn("prepareNodeBinary")(function* (input: {
  readonly platform: CliExecutablePlatform;
  readonly arch: CliExecutableArch;
  readonly nodeVersion: string;
  readonly binaryPath?: string;
  readonly stagingDir: string;
}) {
  return yield* Effect.tryPromise({
    try: () => ensureNodeBinary(input),
    catch: (cause) =>
      new ServerCliNodeBinaryError({
        platform: input.platform,
        arch: input.arch,
        nodeVersion: input.nodeVersion,
        cause,
      }),
  });
});

const applyDevelopmentIconOverrides = Effect.fn("applyDevelopmentIconOverrides")(function* (
  repoRoot: string,
  serverDir: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  for (const override of DEVELOPMENT_ICON_OVERRIDES) {
    const sourcePath = path.join(repoRoot, override.sourceRelativePath);
    const targetPath = path.join(serverDir, override.targetRelativePath);

    if (!(yield* fs.exists(sourcePath))) {
      return yield* new ServerCliDevelopmentIconSourceMissingError({ sourcePath });
    }
    if (!(yield* fs.exists(targetPath))) {
      return yield* new ServerCliDevelopmentIconTargetMissingError({ targetPath });
    }

    yield* fs.copyFile(sourcePath, targetPath);
  }

  yield* Effect.log("[cli] Applied development icon overrides to dist/client");
});

const buildCmd = Command.make(
  "build",
  {
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* RepoRoot;
      const serverDir = path.join(repoRoot, "apps/server");

      yield* Effect.log("[cli] Running Rslib...");
      yield* runCommand(
        ChildProcess.make(process.execPath, ["--run", "build:bundle"], {
          cwd: serverDir,
          stdout: config.verbose ? "inherit" : "ignore",
          stderr: "inherit",
          shell: false,
        }),
      );

      const webDist = path.join(repoRoot, "apps/web/dist");
      const clientTarget = path.join(serverDir, "dist/client");

      if (yield* fs.exists(webDist)) {
        yield* fs.copy(webDist, clientTarget);
        yield* applyDevelopmentIconOverrides(repoRoot, serverDir);
        yield* Effect.log("[cli] Bundled web app into dist/client");
        yield* runCommand(
          ChildProcess.make(process.execPath, [path.join(repoRoot, "scripts/t3-api/build.ts")], {
            cwd: repoRoot,
            stdout: config.verbose ? "inherit" : "ignore",
            stderr: "inherit",
            shell: false,
          }),
        );
        yield* Effect.log("[cli] Built the plugin API remote into dist/client/federation/t3_api");
      } else {
        yield* Effect.logWarning("[cli] Web dist not found. Skipping client bundle.");
      }
    }),
).pipe(Command.withDescription("Build the server package (Rslib + bundle web client)."));

const buildExeCmd = Command.make(
  "build-exe",
  {
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
    target: Flag.String("target").pipe(
      Flag.withDescription(
        "Cross-build for <platform>-<arch> in nodejs.org naming (for example darwin-x64); defaults to the host.",
      ),
      Flag.optional,
    ),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* RepoRoot;
      const serverDir = path.join(repoRoot, "apps/server");
      const hostPlatform = yield* HostProcess.Platform;
      const hostArch = yield* HostProcess.Architecture;
      const environment = yield* HostProcess.Environment;

      yield* Effect.log("[cli] Building single-executable...");
      const target = Option.getOrUndefined(config.target);
      const resolvedTarget = resolveCliExecutableTarget({
        target,
        nodeVersion: rootPackageJson.engines.node,
        hostNodeVersion: process.versions.node,
        hostPlatform,
        hostArch,
      });
      const cliAssetDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-asset-" });
      const buildWithRslib = (mode: "modules" | "bootstrap") =>
        runCommand(
          ChildProcess.make(process.execPath, ["--run", "build:bundle"], {
            cwd: serverDir,
            env: {
              ...environment,
              T3CODE_CLI_BUILD: mode,
              T3CODE_CLI_ASSET_DIR: cliAssetDir,
            },
            stdout: config.verbose ? "inherit" : "ignore",
            stderr: "inherit",
            shell: false,
          }),
        );

      yield* buildWithRslib("modules");
      yield* buildWithRslib("bootstrap");

      // Executables reject non-builtin imports even when bundling succeeds; inspect the emitted graph.
      const bootstrapPath = path.join(serverDir, "dist-exe/bin.mjs");
      const cliModulePaths = Object.values(cliAssets(cliAssetDir));
      for (const bundlePath of [bootstrapPath, ...cliModulePaths]) {
        const specifiers = findEsmImportsOfExternalPackages(yield* fs.readFileString(bundlePath));
        if (specifiers.length > 0) {
          return yield* new ServerCliExecutableImportError({ bundlePath, specifiers });
        }
      }
      // The service launcher's memory win depends on the CLI staying out of the bootstrap.
      const bootstrapBytes = (yield* fs.stat(bootstrapPath)).size;
      if (bootstrapBytes > 1024 * 1024) {
        return yield* new ServerCliBootstrapTooLargeError({
          bootstrapPath,
          bytes: Number(bootstrapBytes),
        });
      }

      const seaDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-sea-" });
      const releaseHostPlatform = normalizeCliPlatform(hostPlatform);
      const releaseHostArch = normalizeCliArch(hostArch);
      const builderNodePath =
        process.versions.node === rootPackageJson.engines.node
          ? process.execPath
          : yield* prepareNodeBinary({
              stagingDir: seaDir,
              platform: releaseHostPlatform,
              arch: releaseHostArch,
              nodeVersion: rootPackageJson.engines.node,
            });
      const targetNodeBinary = environment.T3CODE_CLI_TARGET_NODE_BINARY?.trim();
      const targetNodePath = resolvedTarget.native
        ? process.execPath
        : yield* prepareNodeBinary({
            stagingDir: seaDir,
            platform: resolvedTarget.platform,
            arch: resolvedTarget.arch,
            nodeVersion: rootPackageJson.engines.node,
            ...(targetNodeBinary ? { binaryPath: targetNodeBinary } : {}),
          });

      const seaConfigPath = path.join(seaDir, "sea-config.json");
      const outputPath = path.join(serverDir, "dist-exe", resolvedTarget.fileName);
      yield* fs.writeFileString(
        seaConfigPath,
        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- fixed SEA build metadata, not untrusted data.
        JSON.stringify({
          main: bootstrapPath,
          mainFormat: "module",
          executable: targetNodePath,
          output: outputPath,
          disableExperimentalSEAWarning: true,
          useCodeCache: false,
          // The bootstrap loads the embedded CLI with require(esm).
          execArgv: ["--require-module"],
          assets: cliAssets(cliAssetDir),
        }),
      );
      yield* runCommand(
        ChildProcess.make(builderNodePath, ["--build-sea", seaConfigPath], {
          cwd: serverDir,
          stdout: config.verbose ? "inherit" : "ignore",
          stderr: "inherit",
          shell: false,
        }),
      );
      if (resolvedTarget.platform === "darwin" && hostPlatform === "darwin") {
        yield* runCommand(
          ChildProcess.make("codesign", ["--force", "--sign", "-", outputPath], {
            stdout: config.verbose ? "inherit" : "ignore",
            stderr: "inherit",
            shell: false,
          }),
        );
      }
      yield* Effect.log(
        `[cli] Built dist-exe/${resolvedTarget.fileName} (expects client/, resource-monitor/, and the runtime-external node_modules beside it; scripts/build-cli-archive.ts assembles that tree)`,
      );
    }),
).pipe(
  Command.withDescription(
    `Build the server as a Node single-executable. Native builds require Node ${rootPackageJson.engines.node}; explicit cross-target builds use that exact Node version for both the target and, when needed, a host builder Node. Linux ARM64 builds only on a Linux ARM64 host. The binary still resolves native packages from a node_modules tree beside it.`,
  ),
);

/** Publish after the GitHub release exists; the launcher downloads from it. */
const publishCmd = Command.make(
  "publish",
  {
    packagesDir: Flag.String("packages-dir").pipe(
      Flag.withDescription("Output dir of scripts/build-npm-launcher.ts."),
    ),
    tag: Flag.String("tag").pipe(Flag.withDefault("latest")),
    access: Flag.String("access").pipe(Flag.withDefault("public")),
    provenance: Flag.Boolean("provenance").pipe(Flag.withDefault(false)),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const packagesDir = path.resolve(config.packagesDir);
      const launcherTarball = path.join(packagesDir, "t3.tgz");
      if (!(yield* fs.exists(launcherTarball))) {
        return yield* new ServerCliBuildAssetMissingError({ assetPath: launcherTarball });
      }

      const args = ["publish", "--access", config.access, "--tag", config.tag];
      if (config.provenance) args.push("--provenance");
      if (config.dryRun) args.push("--dry-run");
      const spawnCommand = yield* resolveSpawnCommand("npm", [...args, launcherTarball]);
      yield* Effect.log(`[cli] npm ${args.join(" ")} t3.tgz`);
      yield* runCommand(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: packagesDir,
          stdout: config.verbose ? "inherit" : "ignore",
          stderr: "inherit",
          shell: spawnCommand.shell,
        }),
      );
    }),
).pipe(Command.withDescription("Publish the t3 launcher to npm."));

const cli = Command.make("cli").pipe(
  Command.withDescription("T3 server build & publish CLI."),
  Command.withSubcommands([buildCmd, buildExeCmd, publishCmd]),
);

Command.run(cli, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide([Logger.layer([Logger.consolePretty()]), NodeServices.layer]),
  NodeRuntime.runMain,
);
