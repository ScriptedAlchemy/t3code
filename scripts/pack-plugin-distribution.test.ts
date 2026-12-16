import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { packPluginDistribution } from "./pack-plugin-distribution.ts";

const release = {
  format: 6,
  pluginId: "example/summary",
  releaseId: "v1",
  hostApiVersion: "1",
  effectVersion: effectPackageJson.version,
  reactVersion: "19.3.0",
  operations: [{ localId: "summary", version: "1", scope: "thread", access: "read" }],
  contributions: [],
  artifacts: { node: { entry: "https://example.test/node/mf-manifest.json", expose: "./feature" } },
} satisfies FeaturePluginRelease;

const sha256 = (text: string) =>
  Effect.promise(async () =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toHex(),
  );

const fixture = Effect.fn("fixture")(function* (descriptor: FeaturePluginRelease) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const files = path.join(root, "build");
  const output = path.join(root, "upload");
  const release = path.join(root, "release.json");
  yield* fs.writeFileString(release, JSON.stringify(descriptor));
  for (const target of Object.keys(descriptor.artifacts)) {
    yield* fs.makeDirectory(path.join(files, target), { recursive: true });
    yield* fs.writeFileString(
      path.join(files, target, "mf-manifest.json"),
      JSON.stringify({
        metaData: { publicPath: "auto", remoteEntry: { path: "", name: "entry.js" } },
      }),
    );
    yield* fs.writeFileString(
      path.join(files, target, "entry.js"),
      `throw new Error("${target} evaluated")`,
    );
  }
  const input = {
    release,
    files,
    output,
    platform: "darwin",
    arch: "arm64",
    libc: undefined,
    minNapi: 8,
  } as const;
  return { fs, path, root, input };
});

describe("packPluginDistribution", () => {
  it.effect("pins a Node-only release and publishes just the verified HTTP tree", () =>
    Effect.gen(function* () {
      const { fs, path, input } = yield* fixture(release);
      const { output } = input;
      const result = yield* packPluginDistribution(input);
      const artifacts = path.join(output, "plugin-artifacts");
      const installed = path.join(artifacts, "installed", result.inventorySha256);
      const manifest = yield* fs.readFileString(path.join(output, "federation-artifacts.json"));
      const inventory = yield* fs.readFileString(path.join(installed, "inventory.json"));
      const identity = { pluginId: release.pluginId, releaseId: release.releaseId };
      expect(result).toEqual({
        ...identity,
        manifest: path.join(output, "federation-artifacts.json"),
        sha256: yield* sha256(manifest),
        inventorySha256: yield* sha256(inventory),
      });
      expect(JSON.parse(manifest)).toEqual({
        format: 1,
        ...identity,
        variants: [
          {
            platform: "darwin",
            architecture: "arm64",
            minNapi: 8,
            release,
            inventorySha256: result.inventorySha256,
          },
        ],
      });
      expect(JSON.parse(inventory)).toMatchObject({
        ...identity,
        platforms: ["darwin"],
        architectures: ["arm64"],
        targets: { node: "node/mf-manifest.json" },
      });
      expect((yield* fs.readDirectory(output)).sort()).toEqual([
        "federation-artifacts.json",
        "plugin-artifacts",
      ]);
      expect(yield* fs.readDirectory(artifacts)).toEqual(["installed"]);
      expect(yield* fs.readFileString(path.join(installed, "files/node/entry.js"))).toBe(
        'throw new Error("node evaluated")',
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("checks resource bytes before publishing a Linux build and pins the web entry", () =>
    Effect.gen(function* () {
      const script = "export {}";
      const { fs, path, root, input } = yield* fixture({
        ...release,
        artifacts: {
          ...release.artifacts,
          web: { entry: "/federation/web/mf-manifest.json", expose: "./ui" },
        },
        resources: [
          {
            localId: "helper",
            kind: "node-script",
            path: "helper.js",
            sha256: yield* sha256(script),
            platforms: ["linux"],
            architectures: ["x64"],
            maxInputBytes: 1024,
            maxOutputBytes: 1024,
            timeoutMs: 1000,
          },
        ],
      });
      const target = { ...input, platform: "linux", arch: "x64", libc: "musl" } as const;
      const helper = path.join(input.files, "resources/helper.js");
      yield* fs.makeDirectory(path.dirname(helper));
      yield* fs.writeFileString(helper, "other bytes");
      yield* Effect.flip(packPluginDistribution(target));
      expect((yield* fs.readDirectory(root)).sort()).toEqual(["build", "release.json"]);
      yield* fs.writeFileString(helper, script);
      const { inventorySha256, manifest } = yield* packPluginDistribution(target);
      const installed = path.join(input.output, "plugin-artifacts/installed", inventorySha256);
      expect(JSON.parse(yield* fs.readFileString(manifest))).toMatchObject({
        variants: [
          {
            platform: "linux",
            architecture: "x64",
            libc: "musl",
            inventorySha256,
            release: {
              artifacts: {
                web: { entry: `/federation/installed/${inventorySha256}/web/mf-manifest.json` },
              },
            },
          },
        ],
      });
      expect(yield* fs.readFileString(path.join(installed, "files/resources/helper.js"))).toBe(
        script,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to write inside the build or replace an existing upload", () =>
    Effect.gen(function* () {
      const { fs, path, input } = yield* fixture(release);
      yield* Effect.flip(
        packPluginDistribution({ ...input, output: path.join(input.files, "nested/upload") }),
      );
      expect(yield* fs.readDirectory(input.files)).toEqual(["node"]);
      const { manifest, sha256: pin } = yield* packPluginDistribution(input);
      yield* fs.writeFileString(path.join(input.files, "node/entry.js"), "changed");
      yield* Effect.flip(packPluginDistribution(input));
      expect(yield* sha256(yield* fs.readFileString(manifest))).toBe(pin);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
