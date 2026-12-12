import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  decodeFeaturePluginSelection,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import {
  featureResourceDirectory,
  type FeatureResourceDeclaration,
} from "@t3tools/plugin-api/feature-resources";
import type { FeatureProjectWorkerResource } from "@t3tools/plugin-api/feature-project-workers";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

class FeatureResourceStagingError extends Schema.TaggedError<
  FeatureResourceStagingError,
  { readonly brand: unique symbol }
>()("FeatureResourceStagingError", {
  reason: Schema.Literals(["selection", "missing-root", "target", "integrity"]),
  cause: Schema.Defect(),
}) {}

const decodeSelectionJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
type StagedResource = FeatureResourceDeclaration | FeatureProjectWorkerResource;

const selectResources = Effect.fn("stageSelectedFeatureResources.select")(function* (
  release: FeaturePluginRelease,
  platform: "linux" | "darwin" | "win32",
  architectures: ReadonlyArray<"x64" | "arm64">,
) {
  const resources: StagedResource[] = [...(release.resources ?? [])];
  for (const resource of resources) {
    if (
      !resource.platforms.includes(platform) ||
      architectures.some((architecture) => !resource.architectures.includes(architecture))
    )
      return yield* new FeatureResourceStagingError({ reason: "target", cause: undefined });
  }
  for (const worker of release.projectWorkers ?? []) {
    const declared = worker.resources ?? [];
    const ids = new Set(declared.map((resource) => resource.localId));
    for (const architecture of architectures) {
      for (const localId of ids) {
        const resource = declared.find(
          (entry) =>
            entry.localId === localId &&
            entry.platforms.includes(platform) &&
            entry.architectures.includes(architecture),
        );
        if (resource === undefined)
          return yield* new FeatureResourceStagingError({ reason: "target", cause: undefined });
        if (!resources.includes(resource)) resources.push(resource);
      }
    }
  }
  if (platform === "win32" && resources.some((resource) => resource.kind === "native-worker"))
    return yield* new FeatureResourceStagingError({ reason: "target", cause: undefined });
  const selected: StagedResource[] = [];
  for (const resource of resources) {
    const pathname = resource.path.toLowerCase();
    const collision = selected.find((previous) => {
      const other = previous.path.toLowerCase();
      return (
        pathname === other || pathname.startsWith(`${other}/`) || other.startsWith(`${pathname}/`)
      );
    });
    if (collision !== undefined) {
      // Different workers may share identical bytes, but a packaged path cannot
      // contain two target variants or depend on filesystem case sensitivity.
      if (
        resource.path === collision.path &&
        resource.kind === collision.kind &&
        resource.sha256 === collision.sha256 &&
        (resource.kind === "node-script" ||
          (collision.kind !== "node-script" && resource.size === collision.size))
      )
        continue;
      return yield* new FeatureResourceStagingError({ reason: "selection", cause: undefined });
    }
    selected.push(resource);
  }
  return selected;
});

export const stageSelectedFeatureResources = Effect.fn("stageSelectedFeatureResources")(function* (
  destination: string,
  platform: "linux" | "darwin" | "win32",
  architecture: "x64" | "arm64" | "universal",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const configured = yield* Config.all({
    selection: Config.String("T3CODE_FEATURE_PLUGINS").pipe(Config.option),
    root: Config.String("T3CODE_PLUGIN_RESOURCE_ROOT").pipe(Config.option),
    artifactStore: Config.String("T3CODE_PLUGIN_ARTIFACT_STORE").pipe(Config.option),
  });
  yield* fs.makeDirectory(destination, { recursive: true });
  if (Option.getOrUndefined(configured.artifactStore)?.trim()) return;
  const selectionText = Option.getOrUndefined(configured.selection)?.trim();
  if (!selectionText) return;
  const input = yield* decodeSelectionJson(selectionText).pipe(
    Effect.mapError((cause) => new FeatureResourceStagingError({ reason: "selection", cause })),
  );
  const selection = yield* Effect.try({
    try: () => decodeFeaturePluginSelection(input),
    catch: (cause) => new FeatureResourceStagingError({ reason: "selection", cause }),
  });
  const releases = selection.plugins.filter(
    ({ enabled, release }) =>
      enabled &&
      (release.resources !== undefined ||
        release.projectWorkers?.some((worker) => worker.resources !== undefined)),
  );
  if (releases.length === 0) return;
  const sourceRoot = Option.getOrUndefined(configured.root)?.trim();
  if (!sourceRoot)
    return yield* new FeatureResourceStagingError({ reason: "missing-root", cause: undefined });
  const root = yield* fs.realPath(sourceRoot);
  const confined = (parent: string, candidate: string) => {
    const relative = path.relative(parent, candidate);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  for (const { release } of releases) {
    const resources = yield* selectResources(
      release,
      platform,
      architecture === "universal" ? ["arm64", "x64"] : [architecture],
    );
    const directory = featureResourceDirectory(release.pluginId, release.releaseId);
    const releaseRoot = yield* fs.realPath(path.join(root, directory));
    if (!confined(root, releaseRoot)) {
      return yield* new FeatureResourceStagingError({ reason: "integrity", cause: undefined });
    }
    for (const resource of resources) {
      const source = yield* fs.realPath(path.join(releaseRoot, resource.path));
      if (!confined(releaseRoot, source)) {
        return yield* new FeatureResourceStagingError({ reason: "integrity", cause: undefined });
      }
      const verified = yield* Effect.gen(function* () {
        const file = yield* fs.open(source, { flag: "r" });
        const info = yield* file.stat;
        const maximum = resource.kind === "node-script" ? 65_536 : resource.size;
        if (
          info.type !== "File" ||
          info.size > BigInt(maximum) ||
          (resource.kind !== "node-script" &&
            (info.size !== BigInt(resource.size) || (info.mode & 0o6000) !== 0)) ||
          (resource.kind === "native-worker" && (info.mode & 0o111) !== 0o111)
        )
          return yield* new FeatureResourceStagingError({ reason: "integrity", cause: undefined });
        const bytes = new Uint8Array(Number(info.size));
        let offset = 0;
        while (true) {
          const chunk = yield* file.readAlloc(Math.min(65_536, bytes.length + 1 - offset));
          if (Option.isNone(chunk)) break;
          if (offset + chunk.value.length > bytes.length)
            return yield* new FeatureResourceStagingError({
              reason: "integrity",
              cause: undefined,
            });
          bytes.set(chunk.value, offset);
          offset += chunk.value.length;
        }
        if (
          offset !== bytes.length ||
          Hex.encode(yield* digest.digest(Digest.sha256, bytes)) !== resource.sha256
        )
          return yield* new FeatureResourceStagingError({ reason: "integrity", cause: undefined });
        return { bytes, mode: info.mode & 0o777 };
      }).pipe(Effect.scoped);
      const target = path.join(destination, directory, resource.path);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFile(target, verified.bytes, { mode: verified.mode });
      yield* fs.chmod(target, verified.mode);
    }
  }
}, Effect.provide(NodeCrypto.layerDigest));
