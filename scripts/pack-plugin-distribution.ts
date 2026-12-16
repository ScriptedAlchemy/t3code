#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalArtifactJson, PluginArtifactInventory } from "@t3tools/plugin-api/artifacts";
import {
  decodeFeaturePluginSelection,
  FeaturePluginRelease,
  validateFeatureReleaseCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import { artifactSha256 } from "../apps/server/src/plugins/artifactFiles.ts";
import { preparePluginArtifacts } from "./lib/plugin-artifact-staging.ts";

const flags = {
  release: Flag.File("release", { mustExist: true }).pipe(
    Flag.withDescription("Feature plugin release JSON file."),
  ),
  files: Flag.Directory("files", { mustExist: true }).pipe(
    Flag.withDescription(
      "Build directory with node/mf-manifest.json, optional web/mf-manifest.json and resources/.",
    ),
  ),
  output: Flag.Directory("output").pipe(Flag.withDescription("New directory to upload.")),
  platform: Flag.Literals("platform", ["darwin", "linux", "win32", "portable"]),
  arch: Flag.Literals("arch", PluginArtifactInventory.fields.architectures.value.literals).pipe(
    Flag.withDefault(undefined),
    Flag.withDescription("Required for a platform-specific release."),
  ),
  libc: Flag.Literals("libc", ["glibc", "musl"]).pipe(
    Flag.withDescription("Required only for Linux."),
    Flag.withDefault(undefined),
  ),
  minNapi: Flag.Int("min-napi").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
    Flag.withDescription("Minimum Node-API version supported by this build."),
  ),
};

class PluginPackError extends Schema.TaggedError<
  PluginPackError,
  { readonly brand: unique symbol }
>()("PluginPackError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const decodeRelease = Schema.decodeEffect(Schema.fromJsonString(FeaturePluginRelease), {
  onExcessProperty: "error",
});
const decodeInventory = Schema.decodeEffect(Schema.fromJsonString(PluginArtifactInventory));
const manifestName = "federation-artifacts.json";

export const packPluginDistribution = Effect.fn("packPluginDistribution")(function* ({
  release: descriptor,
  files,
  output,
  platform,
  arch,
  libc,
  minNapi,
}: Command.Command.Config.Infer<typeof flags>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((platform === "portable") !== (arch === undefined))
    return yield* new PluginPackError({ message: "Specify --arch unless --platform is portable." });
  if ((platform === "linux") !== (libc !== undefined))
    return yield* new PluginPackError({ message: "Specify --libc for Linux only." });
  if (yield* fs.exists(output))
    return yield* new PluginPackError({ message: "Choose a new output directory." });
  const release = yield* decodeRelease(yield* fs.readFileString(descriptor));
  yield* Effect.try({
    try: () => {
      validateFeatureReleaseCompatibility(release, featureHostCompatibility);
      if (release.artifacts.web && release.reactVersion !== featureHostCompatibility.reactVersion)
        throw new Error("The plugin requires a different React version.");
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release }] });
    },
    catch: (cause) =>
      new PluginPackError({ message: "Invalid or incompatible feature release.", cause }),
  });
  const entries = yield* fs.readDirectory(files);
  if (entries.some((name) => name !== "resources" && !Object.hasOwn(release.artifacts, name)))
    return yield* new PluginPackError({
      message:
        "The build directory must contain only the release's node/, web/ and resources/ directories.",
    });

  if (
    platform === "portable" &&
    (entries.includes("resources") || release.resources?.length || release.projectWorkers?.length)
  )
    return yield* new PluginPackError({
      message: "Portable releases must have no workers or resources.",
    });
  const platforms =
    platform === "portable"
      ? PluginArtifactInventory.fields.platforms.value.literals
      : ([platform] as const);
  const architectures =
    arch === undefined
      ? PluginArtifactInventory.fields.architectures.value.literals
      : ([arch] as const);
  const parent = path.dirname(path.resolve(output));
  let ancestor = parent;
  while (ancestor !== path.dirname(ancestor) && !(yield* fs.exists(ancestor)))
    ancestor = path.dirname(ancestor);
  const source = yield* fs.realPath(files);
  const destination = yield* fs.realPath(ancestor);
  if (destination === source || destination.startsWith(source + path.sep))
    return yield* new PluginPackError({ message: "Choose an output directory outside --files." });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: destination,
    prefix: ".plugin-pack-",
  });
  const store = path.join(temporary, "store");
  const prepared = yield* Effect.tryPromise({
    try: () =>
      preparePluginArtifacts({
        release,
        files,
        store,
        platforms,
        architectures,
        targets: {
          node: "node/mf-manifest.json",
          ...(release.artifacts.web && { web: "web/mf-manifest.json" }),
          ...(entries.includes("resources") && { resources: "resources" }),
        },
      }),
    catch: (cause) =>
      new PluginPackError({ message: "Failed to prepare plugin artifacts.", cause }),
  }).pipe(Effect.uninterruptible);
  const { pluginId, releaseId, inventorySha256 } = prepared.lock.plugins[0]!;
  const installed = path.join(store, "installed");
  const resources = [
    ...(release.resources ?? []),
    ...(release.projectWorkers ?? []).flatMap((worker) => worker.resources ?? []),
  ];
  if (resources.length) {
    const inventory = yield* decodeInventory(
      yield* fs.readFileString(path.join(installed, inventorySha256, "inventory.json")),
    );
    const byPath = new Map(inventory.files.map((file) => [file.path, file]));
    for (const resource of resources) {
      const file = byPath.get(`resources/${resource.path}`);
      if (
        (platform === "win32" && resource.kind === "native-worker") ||
        !resource.platforms.includes(platforms[0]) ||
        !resource.architectures.includes(architectures[0]) ||
        file?.sha256 !== resource.sha256 ||
        (resource.kind === "node-script"
          ? file.size > 65_536
          : resource.platforms.length !== 1 ||
            resource.architectures.length !== 1 ||
            file.size !== resource.size) ||
        (resource.kind === "native-worker" && file.mode !== 0o555)
      )
        return yield* new PluginPackError({
          message: `Resource ${resource.path} does not match the release for this target.`,
        });
    }
  }
  const manifest = canonicalArtifactJson({
    format: 1,
    pluginId,
    releaseId,
    variants: platforms.flatMap((os) =>
      architectures.flatMap((architecture) =>
        (os === "linux" && platform === "portable" ? ["glibc", "musl"] : [libc]).map((abi) => ({
          platform: os,
          architecture,
          libc: abi,
          minNapi,
          release: prepared.release,
          inventorySha256,
        })),
      ),
    ),
  });
  const upload = path.join(temporary, "upload");
  const artifacts = path.join(upload, "plugin-artifacts");
  yield* fs.makeDirectory(artifacts, { recursive: true });
  yield* fs.rename(installed, path.join(artifacts, "installed"));
  yield* fs.writeFileString(path.join(upload, manifestName), manifest);
  yield* fs.makeDirectory(parent, { recursive: true });
  yield* fs.rename(upload, output);
  return {
    pluginId,
    releaseId,
    inventorySha256,
    manifest: path.join(output, manifestName),
    sha256: artifactSha256(manifest),
  };
}, Effect.scoped);

const command = Command.make("pack-plugin-distribution", flags, (input) =>
  packPluginDistribution(input).pipe(
    Effect.flatMap((result) => Console.log(canonicalArtifactJson(result))),
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
