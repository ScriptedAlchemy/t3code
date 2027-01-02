#!/usr/bin/env node
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Compare both relocated builds with incremental hashes of their files.
import * as NodeCrypto from "node:crypto";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { featureSdkPackageName, featureSdkTargetProblem } from "./lib/feature-sdk-target.ts";
import { inspectSdkTree, sdkBuildTarget } from "./lib/feature-sdk-tree.ts";

const PackageManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.NonEmptyString,
    version: Schema.NonEmptyString,
    libc: Schema.optionalKey(Schema.Array(Schema.String)),
    private: Schema.optionalKey(Schema.Literal(false)),
  }),
);
const SourceManifest = Schema.fromJsonString(
  Schema.Struct({
    exports: Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Struct({ types: Schema.String })]),
    ),
  }),
);
const SdkDescriptor = Schema.fromJsonString(
  Schema.Struct({
    format: Schema.Literal(1),
    platform: Schema.String,
    arch: Schema.String,
    libc: Schema.optionalKey(Schema.String),
    hostApiVersion: Schema.String,
    effectVersion: Schema.String,
    reactVersion: Schema.String,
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
const decodeSourceManifest = Schema.decodeEffect(SourceManifest);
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
  for (const { relative, info } of yield* inspectSdkTree(root)) {
    if (info.type !== "File") continue;
    hash.update(relative + "\0").update(yield* fs.readFile(path.join(root, relative)));
  }
  return hash.digest("hex");
});

// Extracts a trusted SDK and checks that consumer builds use only the relocated SDK.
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
  const entries = yield* inspectSdkTree(sdk);
  const manifest = yield* decodePackageManifest(
    yield* fs.readFileString(path.join(sdk, "package.json")),
  );
  const descriptor = yield* decodeSdkDescriptor(
    yield* fs.readFileString(path.join(sdk, "feature-sdk.json")),
  );
  const problem = featureSdkTargetProblem(descriptor, yield* sdkBuildTarget);
  if (problem) return yield* new ArchiveCheckError({ message: problem });
  const expected = featureSdkPackageName(descriptor);
  if (
    manifest.name !== expected ||
    manifest.libc?.[0] !== descriptor.libc ||
    (manifest.libc !== undefined && manifest.libc.length !== 1)
  )
    return yield* new ArchiveCheckError({
      message: `Expected ${expected} with matching libc metadata. Found ${manifest.name} (${manifest.libc ?? "no libc"}).`,
    });
  const links = entries.filter(({ info }) => info.type === "SymbolicLink").length;
  for (const [name, version] of [
    ["effect", descriptor.effectVersion],
    ["react", descriptor.reactVersion],
  ]) {
    const dependency = yield* decodePackageManifest(
      yield* fs.readFileString(path.join(sdk, "node_modules", name!, "package.json")),
    );
    if (dependency.name !== name || dependency.version !== version)
      return yield* new ArchiveCheckError({
        message: "SDK dependency differs from descriptor: " + name,
      });
  }
  if (links === 0)
    return yield* new ArchiveCheckError({ message: "tar extraction dropped the SDK links" });
  const modules = path.join(sdk, "node_modules");
  const effect = yield* fs.realPath(path.join(modules, "effect"));
  for (const peer of [
    "@t3tools/plugin-api",
    "@t3tools/contracts",
    "@t3tools/secret-provider-core",
    "@effect/platform-node",
  ]) {
    const peerEffect = yield* fs.realPath(path.join(modules, peer, "node_modules", "effect"));
    if (peerEffect !== effect)
      return yield* new ArchiveCheckError({
        message: "SDK has a separate Effect copy for " + peer,
      });
  }

  const home = path.join(temp, "home");
  const tmp = path.join(temp, "tmp");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(tmp);
  const isolated = Effect.fn("isolated")(function* (
    allowed: ReadonlyArray<string>,
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const rayon = Option.getOrUndefined(yield* Config.option(Config.String("RAYON_NUM_THREADS")));
    const go = Option.getOrUndefined(yield* Config.option(Config.String("GOMAXPROCS")));
    const env = {
      ...(rayon ? { RAYON_NUM_THREADS: rayon } : {}),
      ...(go ? { GOMAXPROCS: go } : {}),
      PATH: "/usr/bin:/bin",
      HOME: home,
      TMPDIR: tmp,
      NODE_OPTIONS: "--import=" + (yield* path.toFileUrl(path.join(cwd, "isolate.mjs"))).href,
      FEATURE_SDK_ALLOWED_ROOTS: yield* encodeJson(allowed),
    };
    return yield* run(process.execPath, args, { cwd, env });
  });

  // Unlike an SDK build, an author's project has only the packages it names.
  const createAuthor = Effect.fn("createAuthor")(function* (
    label: string,
    packages: ReadonlyArray<string>,
  ) {
    const consumer = path.join(temp, label + " author");
    yield* fs.makeDirectory(consumer);
    yield* fs.copyFile(path.join(fixture, "isolate.mjs"), path.join(consumer, "isolate.mjs"));
    for (const name of packages) {
      const file = path.join(consumer, "node_modules", name);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.symlink(path.join(sdk, "node_modules", name), file);
    }
    return consumer;
  });
  const typecheck = Effect.fn("typecheck")(function* (consumer: string, failure: string) {
    const check = yield* isolated([sdk, consumer], consumer, [
      path.join(sdk, "node_modules/typescript-legacy/bin/tsc"),
      "-p",
      "tsconfig.json",
    ]);
    if (check.exitCode !== 0)
      return yield* new ArchiveCheckError({ message: `${failure}:\n${check.output}` });
  });

  const checkTypes = Effect.fn("checkTypes")(function* (target: "web" | "node") {
    const consumer = yield* createAuthor(target, [
      "effect",
      "@types/node",
      "@module-federation/runtime",
      ...(target === "web" ? ["react", "@types/react"] : []),
    ]);
    const result = yield* isolated([sdk, consumer], consumer, [
      path.join(sdk, "scripts/feature-types/index.ts"),
      "consume",
      target,
      path.join(sdk, "feature-types", target),
      "@mf-types",
    ]);
    if (result.exitCode !== 0)
      return yield* new ArchiveCheckError({
        message: `${target} type extraction failed:\n${result.output}`,
      });
    const [entry, other] =
      target === "web"
        ? ["feature-client", "feature-server"]
        : ["feature-server", "feature-client"];
    yield* fs.writeFileString(
      path.join(consumer, "entry.ts"),
      `
      import { loadRemote } from "@module-federation/runtime";
      import * as host from "t3_api/${entry}";
      const remote = await loadRemote("t3_api/${entry}");
      const api: typeof host = remote;
      // @ts-expect-error loadRemote must preserve named exports
      remote.unknownMember;
      // @ts-expect-error target-specific APIs cannot cross hosts
      import * as other from "t3_api/${other}";
      // @ts-expect-error the SDK checkout is not an authoring dependency
      import * as internal from "@t3tools/plugin-api/feature";
    `,
    );
    yield* fs.writeFileString(
      path.join(consumer, "tsconfig.json"),
      yield* encodeJson({
        extends: "./@mf-types/tsconfig.json",
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["node"],
        },
        files: ["entry.ts", "@mf-types/index.d.ts"],
      }),
    );
    yield* typecheck(consumer, `${target} declaration check failed`);
  });

  // A plugin that links these packages checks their sources with only the SDK's own dependencies.
  const checkSources = Effect.fn("checkSources")(function* () {
    const packages = ["@t3tools/plugin-api", "@t3tools/contracts", "@t3tools/shared"];
    const consumer = yield* createAuthor("source", [...packages, "@types/node"]);
    const imports: string[] = [];
    for (const name of packages) {
      const source = yield* decodeSourceManifest(
        yield* fs.readFileString(path.join(sdk, "node_modules", name, "package.json")),
      );
      for (const [entry, target] of Object.entries(source.exports))
        if (/\.tsx?$/.test(typeof target === "string" ? target : target.types))
          imports.push(`export type * as e${imports.length} from "${name}${entry.slice(1)}";`);
    }
    yield* fs.writeFileString(path.join(consumer, "entry.ts"), imports.join("\n"));
    yield* fs.writeFileString(
      path.join(consumer, "tsconfig.json"),
      yield* encodeJson({
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "Bundler",
          lib: ["ESNext", "DOM", "DOM.Iterable"],
          jsx: "react-jsx",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          resolveJsonModule: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["node"],
        },
        files: ["entry.ts"],
      }),
    );
    yield* typecheck(consumer, "The SDK's own sources do not type-check");
  });

  const build = Effect.fn("build")(function* (label: string) {
    const consumer = path.join(temp, label, "consumer");
    yield* fs.makeDirectory(path.dirname(consumer), { recursive: true });
    yield* fs.copy(fixture, consumer);
    yield* fs.writeFileString(
      path.join(consumer, "package.json"),
      yield* encodeJson({ name: "feature-sdk-consumer", private: true, type: "module" }),
    );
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
    const result = yield* isolated([sdk, consumer], consumer, [
      "build.mjs",
      sdk,
      descriptor.platform,
      descriptor.arch,
    ]);
    if (result.exitCode !== 0)
      return yield* new ArchiveCheckError({ message: `${label} build failed:\n${result.output}` });
    const dist = path.join(consumer, "dist");
    for (const [target, expose, dependency, version] of [
      ["node", "./feature", "effect/Effect", descriptor.effectVersion],
      ["web", "./ui", "react", descriptor.reactVersion],
    ] as const) {
      const federation = yield* decodeFederationManifest(
        yield* fs.readFileString(path.join(dist, target, "mf-manifest.json")),
      );
      const shared = federation.shared.find((share) => share.name === dependency);
      if (
        !federation.exposes.some((entry) => entry.path === expose) ||
        !shared?.singleton ||
        shared.version !== version
      )
        return yield* new ArchiveCheckError({
          message: `${label} ${target} remote lacks the shared runtime`,
        });
    }
    const staging = result.output.match(/staging ([0-9a-f]{64})/)?.[1];
    if (!staging)
      return yield* new ArchiveCheckError({
        message: `${label} did not stage an artifact inventory`,
      });
    return { digest: yield* treeDigest(dist), staging };
  });

  const relocated = path.join(temp, "relocated SDK", "sdk");
  yield* fs.makeDirectory(path.dirname(relocated));
  yield* fs.rename(sdk, relocated);
  sdk = relocated;
  yield* Effect.all([checkSources(), checkTypes("node"), checkTypes("web")], {
    concurrency: 2,
    discard: true,
  });
  const first = yield* build("first build");
  const moved = path.join(temp, "moved again", "renamed sdk");
  yield* fs.makeDirectory(path.dirname(moved));
  yield* fs.rename(sdk, moved);
  sdk = moved;
  const second = yield* build("second build");
  if (first.digest !== second.digest || first.staging !== second.staging)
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
