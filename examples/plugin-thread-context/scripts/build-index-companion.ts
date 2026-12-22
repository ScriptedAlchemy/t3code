#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import {
  companionHostTarget,
  FEATURE_COMPANION_MANIFEST,
} from "@t3tools/plugin-api/feature-installation";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  artifactSha256,
  preparePluginArtifacts,
} from "../../../scripts/lib/plugin-artifact-staging.ts";
import { indexHelper, indexIdentity, indexRelease } from "../src/indexMetadata.ts";

class IndexBuildError extends Schema.TaggedError<IndexBuildError>()("IndexBuildError", {
  cause: Schema.Defect(),
}) {}

const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const target = yield* companionHostTarget;
  const files = path.join(root, "dist/index");
  const dist = path.join(root, "dist/index-companion");
  const targets = {
    node: "node/mf-manifest.json",
    web: "web/mf-manifest.json",
    resources:
      "resources/" + featureResourceDirectory(indexIdentity.pluginId, indexIdentity.releaseId),
  };
  const directory = path.join(files, targets.resources);
  yield* fs.remove(path.join(files, "resources"), { recursive: true, force: true });
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.copyFile(
    path.join(root, "resources", indexHelper.path),
    path.join(directory, indexHelper.path),
  );
  yield* fs.remove(dist, { recursive: true, force: true });
  const { release, lock } = yield* Effect.tryPromise({
    try: () =>
      preparePluginArtifacts({
        release: indexRelease(targets.node),
        files,
        store: path.join(dist, "plugin-artifacts"),
        platforms: [target.platform],
        architectures: [target.architecture],
        targets,
      }),
    catch: (cause) => new IndexBuildError({ cause }),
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
  yield* fs.writeFileString(path.join(dist, FEATURE_COMPANION_MANIFEST), manifest);
  yield* Console.log(`Index companion at ${dist}. SHA-256 ${artifactSha256(manifest)}`);
});
if (import.meta.main) build.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
