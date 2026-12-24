import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import {
  companionHostTarget,
  FEATURE_COMPANION_MANIFEST,
} from "@t3tools/plugin-api/feature-installation";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { artifactSha256, preparePluginArtifacts } from "./plugin-artifact-staging.ts";

class CompanionBuildError extends Schema.TaggedError<CompanionBuildError>()("CompanionBuildError", {
  cause: Schema.Defect(),
}) {}

export const companionResources = (identity: {
  readonly pluginId: string;
  readonly releaseId: string;
}) => "resources/" + featureResourceDirectory(identity.pluginId, identity.releaseId);

/** Packages built files as a companion for this host and returns its manifest pin. */
export const writeCompanion = Effect.fn("PluginCompanion.write")(function* (input: {
  readonly release: FeaturePluginRelease;
  /** Holds one directory per target. */
  readonly files: string;
  readonly dist: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = yield* companionHostTarget;
  const { release, lock } = yield* Effect.tryPromise({
    try: () =>
      preparePluginArtifacts({
        release: input.release,
        files: input.files,
        store: path.join(input.dist, "plugin-artifacts"),
        platforms: [target.platform],
        architectures: [target.architecture],
        targets: {
          node: "node/mf-manifest.json",
          ...(input.release.artifacts.web && { web: "web/mf-manifest.json" }),
          resources: companionResources(input.release),
        },
      }),
    catch: (cause) => new CompanionBuildError({ cause }),
  });
  const manifest = canonicalArtifactJson({
    format: 1,
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    variants: [
      {
        platform: target.platform,
        ...(target.libc && { libc: target.libc }),
        architecture: target.architecture,
        minNapi: 8,
        release,
        inventorySha256: lock.plugins[0].inventorySha256,
      },
    ],
  });
  yield* fs.writeFileString(path.join(input.dist, FEATURE_COMPANION_MANIFEST), manifest);
  return artifactSha256(manifest);
});
