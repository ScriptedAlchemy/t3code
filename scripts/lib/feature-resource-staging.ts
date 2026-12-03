import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { decodeFeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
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
    ({ enabled, release }) => enabled && release.resources !== undefined,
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
    const directory = featureResourceDirectory(release.pluginId, release.releaseId);
    const releaseRoot = yield* fs.realPath(path.join(root, directory));
    if (!confined(root, releaseRoot)) {
      return yield* new FeatureResourceStagingError({ reason: "integrity", cause: undefined });
    }
    for (const resource of release.resources ?? []) {
      const architectures = architecture === "universal" ? ["arm64", "x64"] : [architecture];
      if (
        !resource.platforms.includes(platform) ||
        architectures.some((value) => !resource.architectures.some((target) => target === value))
      ) {
        return yield* new FeatureResourceStagingError({ reason: "target", cause: undefined });
      }
      const source = yield* fs.realPath(path.join(releaseRoot, resource.path));
      if (!confined(releaseRoot, source)) {
        return yield* new FeatureResourceStagingError({ reason: "integrity", cause: undefined });
      }
      const info = yield* fs.stat(source);
      if (info.type !== "File" || info.size > 65_536n) {
        return yield* new FeatureResourceStagingError({ reason: "integrity", cause: undefined });
      }
      const bytes = yield* fs.readFile(source);
      if (
        bytes.byteLength > 65_536 ||
        Hex.encode(yield* digest.digest(Digest.sha256, bytes)) !== resource.sha256
      ) {
        return yield* new FeatureResourceStagingError({ reason: "integrity", cause: undefined });
      }
      const target = path.join(destination, directory, resource.path);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFile(target, bytes, { mode: info.mode & 0o777 });
    }
  }
}, Effect.provide(NodeCrypto.layerDigest));
