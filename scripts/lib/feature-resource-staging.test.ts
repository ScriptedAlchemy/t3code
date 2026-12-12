import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  FeatureProjectWorkerDeclaration,
  type FeatureProjectWorkerResource,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  featureResourceDirectory,
  type FeatureResourceDeclaration,
} from "@t3tools/plugin-api/feature-resources";
import { indexRelease } from "@t3tools/plugin-index-progress/metadata";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import { stageSelectedFeatureResources } from "./feature-resource-staging.ts";

const source = 'process.stdout.write("null");';
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);
const decodeWorker = Schema.decodeUnknownEffect(FeatureProjectWorkerDeclaration);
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

const prepareWorker = Effect.gen(function* () {
  const fixture = yield* prepare;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const files = [
    {
      localId: "watch",
      kind: "node-worker",
      path: "watch.mjs",
      text: source,
      architectures: ["x64", "arm64"],
    },
    {
      localId: "model",
      kind: "data",
      path: "model.bin",
      text: "m".repeat(70_000),
      architectures: ["x64", "arm64"],
    },
    {
      localId: "native",
      kind: "native-worker",
      path: "native/x64/worker",
      text: "native x64",
      architectures: ["x64"],
    },
    {
      localId: "native",
      kind: "native-worker",
      path: "native/arm64/worker",
      text: "native arm64",
      architectures: ["arm64"],
    },
  ] as const;
  const resources: FeatureProjectWorkerResource[] = [];
  for (const file of files) {
    const bytes = new TextEncoder().encode(file.text);
    const pathname = path.join(fixture.releaseRoot, file.path);
    yield* fs.makeDirectory(path.dirname(pathname), { recursive: true });
    yield* fs.writeFile(pathname, bytes);
    yield* fs.chmod(pathname, file.kind === "native-worker" ? 0o555 : 0o444);
    resources.push({
      localId: file.localId,
      kind: file.kind,
      path: file.path,
      sha256: Hex.encode(yield* digest.digest(Digest.sha256, bytes)),
      size: bytes.length,
      platforms: ["linux", "darwin", "win32"],
      architectures: file.architectures,
      maxInputBytes: 1024,
      maxFrameBytes: 1024,
    });
  }
  const worker = yield* decodeWorker({
    localId: "index",
    version: 1,
    resources,
  });
  const { resources: _helpers, ...base } = fixture.release;
  const release: FeaturePluginRelease = { ...base, format: 27, projectWorkers: [worker] };
  return { ...fixture, release, worker };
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
  it.effect(
    "stages worker-only bundles, target variants and shared bytes with native executable modes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const hostPlatform = yield* HostProcess.Platform;
        const fixture = yield* prepareWorker;
        const declared = fixture.worker.resources!;
        const portable = declared.filter((resource) => resource.kind !== "native-worker");
        const worker =
          hostPlatform === "win32"
            ? yield* decodeWorker({
                ...fixture.worker,
                resources: portable,
              })
            : fixture.worker;
        const release: FeaturePluginRelease = {
          ...fixture.release,
          projectWorkers: [worker, { ...worker, localId: "shared-index" }],
        };
        const config = selectionConfig([{ enabled: true, release }], fixture.root);
        yield* stageSelectedFeatureResources(fixture.destination, "linux", "x64").pipe(
          Effect.provide(config),
        );
        const staged = path.join(fixture.destination, fixture.directory);
        expect(yield* fs.readFileString(path.join(staged, "watch.mjs"))).toBe(source);
        expect((yield* fs.stat(path.join(staged, "model.bin"))).size).toBe(70_000n);
        expect(yield* fs.exists(path.join(staged, fixture.resource.path))).toBe(false);
        if (hostPlatform !== "win32") {
          expect(yield* fs.readFileString(path.join(staged, "native/x64/worker"))).toBe(
            "native x64",
          );
          expect((yield* fs.stat(path.join(staged, "native/x64/worker"))).mode & 0o111).toBe(0o111);
          expect(yield* fs.exists(path.join(staged, "native/arm64/worker"))).toBe(false);
          const universal = path.join(fixture.destination, "universal");
          yield* stageSelectedFeatureResources(universal, "darwin", "universal").pipe(
            Effect.provide(config),
          );
          expect(
            yield* fs.readFileString(
              path.join(universal, fixture.directory, "native/arm64/worker"),
            ),
          ).toBe("native arm64");
          expect(
            yield* fs.readFileString(path.join(universal, fixture.directory, "native/x64/worker")),
          ).toBe("native x64");
        }
        const missing = yield* stageSelectedFeatureResources(
          fixture.destination,
          "linux",
          "x64",
        ).pipe(Effect.provide(selectionConfig([{ enabled: true, release }])), Effect.flip);
        expect(missing).toMatchObject({ reason: "missing-root" });
        yield* stageSelectedFeatureResources(fixture.destination, "linux", "x64").pipe(
          Effect.provide(selectionConfig([{ enabled: false, release }])),
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("refuses missing worker variants and selected path collisions before copying", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* prepareWorker;
      const native = fixture.worker.resources!.find(
        (resource) => resource.path === "native/x64/worker",
      )!;
      const missing: FeaturePluginRelease = {
        ...fixture.release,
        projectWorkers: [{ ...fixture.worker, resources: [native] }],
      };
      const absentTarget = yield* stageSelectedFeatureResources(
        fixture.destination,
        "darwin",
        "universal",
      ).pipe(
        Effect.provide(selectionConfig([{ enabled: true, release: missing }], fixture.root)),
        Effect.flip,
      );
      expect(absentTarget).toMatchObject({ reason: "target" });
      const windowsNative = yield* stageSelectedFeatureResources(
        fixture.destination,
        "win32",
        "x64",
      ).pipe(
        Effect.provide(selectionConfig([{ enabled: true, release: missing }], fixture.root)),
        Effect.flip,
      );
      expect(windowsNative).toMatchObject({ reason: "target" });
      const node = fixture.worker.resources![0]!;
      for (const resourcePath of [node.path, node.path.toUpperCase(), `${node.path}/nested.bin`]) {
        const release: FeaturePluginRelease = {
          ...fixture.release,
          projectWorkers: [
            { ...fixture.worker, resources: [node] },
            {
              ...fixture.worker,
              localId: "conflict",
              resources: [{ ...node, path: resourcePath, sha256: "0".repeat(64) }],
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
        expect(failure).toMatchObject({ reason: "selection" });
      }
      const incompatibleUniversal: FeaturePluginRelease = {
        ...fixture.release,
        projectWorkers: [
          {
            ...fixture.worker,
            resources: [
              { ...node, architectures: ["x64"] },
              { ...node, architectures: ["arm64"], sha256: "0".repeat(64) },
            ],
          },
        ],
      };
      const collision = yield* stageSelectedFeatureResources(
        fixture.destination,
        "darwin",
        "universal",
      ).pipe(
        Effect.provide(
          selectionConfig([{ enabled: true, release: incompatibleUniversal }], fixture.root),
        ),
        Effect.flip,
      );
      expect(collision).toMatchObject({ reason: "selection" });
      expect(yield* fs.readDirectory(fixture.destination)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("checks exact worker sizes, digests and native executable modes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* prepareWorker;
      const node = fixture.worker.resources![0]!;
      for (const resource of [
        { ...node, size: node.size + 1 },
        { ...node, sha256: "0".repeat(64) },
      ]) {
        const release: FeaturePluginRelease = {
          ...fixture.release,
          projectWorkers: [{ ...fixture.worker, resources: [resource] }],
        };
        const failure = yield* stageSelectedFeatureResources(
          fixture.destination,
          "linux",
          "x64",
        ).pipe(
          Effect.provide(selectionConfig([{ enabled: true, release }], fixture.root)),
          Effect.flip,
        );
        expect(failure).toMatchObject({ reason: "integrity" });
      }
      if ((yield* HostProcess.Platform) !== "win32") {
        const native = fixture.worker.resources!.find(
          (resource) => resource.path === "native/x64/worker",
        )!;
        yield* fs.chmod(path.join(fixture.releaseRoot, native.path), 0o444);
        const release: FeaturePluginRelease = {
          ...fixture.release,
          projectWorkers: [{ ...fixture.worker, resources: [native] }],
        };
        const failure = yield* stageSelectedFeatureResources(
          fixture.destination,
          "linux",
          "x64",
        ).pipe(
          Effect.provide(selectionConfig([{ enabled: true, release }], fixture.root)),
          Effect.flip,
        );
        expect(failure).toMatchObject({ reason: "integrity" });
      }
      expect(yield* fs.readDirectory(fixture.destination)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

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
