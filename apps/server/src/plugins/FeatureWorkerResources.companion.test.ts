// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vitest evaluates the local-fixture guard before acquiring services.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { verifyCompanionPin } from "@t3tools/plugin-api/feature-installation";
import { FeatureProjectWorkerDeclaration } from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import * as Resources from "./FeatureWorkerResources.ts";

// Test-only: a local TraceDecay companion distribution and its trusted manifest digest.
const testEnvironment = HostProcess.Environment.defaultValue();
const seed = testEnvironment.TRACEDECAY_TEST_COMPANION_DIR ?? "";
const seedPin = testEnvironment.TRACEDECAY_TEST_COMPANION_SHA256 ?? "";
const inventoryPin = "18d8f5de5a76c9c220ae3b345e553d048efb5418b56f0a97117b11c01944237a";
const decodeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      variants: Schema.TupleWithRest(
        Schema.Tuple([
          Schema.Struct({
            inventorySha256: Schema.String,
            release: Schema.Struct({
              pluginId: Schema.String,
              releaseId: Schema.String,
              hostApiVersion: Schema.String,
              projectWorkers: Schema.NonEmptyArray(FeatureProjectWorkerDeclaration),
            }),
          }),
        ]),
        [Schema.Unknown],
      ),
    }),
  ),
);
const decodeInventory = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      targets: Schema.Struct({ resources: Schema.String }),
    }),
  ),
);
const services = Resources.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
);

// Runs only with a pinned macOS arm64 companion supplied through the test environment.
describe.skipIf(
  HostProcess.Platform.defaultValue() !== "darwin" ||
    HostProcess.Architecture.defaultValue() !== "arm64" ||
    seed === "" ||
    seedPin === "" ||
    !NodeFS.existsSync(seed),
)("TraceDecay v36 companion resource staging", () => {
  it.live("stages the full verified native addon and refuses a single-byte corruption", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const host = yield* Resources.FeatureWorkerResources;
      const manifestBytes = yield* fs.readFile(path.join(seed, "federation-artifacts.json"));
      yield* verifyCompanionPin(manifestBytes, seedPin);
      const {
        variants: [variant],
      } = yield* decodeManifest(new TextDecoder().decode(manifestBytes));
      expect(variant.inventorySha256).toBe(inventoryPin);
      const installed = path.join(seed, "plugin-artifacts", "installed", inventoryPin);
      const inventoryBytes = yield* fs.readFile(path.join(installed, "inventory.json"));
      expect(yield* digest.digestHex(Digest.sha256, inventoryBytes)).toBe(inventoryPin);
      const inventory = yield* decodeInventory(new TextDecoder().decode(inventoryBytes));
      const { release } = variant;
      const releasePath = featureResourceDirectory(release.pluginId, release.releaseId);
      expect(inventory.targets.resources).toBe("resources/" + releasePath);
      const resourceRoot = path.join(installed, "files", "resources");
      const [declaration] = release.projectWorkers;
      const addon = declaration.resources?.find((entry) => entry.path === "engine.node.gz");
      const expansion = addon?.gzip;
      if (!addon || !expansion) return yield* Effect.die("The pinned release has no gzip addon");
      expect(expansion.size).toBe(144_222_704);

      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "worker-companion-" });
      yield* Effect.gen(function* () {
        const prepared = yield* host.prepare(release, declaration, resourceRoot);
        const scope = yield* Effect.scope;
        const bound = prepared.bind(
          {
            project: {
              environmentId: EnvironmentId.make("fixture"),
              projectId: ProjectId.make("companion"),
              title: "TraceDecay companion",
              workspaceRoot: scratch,
              archived: false,
              repositories: [],
            },
            workerId: "companion",
            generation: "fixture",
            cache: { directory: scratch, revision: "fixture", retention: "derived" },
            worktrees: () => Effect.succeed({ items: [], complete: true }),
          },
          () => true,
          scope,
        );
        const staged = yield* bound.dataPath(addon.localId);
        const info = yield* fs.stat(staged);
        expect(path.basename(staged)).toBe("engine.node");
        expect(info.size).toBe(144_222_704n);
        expect(info.mode & 0o777).toBe(0o400);
        expect(yield* fs.exists(path.join(path.dirname(staged), "engine.mjs"))).toBe(true);
        const stagedBytes = yield* fs.readFile(staged);
        expect(yield* digest.digestHex(Digest.sha256, stagedBytes)).toBe(expansion.sha256);
      }).pipe(Effect.scoped);

      const source = path.join(installed, "files", inventory.targets.resources);
      const corrupt = path.join(scratch, releasePath);
      yield* fs.makeDirectory(corrupt, { recursive: true });
      yield* fs.copyFile(path.join(source, "engine.mjs"), path.join(corrupt, "engine.mjs"));
      const bytes = yield* fs.readFile(path.join(source, addon.path));
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      yield* fs.writeFile(path.join(corrupt, addon.path), bytes);
      expect((yield* host.prepare(release, declaration, scratch).pipe(Effect.flip)).code).toBe(
        "integrity",
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
