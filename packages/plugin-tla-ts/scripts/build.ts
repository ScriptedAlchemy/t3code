#!/usr/bin/env node

import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { createRslib } from "@rslib/core";
import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import {
  companionHostTarget,
  FEATURE_COMPANION_MANIFEST,
} from "@t3tools/plugin-api/feature-installation";
import type {
  FeatureProjectWorkerDeclaration,
  FeatureProjectWorkerResource,
} from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import {
  featureNodeShareKeys,
  makeFeatureProducerShares,
} from "@t3tools/plugin-api/feature-sharing";
import { build } from "esbuild";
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
import { identity, WORKER_ID, WORKER_RESOURCE_ID } from "../src/operation.ts";
import { tlaRelease } from "../src/release.ts";

const encoder = new TextEncoder();
const resolve = (request: string) => NodeURL.fileURLToPath(import.meta.resolve(request));
const WORKER_FILE = "dist/worker.mjs";
class BuildError extends Schema.TaggedError<BuildError>()("TlaBuildError", {
  cause: Schema.Defect(),
}) {}
const buildError = (cause: unknown) => new BuildError({ cause });

const bundleWorker = (outdir: string) =>
  Effect.tryPromise({
    catch: buildError,
    try: () => {
      const typescript = NodeModule.createRequire(import.meta.resolve("tla")).resolve(
        "@typescript/typescript6",
      );
      return build({
        entryPoints: ["worker", "thread"].map((name) =>
          NodeURL.fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url)),
        ),
        bundle: true,
        platform: "node",
        format: "esm",
        minify: true,
        target: "node22",
        outdir,
        outExtension: { ".js": ".mjs" },
        logLevel: "warning",
        external: ["bun:jsc"],
        banner: {
          js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url), __filename = import.meta.filename, __dirname = import.meta.dirname;',
        },
        plugins: [
          {
            name: "tla-typescript",
            setup: (bundle) =>
              bundle.onResolve({ filter: /\/_typescript\.js$/ }, () => ({ path: typescript })),
          },
        ],
      });
    },
  });

const buildFeature = (root: string, output: string, worker: FeatureProjectWorkerDeclaration) =>
  Effect.tryPromise({
    catch: buildError,
    try: async () => {
      const rslib = await createRslib({
        cwd: root,
        config: {
          source: {
            entry: {},
            define: { __TLA_TS_PROJECT_WORKER__: canonicalArtifactJson(worker) },
          },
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
                name: "t3_tla_ts_node",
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
  const target = yield* companionHostTarget;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const dist = path.join(root, "dist");
  yield* fs.remove(dist, { recursive: true, force: true });
  yield* fs.makeDirectory(dist);
  const scratch = yield* fs.makeTempDirectoryScoped({ directory: dist });
  const targets = {
    node: "node/mf-manifest.json",
    resources: "resources/" + featureResourceDirectory(identity.pluginId, identity.releaseId),
  };
  const resources = path.join(scratch, targets.resources);
  const tla = path.dirname(
    path.dirname(yield* path.fromFileUrl(new URL(import.meta.resolve("tla")))),
  );
  yield* bundleWorker(path.join(resources, "dist"));
  for (const file of ["js-tla-runtime.json", "js-tla-runtime.streams"]) {
    yield* fs.copyFile(path.join(tla, "dist", file), path.join(resources, "dist", file));
  }
  yield* fs.copy(path.join(tla, "ecmascript"), path.join(resources, "ecmascript"));

  const resource = Effect.fn("TlaBuild.resource")(function* (file: string, localId: string) {
    const bytes = yield* fs.readFile(path.join(resources, file));
    return {
      localId,
      path: file.split(path.sep).join("/"),
      sha256: artifactSha256(bytes),
      size: bytes.length,
      platforms: [target.platform] as const,
      architectures: [target.architecture] as const,
      maxInputBytes: 8_192,
      maxFrameBytes: 65_536,
    };
  });
  const data: FeatureProjectWorkerResource[] = [];
  for (const file of (yield* fs.readDirectory(resources, { recursive: true })).toSorted()) {
    if (
      file.split(path.sep).join("/") === WORKER_FILE ||
      (yield* fs.stat(path.join(resources, file))).type !== "File"
    )
      continue;
    data.push({ ...(yield* resource(file, `data-${data.length + 1}`)), kind: "data" });
  }
  const runner = yield* resource(WORKER_FILE, WORKER_RESOURCE_ID);
  const declared = [
    { ...runner, kind: "node-worker", protocol: "query-v1" },
    ...data,
  ] satisfies FeatureProjectWorkerDeclaration["resources"];
  const worker = { localId: WORKER_ID, version: 1, resources: declared } as const;
  yield* buildFeature(root, path.join(scratch, "node"), worker);
  yield* fs.remove(path.join(scratch, "node/mf-stats.json"));
  const { release, lock } = yield* Effect.tryPromise({
    try: () =>
      preparePluginArtifacts({
        release: tlaRelease(worker, targets.node),
        files: scratch,
        store: path.join(dist, "plugin-artifacts"),
        platforms: [target.platform],
        architectures: [target.architecture],
        targets,
      }),
    catch: buildError,
  });
  const manifestBytes = encoder.encode(
    canonicalArtifactJson({
      format: 1,
      pluginId: identity.pluginId,
      releaseId: identity.releaseId,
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
    }),
  );
  yield* fs.writeFile(path.join(dist, FEATURE_COMPANION_MANIFEST), manifestBytes);
  yield* Console.log(`TLA-ts companion at ${dist}`);
  yield* Console.log(`SHA-256 ${artifactSha256(manifestBytes)}`);
}).pipe(Effect.scoped);

if (import.meta.main) {
  buildCompanion.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
