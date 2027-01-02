#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as esbuild from "esbuild";
import ts from "typescript-legacy";

import { inspectSdkTree, sdkBuildTarget } from "./lib/feature-sdk-tree.ts";

const dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const manifest = Schema.fromJsonString(
  Schema.Struct({
    dependencies,
    devDependencies: dependencies,
    peerDependencies: dependencies,
    optionalDependencies: dependencies,
    peerDependenciesMeta: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Struct({ optional: Schema.optionalKey(Schema.Boolean) })),
    ),
  }),
);
const encodeDescriptor = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeManifest = Schema.decodeUnknownEffect(manifest);

class ExportError extends Schema.TaggedError<ExportError>()("ExportError", {
  message: Schema.String,
}) {}

const present = Effect.fn("FeatureSdk.present")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(file).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(false),
    ),
  );
});

/** The packages that a source imports, and the packages that would hold their types. */
const importedPackages = (source: string) => {
  const { importedFiles, typeReferenceDirectives } = ts.preProcessFile(source, true, true);
  return [...importedFiles, ...typeReferenceDirectives].flatMap(({ fileName }) => {
    const name = fileName
      .split("/")
      .slice(0, fileName.startsWith("@") ? 2 : 1)
      .join("/");
    return [name, "@types/" + name.replace(/^@(.+)\//, "$1__")];
  });
};

// Export the installed versions, including patched packages and platform-specific build tools.
// Relative links preserve peer resolution and keep the archive relocatable.
export const exportFeatureSdk = Effect.fn("exportFeatureSdk")(function* (output: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* path.fromFileUrl(new URL("../", import.meta.url)));
  const target = yield* sdkBuildTarget;
  if (target.platform === "linux" && !target.libc)
    return yield* new ExportError({
      message: `Feature SDK requires glibc or musl. Build machine reports linux-${target.arch}-unknown.`,
    });
  const destination = path.resolve(output);
  if (yield* present(destination))
    return yield* new ExportError({ message: "Choose a new SDK directory." });
  const temp = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(destination) });
  const stage = path.join(yield* fs.realPath(temp), "sdk");
  const modules = path.join(stage, "node_modules");
  const installed = path.join(root, "examples/plugin-thread-context/node_modules");
  const store = yield* fs.realPath(path.join(root, "node_modules/.pnpm"));
  const workspace = [
    "plugin-api",
    "contracts",
    "pr-review-plugin-api",
    "shared",
    "provider-core",
    "secret-provider-core",
  ];
  const workspacePaths = new Set(workspace.map((name) => path.join(root, "packages", name)));
  const queue: Array<{ source: string; link: string }> = [];
  const copied = new Map<string, string>();
  const link = Effect.fn("link")(function* (target: string, file: string) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.symlink(path.relative(path.dirname(file), target), file);
  });
  for (const name of workspace) {
    queue.push({
      source: path.join(root, "packages", name),
      link: path.join(modules, "@t3tools", name),
    });
  }
  for (const name of ["typescript-legacy", "jszip"]) {
    queue.push({
      source: path.join(root, "scripts/node_modules", name),
      link: path.join(modules, name),
    });
  }
  queue.push({
    source: path.join(root, "packages/plugin-api/node_modules/@module-federation/runtime"),
    link: path.join(modules, "@module-federation/runtime"),
  });
  for (const name of [
    "@module-federation/rsbuild-plugin",
    "@rslib/core",
    "@effect/platform-node",
    "@types/node",
    "@types/react",
    "effect",
    "react",
  ]) {
    queue.push({ source: path.join(installed, name), link: path.join(modules, name) });
  }
  for (const request of queue) {
    const source = yield* fs.realPath(request.source);
    const localPackage = workspacePaths.has(source);
    if (!localPackage && !source.startsWith(store + path.sep))
      return yield* new ExportError({
        message: "Expected a T3 workspace or isolated pnpm package at " + source,
      });
    const previous = copied.get(source);
    if (previous) {
      yield* link(previous, request.link);
      continue;
    }
    const pkg = localPackage
      ? path.join(stage, "packages", path.basename(source))
      : path.join(stage, "store", String(copied.size), "package");
    copied.set(source, pkg);
    yield* fs.makeDirectory(pkg, { recursive: true });
    const imported = new Set<string>();
    if (localPackage) {
      const name = path.basename(source);
      const entries =
        name === "pr-review-plugin-api"
          ? ["package.json", "index.d.ts", "LICENSE"]
          : ["package.json", "src"];
      for (const entry of entries) {
        const candidate = path.join(source, entry);
        if (entry === "src") {
          if ((yield* fs.lstat(candidate)).type !== "Directory")
            return yield* new ExportError({
              message: "Expected workspace sources at " + candidate,
            });
          const pending = ["src"];
          while (pending.length > 0) {
            const relative = pending.pop()!;
            for (const { name, type } of yield* fs.readDirectoryEntries(
              path.join(source, relative),
            )) {
              const filename = path.join(relative, name);
              if (type === "Directory") {
                pending.push(filename);
              } else if (
                type === "File" &&
                /\.(?:tsx?|[cm]?js|json)$/.test(name) &&
                !/\.(test|spec)\./.test(name)
              ) {
                const output = path.join(pkg, filename);
                yield* fs.makeDirectory(path.dirname(output), { recursive: true });
                yield* fs.copyFile(path.join(source, filename), output);
                if (!name.endsWith(".json"))
                  for (const dependency of importedPackages(yield* fs.readFileString(output)))
                    imported.add(dependency);
              } else if (type === "SymbolicLink") {
                return yield* new ExportError({
                  message: "Workspace source contains a link at " + filename,
                });
              }
            }
          }
        } else {
          if ((yield* fs.lstat(candidate)).type !== "File")
            return yield* new ExportError({ message: "Expected a workspace file at " + candidate });
          yield* fs.copyFile(candidate, path.join(pkg, entry));
        }
      }
    } else {
      for (const file of (yield* fs.readDirectory(source)).toSorted()) {
        if (file === "node_modules" || file === ".npmrc") continue;
        yield* fs.copy(path.join(source, file), path.join(pkg, file));
      }
    }
    yield* link(pkg, request.link);
    const meta = yield* decodeManifest(yield* fs.readFileString(path.join(source, "package.json")));
    const peers = source.slice(0, source.lastIndexOf(path.sep + "node_modules" + path.sep));
    for (const name of Object.keys({
      ...meta.dependencies,
      ...meta.peerDependencies,
      ...meta.optionalDependencies,
      // Plugins type-check against the shipped sources, so what those import must ship too.
      ...Object.fromEntries(
        Object.entries(meta.devDependencies ?? {}).filter(([name]) => imported.has(name)),
      ),
    }).sort()) {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name))
        return yield* new ExportError({ message: "Invalid dependency " + name });
      const candidates = [path.join(source, "node_modules", name)];
      if (!localPackage) {
        candidates.push(path.join(peers, "node_modules", name));
        if (meta.peerDependencies?.[name] !== undefined) {
          candidates.push(path.join(store, "node_modules", name));
        }
      }
      let child: string | undefined;
      for (const candidate of candidates) {
        if (yield* present(candidate)) {
          child = candidate;
          break;
        }
      }
      if (child === undefined) {
        if (meta.optionalDependencies?.[name] || meta.peerDependenciesMeta?.[name]?.optional)
          continue;
        return yield* new ExportError({ message: "Missing dependency " + name + " for " + source });
      }
      queue.push({ source: child, link: path.join(pkg, "node_modules", name) });
    }
  }
  yield* Effect.tryPromise({
    try: () =>
      esbuild.build({
        // Source comments are relative to this directory; any other would name the checkout.
        absWorkingDir: root,
        stdin: {
          resolveDir: root,
          contents: `export * from "./scripts/lib/plugin-artifact-staging.ts";
                     export { ArtifactFiles } from "./apps/server/src/plugins/artifactFiles.ts";`,
        },
        bundle: true,
        packages: "external",
        platform: "node",
        format: "esm",
        outfile: path.join(stage, "staging.mjs"),
      }),
    catch: (error) => new ExportError({ message: String(error) }),
  });
  yield* Effect.tryPromise({
    try: () =>
      esbuild.build({
        absWorkingDir: root,
        entryPoints: [path.join(root, "scripts/lib/feature-sdk-target.ts")],
        bundle: true,
        platform: "node",
        format: "esm",
        outfile: path.join(stage, "feature-sdk-target.mjs"),
      }),
    catch: (error) => new ExportError({ message: String(error) }),
  });
  yield* fs.copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
  yield* fs.makeDirectory(path.join(stage, "scripts/feature-types"), { recursive: true });
  yield* fs.copyFile(
    path.join(root, "scripts/feature-types/index.ts"),
    path.join(stage, "scripts/feature-types/index.ts"),
  );
  yield* fs.copy(path.join(root, "scripts/t3-api/types"), path.join(stage, "scripts/t3-api/types"));
  yield* fs.writeFileString(
    path.join(stage, "feature-sdk.json"),
    yield* encodeDescriptor({
      format: 1,
      ...target,
      ...featureHostCompatibility,
    }),
  );
  yield* inspectSdkTree(stage);
  if (yield* present(destination))
    return yield* new ExportError({ message: "Choose a new SDK directory." });
  yield* fs.rename(stage, destination);
  return target;
}, Effect.scoped);

const command = Command.make(
  "export-feature-sdk",
  { output: Argument.String("output") },
  ({ output }) => exportFeatureSdk(output).pipe(Effect.asVoid),
);
if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
