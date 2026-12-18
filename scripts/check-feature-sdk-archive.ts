#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Digests compare builds made from two SDK locations.
import * as NodeCrypto from "node:crypto";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { listSdkEntries } from "./pack-feature-sdk.ts";

const PackageManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.NonEmptyString,
    version: Schema.NonEmptyString,
    private: Schema.optionalKey(Schema.Literal(false)),
  }),
);
const SdkDescriptor = Schema.fromJsonString(
  Schema.Struct({
    format: Schema.Literal(1),
    platform: Schema.String,
    arch: Schema.String,
    effectVersion: Schema.String,
  }),
);
const FederationManifest = Schema.fromJsonString(
  Schema.Struct({
    exposes: Schema.Array(Schema.Struct({ path: Schema.String })),
    shared: Schema.Array(
      Schema.Struct({ name: Schema.String, version: Schema.String, singleton: Schema.Boolean }),
    ),
  }),
);
const decodePackageManifest = Schema.decodeEffect(PackageManifest);
const decodeSdkDescriptor = Schema.decodeEffect(SdkDescriptor);
const decodeFederationManifest = Schema.decodeEffect(FederationManifest);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class ArchiveCheckError extends Schema.TaggedError<ArchiveCheckError>()("ArchiveCheckError", {
  message: Schema.String,
}) {}

const run = Effect.fn("run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env, extendEnv: false } : {}),
    }),
  );
  const [output, exitCode] = yield* Effect.all(
    [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  );
  return { output, exitCode: Number(exitCode) };
}, Effect.scoped);

const treeDigest = Effect.fn("treeDigest")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  for (const { relative, info } of yield* listSdkEntries(root)) {
    if (info.type !== "File") continue;
    hash.update(relative + "\0").update(yield* fs.readFile(path.join(root, relative)));
  }
  return hash.digest("hex");
});

// Extracts the archive with tar, moves it twice, and builds a federated Node remote from
// each location with an empty environment that refuses modules outside the SDK.
export const checkFeatureSdkArchive = Effect.fn("checkFeatureSdkArchive")(function* (
  archive: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* path.fromFileUrl(new URL("../", import.meta.url)));
  const fixture = path.join(root, "scripts/fixtures/feature-sdk-consumer");
  const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const extracted = path.join(temp, "first extract");
  yield* fs.makeDirectory(extracted);
  const tar = yield* run("tar", ["-xzf", path.resolve(archive), "-C", extracted]);
  if (tar.exitCode !== 0)
    return yield* new ArchiveCheckError({ message: "tar failed: " + tar.output });
  const top = yield* fs.readDirectory(extracted);
  if (top.length !== 1 || top[0] !== "package")
    return yield* new ArchiveCheckError({ message: "Expected only package/ at the archive root" });

  let sdk = path.join(extracted, "package");
  const manifest = yield* decodePackageManifest(
    yield* fs.readFileString(path.join(sdk, "package.json")),
  );
  const descriptor = yield* decodeSdkDescriptor(
    yield* fs.readFileString(path.join(sdk, "feature-sdk.json")),
  );
  if (
    descriptor.platform !== (yield* HostProcess.Platform) ||
    descriptor.arch !== (yield* HostProcess.Architecture)
  )
    return yield* new ArchiveCheckError({ message: "The SDK targets another platform" });
  const entries = yield* listSdkEntries(sdk);
  let links = 0;
  for (const { relative, info } of entries) {
    if (info.type !== "SymbolicLink") continue;
    links++;
    const target = yield* fs.readLink(path.join(sdk, relative));
    const resolved = yield* fs.realPath(path.join(sdk, relative));
    if (path.isAbsolute(target) || !resolved.startsWith(sdk + path.sep))
      return yield* new ArchiveCheckError({ message: `Link ${relative} leaves the SDK` });
  }
  if (links === 0)
    return yield* new ArchiveCheckError({ message: "tar extraction dropped the SDK links" });

  const home = path.join(temp, "home");
  const tmp = path.join(temp, "tmp");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(tmp);
  const isolated = Effect.fn("isolated")(function* (
    allowed: ReadonlyArray<string>,
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      TMPDIR: tmp,
      FEATURE_SDK_ALLOWED_ROOTS: yield* encodeJson(allowed),
    };
    return yield* run(process.execPath, ["--import", path.join(cwd, "isolate.mjs"), ...args], {
      cwd,
      env,
    });
  });

  const build = Effect.fn("build")(function* (label: string) {
    const consumer = path.join(temp, label, "consumer");
    yield* fs.makeDirectory(path.dirname(consumer), { recursive: true });
    yield* fs.copy(fixture, consumer);
    yield* fs.symlink(
      path.relative(consumer, path.join(sdk, "node_modules")),
      path.join(consumer, "node_modules"),
    );
    const checkout = yield* encodeJson(
      path.join(root, "packages/plugin-api/src/featureSharing.ts"),
    );
    const denied = yield* isolated([sdk, consumer], consumer, [
      "--input-type=module",
      "--eval",
      `await import(${checkout})`,
    ]);
    if (denied.exitCode === 0 || !denied.output.includes("outside the SDK"))
      return yield* new ArchiveCheckError({ message: "The isolation hook admitted the checkout" });
    const result = yield* isolated([sdk, consumer], consumer, ["build.mjs", sdk]);
    if (result.exitCode !== 0)
      return yield* new ArchiveCheckError({ message: `${label} build failed:\n${result.output}` });
    const dist = path.join(consumer, "dist");
    const federation = yield* decodeFederationManifest(
      yield* fs.readFileString(path.join(dist, "mf-manifest.json")),
    );
    const effect = federation.shared.find((share) => share.name === "effect/Effect");
    if (
      !federation.exposes.some((expose) => expose.path === "./feature") ||
      !effect?.singleton ||
      effect.version !== descriptor.effectVersion
    )
      return yield* new ArchiveCheckError({ message: `${label} remote lacks the shared runtime` });
    return { digest: yield* treeDigest(dist), staging: result.output.match(/staging \w+/)?.[0] };
  });

  const relocated = path.join(temp, "relocated SDK", "sdk");
  yield* fs.makeDirectory(path.dirname(relocated));
  yield* fs.rename(sdk, relocated);
  sdk = relocated;
  const first = yield* build("first build");
  const moved = path.join(temp, "moved again", "renamed sdk");
  yield* fs.makeDirectory(path.dirname(moved));
  yield* fs.rename(sdk, moved);
  sdk = moved;
  const second = yield* build("second build");
  if (first.digest !== second.digest)
    return yield* new ArchiveCheckError({ message: "The remote depends on the SDK location" });
  yield* Console.log(
    yield* encodeJson({
      name: manifest.name,
      version: manifest.version,
      entries: entries.length,
      links,
      remoteDigest: first.digest,
      staging: first.staging,
    }),
  );
}, Effect.scoped);

const command = Command.make(
  "check-feature-sdk-archive",
  { archive: Argument.String("archive") },
  ({ archive }) => checkFeatureSdkArchive(archive),
);
if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
