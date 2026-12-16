#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as esbuild from "esbuild";

const dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const manifest = Schema.fromJsonString(
  Schema.Struct({
    dependencies,
    peerDependencies: dependencies,
    optionalDependencies: dependencies,
  }),
);
const encodeDescriptor = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeManifest = Schema.decodeUnknownEffect(manifest);

class ExportError extends Schema.TaggedError<ExportError>()("ExportError", {
  message: Schema.String,
}) {}

// Export the installed versions, including patched packages and platform-specific build tools.
// Relative links preserve peer resolution and keep the archive relocatable.
export const exportFeatureSdk = Effect.fn("exportFeatureSdk")(function* (output: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* path.fromFileUrl(new URL("../", import.meta.url)));
  const destination = path.resolve(output);
  if (yield* fs.exists(destination))
    return yield* new ExportError({ message: "Choose a new SDK directory." });
  const temp = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(destination) });
  const stage = path.join(yield* fs.realPath(temp), "sdk");
  const modules = path.join(stage, "node_modules");
  const installed = path.join(root, "packages/plugin-thread-context/node_modules");
  const store = path.join(root, "node_modules/.pnpm") + path.sep;
  const queue: Array<{ source: string; link: string }> = [];
  const copied = new Map<string, string>();
  const link = Effect.fn("link")(function* (target: string, file: string) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.symlink(path.relative(path.dirname(file), target), file);
  });
  for (const name of ["plugin-api", "contracts", "pr-review-plugin-api"]) {
    const from = path.join(root, "packages", name);
    const to = path.join(stage, "packages", name);
    yield* fs.makeDirectory(to, { recursive: true });
    yield* fs.copyFile(path.join(from, "package.json"), path.join(to, "package.json"));
    if (name === "pr-review-plugin-api") {
      yield* fs.copyFile(path.join(from, "index.d.ts"), path.join(to, "index.d.ts"));
      yield* fs.copyFile(path.join(from, "LICENSE"), path.join(to, "LICENSE"));
    } else {
      const files = yield* fs.readDirectory(path.join(from, "src"), { recursive: true });
      for (const file of files) {
        if (!/\.tsx?$/.test(file) || file.includes(".test.")) continue;
        const dest = path.join(to, "src", file);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copyFile(path.join(from, "src", file), dest);
      }
    }
    yield* link(to, path.join(modules, "@t3tools", name));
  }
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
    if (!source.startsWith(store))
      return yield* new ExportError({ message: "Expected an isolated pnpm install at " + source });
    const previous = copied.get(source);
    if (previous) {
      yield* link(previous, request.link);
      continue;
    }
    const pkg = path.join(stage, "store", String(copied.size), "package");
    copied.set(source, pkg);
    yield* fs.makeDirectory(pkg, { recursive: true });
    for (const file of yield* fs.readDirectory(source)) {
      if (file === "node_modules" || file === ".npmrc") continue;
      yield* fs.copy(path.join(source, file), path.join(pkg, file));
    }
    yield* link(pkg, request.link);
    const meta = yield* decodeManifest(yield* fs.readFileString(path.join(source, "package.json")));
    const peers = source.slice(0, source.lastIndexOf(path.sep + "node_modules" + path.sep));
    for (const name of Object.keys({
      ...meta.dependencies,
      ...meta.peerDependencies,
      ...meta.optionalDependencies,
    })) {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name))
        return yield* new ExportError({ message: "Invalid dependency " + name });
      const nested = path.join(source, "node_modules", name);
      const child = (yield* fs.exists(nested)) ? nested : path.join(peers, "node_modules", name);
      if (
        !(yield* fs.exists(child)) &&
        (meta.optionalDependencies?.[name] || !meta.dependencies?.[name])
      )
        continue;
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
                     export { ArtifactFiles, artifactSha256, pluginArtifactLock } from "./apps/server/src/plugins/artifactFiles.ts";`,
        },
        bundle: true,
        packages: "external",
        platform: "node",
        format: "esm",
        outfile: path.join(stage, "staging.mjs"),
      }),
    catch: (error) => new ExportError({ message: String(error) }),
  });
  yield* fs.copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
  yield* fs.writeFileString(
    path.join(stage, "feature-sdk.json"),
    yield* encodeDescriptor({
      format: 1,
      platform: yield* HostProcess.Platform,
      arch: yield* HostProcess.Architecture,
      ...featureHostCompatibility,
    }),
  );
  for (const name of yield* fs.readDirectory(stage, { recursive: true })) {
    const file = path.join(stage, name);
    if ((yield* fs.lstat(file)).type !== "SymbolicLink") continue;
    if (
      path.isAbsolute(yield* fs.readLink(file)) ||
      !(yield* fs.realPath(file)).startsWith(stage + path.sep)
    )
      return yield* new ExportError({ message: "SDK contains an external link at " + name });
  }
  yield* fs.rename(stage, destination);
}, Effect.scoped);

const command = Command.make(
  "export-feature-sdk",
  { output: Argument.String("output") },
  ({ output }) => exportFeatureSdk(output),
);
if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
