#!/usr/bin/env node

import * as NodeURL from "node:url";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { createRslib } from "@rslib/core";
import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import { FEATURE_COMPANION_MANIFEST } from "@t3tools/plugin-api/feature-installation";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import {
  featureHostCompatibility,
  featureNodeShareKeys,
  makeFeatureProducerShares,
} from "@t3tools/plugin-api/feature-sharing";

import * as Console from "effect/Console";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as EffectModules from "effect";

import {
  artifactSha256,
  preparePluginArtifacts,
} from "../../../scripts/lib/plugin-artifact-staging.ts";
import { identity, release as descriptor } from "../src/release.ts";

const encoder = new TextEncoder();
const resolve = (request: string) => NodeURL.fileURLToPath(import.meta.resolve(request));
class BuildError extends Schema.TaggedError<BuildError>()("PeekabooBuildError", {
  cause: Schema.Defect(),
}) {}
const buildError = (cause: unknown) => new BuildError({ cause });

const buildFeature = (root: string, output: string) =>
  Effect.tryPromise({
    catch: buildError,
    try: async () => {
      const rslib = await createRslib({
        cwd: root,
        config: {
          source: { entry: {} },
          lib: [
            {
              format: "mf",
              dts: false,
              output: {
                target: "node",
                minify: true,
                assetPrefix: "auto",
                distPath: { root: output },
                autoExternal: false,
              },
              tools: { rspack: { externalsType: "commonjs" } },
            },
          ],
          plugins: [
            pluginModuleFederation(
              {
                name: "t3_peekaboo_node",
                filename: "remoteEntry.js",
                exposes: { "./feature": "./src/server.ts" },
                experiments: { optimization: { target: "node", disableRemote: true } },
                dts: false,
                shared: makeFeatureProducerShares(featureNodeShareKeys, EffectModules, resolve),
              },
              { target: "node" },
            ),
          ],
        },
      });
      await rslib.build();
    },
  });

export const buildCompanion = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const architectures = ["arm64", "x64"] as const;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const dist = path.join(root, "dist");
  yield* fs.remove(dist, { recursive: true, force: true });
  yield* fs.makeDirectory(dist);
  const scratch = yield* fs.makeTempDirectoryScoped({ directory: dist });
  const targets = {
    node: "node/mf-manifest.json",
    resources: "resources/" + featureResourceDirectory(identity.pluginId, identity.releaseId),
  };
  yield* buildFeature(root, path.join(scratch, "node"));
  yield* fs.remove(path.join(scratch, "node/mf-stats.json"));
  const variants = yield* Effect.forEach(architectures, (architecture) =>
    Effect.gen(function* () {
      const { release, lock } = yield* Effect.tryPromise({
        try: () =>
          preparePluginArtifacts({
            release: { ...featureHostCompatibility, ...descriptor },
            files: scratch,
            store: path.join(dist, "plugin-artifacts"),
            platforms: ["darwin"],
            architectures: [architecture],
            targets,
          }),
        catch: buildError,
      });
      return {
        platform: "darwin",
        architecture,
        minNapi: 8,
        release,
        inventorySha256: lock.plugins[0].inventorySha256,
      };
    }),
  );
  const manifestBytes = encoder.encode(
    canonicalArtifactJson({
      format: 1,
      pluginId: identity.pluginId,
      releaseId: identity.releaseId,
      variants,
    }),
  );
  yield* fs.writeFile(path.join(dist, FEATURE_COMPANION_MANIFEST), manifestBytes);
  yield* Console.log(`Peekaboo companion at ${dist}`);
  yield* Console.log(`SHA-256 ${artifactSha256(manifestBytes)}`);
}).pipe(Effect.scoped);

if (import.meta.main) {
  buildCompanion.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
