// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vitest evaluates the local-fixture guard before acquiring services.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  readPinnedCompanionVariant,
  verifyCompanionArtifact,
} from "@t3tools/plugin-api/feature-installation";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import { readFeatureInstallation } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";

import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import * as Resources from "./FeatureWorkerResources.ts";

// Test-only: a local TraceDecay companion distribution and its trusted manifest digest.
const testEnvironment = HostProcess.Environment.defaultValue();
const seed = testEnvironment.TRACEDECAY_TEST_COMPANION_DIR ?? "";
const seedPin = testEnvironment.TRACEDECAY_TEST_COMPANION_SHA256 ?? "";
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
      const variant = yield* readPinnedCompanionVariant(manifestBytes, seedPin);
      const inventoryPin = variant.inventorySha256;
      const scratch = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "worker-companion-" }),
      );
      const installer = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
        Effect.provide(FeaturePluginInstaller.layer(scratch)),
      );
      yield* installer.stage(seed, seedPin);
      expect(yield* readFeatureInstallation(scratch)).toBeUndefined();
      yield* installer.enable(seed, seedPin);
      const enabled = yield* readFeatureInstallation(scratch);
      const installed = path.join(scratch, "feature-artifacts", "installed", inventoryPin);
      const artifact = yield* verifyCompanionArtifact(installed, variant);
      const { release } = variant;
      expect(enabled?.selection.plugins).toEqual([
        {
          enabled: true,
          release: {
            ...release,
            artifacts: {
              ...release.artifacts,
              node: { ...release.artifacts.node, entry: artifact.targets.node },
            },
          },
        },
      ]);
      expect(enabled?.resourceRoots.get(variant.release.pluginId)).toBe(
        path.join(scratch, "feature-artifacts", "installed", inventoryPin, "files", "resources"),
      );
      const releasePath = featureResourceDirectory(release.pluginId, release.releaseId);
      expect(artifact.targets.resources).toBe("resources/" + releasePath);
      expect(artifact.resourceRoot).toBe(path.join(installed, "files", "resources"));
      const resourceRoot = artifact.resourceRoot;
      const declaration = release.projectWorkers?.[0];
      if (!resourceRoot || !declaration) return yield* Effect.die("Expected installed workers.");
      const addon = declaration.resources?.find((entry) => entry.path === "engine.node.gz");
      const expansion = addon?.gzip;
      if (!addon || !expansion) return yield* Effect.die("The pinned release has no gzip addon");
      expect(expansion.size).toBeGreaterThan(0);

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
        expect(info.size).toBe(BigInt(expansion.size));
        expect(info.mode & 0o777).toBe(0o400);
        expect(yield* fs.exists(path.join(path.dirname(staged), "engine.mjs"))).toBe(true);
        const stagedBytes = yield* fs.readFile(staged);
        expect(yield* digest.digestHex(Digest.sha256, stagedBytes)).toBe(expansion.sha256);
      }).pipe(Effect.scoped);

      const filename = path.join(resourceRoot, releasePath, addon.path);
      const bytes = yield* fs.readFile(filename);
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      yield* fs.chmod(filename, 0o600);
      yield* fs.writeFile(filename, bytes);
      expect((yield* host.prepare(release, declaration, resourceRoot).pipe(Effect.flip)).code).toBe(
        "integrity",
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
