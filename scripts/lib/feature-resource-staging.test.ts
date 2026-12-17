import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  featureResourceDirectory,
  type FeatureResourceDeclaration,
} from "@t3tools/plugin-api/feature-resources";
import { indexRelease } from "@t3tools/plugin-index-progress/metadata";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import { stageSelectedFeatureResources } from "./feature-resource-staging.ts";

const source = 'process.stdout.write("null");';
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);
const prepare = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "feature-resource-stage-" });
  const root = path.join(temporary, "source");
  const destination = path.join(temporary, "destination");
  const original = indexRelease("http://127.0.0.1:3107/mf-manifest.json");
  const resource: FeatureResourceDeclaration = {
    ...original.resources![0]!,
    sha256: Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(source))),
  };
  const release: FeaturePluginRelease = { ...original, resources: [resource] };
  const directory = featureResourceDirectory(release.pluginId, release.releaseId);
  const releaseRoot = path.join(root, directory);
  const file = path.join(releaseRoot, resource.path);
  yield* fs.makeDirectory(releaseRoot, { recursive: true });
  yield* fs.writeFileString(file, source);
  return { root, destination, directory, releaseRoot, file, release, resource };
});

const selectionConfig = (
  plugins: ReadonlyArray<{ readonly enabled: boolean; readonly release: FeaturePluginRelease }>,
  root?: string,
) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        T3CODE_FEATURE_PLUGINS: JSON.stringify({ format: 1, plugins }),
        ...(root === undefined ? {} : { T3CODE_PLUGIN_RESOURCE_ROOT: root }),
      },
    }),
  );

describe("selected feature resource staging", () => {
  it.effect("copies only declared bytes from enabled selected releases", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* prepare;
      yield* fs.writeFileString(path.join(fixture.releaseRoot, "unlisted.mjs"), "unlisted");
      const disabled = { ...fixture.release, pluginId: "test/disabled", releaseId: "not-present" };
      yield* stageSelectedFeatureResources(fixture.destination, "linux", "x64").pipe(
        Effect.provide(
          selectionConfig(
            [
              { enabled: true, release: fixture.release },
              { enabled: false, release: disabled },
            ],
            fixture.root,
          ),
        ),
      );
      const staged = path.join(fixture.destination, fixture.directory);
      expect(yield* fs.readDirectory(staged)).toEqual([fixture.resource.path]);
      expect(yield* fs.readFileString(path.join(staged, fixture.resource.path))).toBe(source);
      expect(
        yield* fs.exists(
          path.join(
            fixture.destination,
            featureResourceDirectory(disabled.pluginId, disabled.releaseId),
          ),
        ),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("does not require a resource root when no resource release is enabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* prepare;
      yield* stageSelectedFeatureResources(fixture.destination, "linux", "x64").pipe(
        Effect.provide(selectionConfig([{ enabled: false, release: fixture.release }])),
      );
      expect(yield* fs.readDirectory(fixture.destination)).toEqual([]);
      const missing = yield* stageSelectedFeatureResources(
        fixture.destination,
        "linux",
        "x64",
      ).pipe(
        Effect.provide(selectionConfig([{ enabled: true, release: fixture.release }])),
        Effect.flip,
      );
      expect(missing).toMatchObject({
        _tag: "FeatureResourceStagingError",
        reason: "missing-root",
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("validates the packaging target including both universal architectures", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* prepare;
      for (const overrides of [
        { platforms: ["darwin"] as const },
        { architectures: ["arm64"] as const },
      ]) {
        const release: FeaturePluginRelease = {
          ...fixture.release,
          resources: [{ ...fixture.resource, ...overrides }],
        };
        const failure = yield* stageSelectedFeatureResources(
          fixture.destination,
          "linux",
          "x64",
        ).pipe(
          Effect.provide(selectionConfig([{ enabled: true, release }], fixture.root)),
          Effect.flip,
        );
        expect(failure).toMatchObject({ _tag: "FeatureResourceStagingError", reason: "target" });
      }
      const armOnly: FeaturePluginRelease = {
        ...fixture.release,
        resources: [{ ...fixture.resource, architectures: ["arm64"] as const }],
      };
      const universal = yield* stageSelectedFeatureResources(
        fixture.destination,
        "darwin",
        "universal",
      ).pipe(
        Effect.provide(selectionConfig([{ enabled: true, release: armOnly }], fixture.root)),
        Effect.flip,
      );
      expect(universal).toMatchObject({ _tag: "FeatureResourceStagingError", reason: "target" });
      yield* stageSelectedFeatureResources(fixture.destination, "darwin", "universal").pipe(
        Effect.provide(
          selectionConfig([{ enabled: true, release: fixture.release }], fixture.root),
        ),
      );
      const staged = path.join(fixture.destination, fixture.directory, fixture.resource.path);
      expect(yield* fs.readFileString(staged)).toBe(source);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect(
    "rejects escaping declarations and symlinks outside their immutable release directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* prepare;
        for (const resourcePath of ["../index.mjs", "/index.mjs", "nested//index.mjs"]) {
          const release: FeaturePluginRelease = {
            ...fixture.release,
            resources: [{ ...fixture.resource, path: resourcePath }],
          };
          const failure = yield* stageSelectedFeatureResources(
            fixture.destination,
            "linux",
            "x64",
          ).pipe(
            Effect.provide(selectionConfig([{ enabled: true, release }], fixture.root)),
            Effect.flip,
          );
          expect(failure).toMatchObject({
            _tag: "FeatureResourceStagingError",
            reason: "selection",
          });
        }
        const outside = path.join(fixture.root, "outside.mjs");
        yield* fs.writeFileString(outside, source);
        yield* fs.remove(fixture.file);
        yield* fs.symlink(outside, fixture.file);
        const failure = yield* stageSelectedFeatureResources(
          fixture.destination,
          "linux",
          "x64",
        ).pipe(
          Effect.provide(
            selectionConfig([{ enabled: true, release: fixture.release }], fixture.root),
          ),
          Effect.flip,
        );
        expect(failure).toMatchObject({ _tag: "FeatureResourceStagingError", reason: "integrity" });
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("rejects digest changes and oversized resource bytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* prepare;
      for (const changed of [source + "\n// changed", "x".repeat(65_537)]) {
        yield* fs.writeFileString(fixture.file, changed);
        const failure = yield* stageSelectedFeatureResources(
          fixture.destination,
          "linux",
          "x64",
        ).pipe(
          Effect.provide(
            selectionConfig([{ enabled: true, release: fixture.release }], fixture.root),
          ),
          Effect.flip,
        );
        expect(failure).toMatchObject({ _tag: "FeatureResourceStagingError", reason: "integrity" });
      }
      expect(yield* fs.readDirectory(fixture.destination)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect(
    "rejects duplicate, case-folded and file/directory conflicts before copying bytes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* prepare;
        for (const path of [
          fixture.resource.path,
          fixture.resource.path.toUpperCase(),
          `${fixture.resource.path}/nested.mjs`,
        ]) {
          const release: FeaturePluginRelease = {
            ...fixture.release,
            resources: [
              fixture.resource,
              {
                ...fixture.resource,
                localId: "conflict",
                path,
                sha256: "0".repeat(64),
              },
            ],
          };
          const failure = yield* stageSelectedFeatureResources(
            fixture.destination,
            "linux",
            "x64",
          ).pipe(
            Effect.provide(selectionConfig([{ enabled: true, release }], fixture.root)),
            Effect.flip,
          );
          expect(failure).toMatchObject({
            _tag: "FeatureResourceStagingError",
            reason: "selection",
          });
          expect(yield* fs.readDirectory(fixture.destination)).toEqual([]);
        }
      }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
