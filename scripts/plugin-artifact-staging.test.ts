import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, it } from "@effect/vitest";

import { ArtifactFiles } from "../apps/server/src/plugins/artifactFiles.ts";
import {
  preparePluginArtifacts,
  stageInstalledPluginStore,
  stageInstalledPluginWebArtifacts,
} from "./lib/plugin-artifact-staging.ts";

const release = {
  format: 29,
  pluginId: "example/nested",
  releaseId: "example-v1",
  ...featureHostCompatibility,
  operations: [{ localId: "inspect", version: "1", scope: "project", access: "read" }],
  contributions: [],
  artifacts: {
    node: { entry: "http://127.0.0.1:1/unavailable/mf-manifest.json", expose: "./feature" },
    web: { entry: "/unavailable/mf-manifest.json", expose: "./ui" },
  },
} satisfies FeaturePluginRelease;

const makeArtifacts = Effect.fn("test.makeArtifacts")(function* (childEntry: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const files = path.join(root, "files");
  const store = path.join(root, "store");
  const targets = {
    node: "node/mf-manifest.json",
    web: "web/mf-manifest.json",
    resources: "resources/release",
  };
  const manifest = (name: string, expose: string, remotes: unknown[] = []) =>
    JSON.stringify({
      name,
      metaData: {
        globalName: name,
        publicPath: "auto",
        remoteEntry: { name: "entry.js", path: "" },
      },
      exposes: [{ name: expose }],
      shared: [],
      remotes,
    });
  for (const [name, content] of [
    [
      targets.node,
      manifest("primary_node", "feature", [
        {
          federationContainerName: "nested_node",
          moduleName: "inner",
          entry: childEntry,
        },
      ]),
    ],
    ["node/entry.js", "node"],
    ["node/nested/mf-manifest.json", manifest("nested_node", "inner")],
    ["node/nested/entry.js", "nested"],
    [targets.web, manifest("primary_web", "ui")],
    ["web/entry.js", "web"],
    [`${targets.resources}/engine.mjs`, "engine"],
  ]) {
    const destination = path.join(files, name!);
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
    yield* fs.writeFileString(destination, content!);
  }
  return {
    root,
    input: {
      release,
      files,
      store,
      targets,
      platforms: ["darwin"],
      architectures: ["arm64"],
    } as const,
  };
});

it.live("stages verified remotes for the target CPU and rechecks cached web files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { root, input } = yield* makeArtifacts("./nested/mf-manifest.json");
    const host = yield* HostProcess.Architecture;
    const target = host === "arm64" ? "x64" : "arm64";
    const prepared = yield* Effect.promise(() =>
      preparePluginArtifacts({ ...input, architectures: [target] }),
    );
    const lock = prepared.lock.plugins[0]!;
    expect(prepared.release.artifacts.node.entry).toBe(release.artifacts.node.entry);
    expect(prepared.release.artifacts.web.entry).toBe(
      `/federation/installed/${lock.inventorySha256}/web/mf-manifest.json`,
    );
    const environment = {
      T3CODE_PLUGIN_ARTIFACT_STORE: input.store,
      T3CODE_PLUGIN_ARTIFACT_LOCK: canonicalArtifactJson(prepared.lock),
      T3CODE_FEATURE_PLUGINS: canonicalArtifactJson({
        format: 1,
        plugins: [{ enabled: true, release: prepared.release }],
      }),
    };
    const staged = path.join(root, "plugin-artifacts");
    const publicRoot = path.join(root, "public");
    yield* Effect.promise(() => stageInstalledPluginStore(staged, environment, "darwin", target));
    yield* Effect.promise(() =>
      stageInstalledPluginWebArtifacts(publicRoot, environment, "darwin", target),
    );
    yield* Effect.promise(() =>
      expect(
        stageInstalledPluginWebArtifacts(publicRoot, environment, "darwin", host),
      ).rejects.toThrow("Invalid feature inventory"),
    );
    const directory = path.join(publicRoot, "federation", "installed", lock.inventorySha256);
    const entry = path.join(directory, "web", "entry.js");
    const artifacts = new ArtifactFiles(staged, prepared.lock, "darwin", target);
    try {
      const { inventory } = yield* Effect.promise(() => artifacts.acquire(prepared.release));
      expect(inventory.files.map(({ path }) => path)).toContain("node/nested/entry.js");
      expect(
        yield* fs.readFileString(path.join(artifacts.resourceRoot(prepared.release), "engine.mjs")),
      ).toBe("engine");
      expect(yield* fs.readFileString(entry)).toBe("web");
      expect(yield* fs.exists(path.join(directory, "node"))).toBe(false);
      if (!(yield* HostProcess.isWindows)) {
        const installed = path.join(
          staged,
          "installed",
          lock.inventorySha256,
          "files",
          "node",
          "entry.js",
        );
        for (const mode of [0o755, 0o644, 0o4555, 0o666, 0o4444]) {
          yield* fs.chmod(installed, mode);
          yield* Effect.promise(() =>
            expect(artifacts.acquire(prepared.release)).rejects.toThrow(
              "Artifact file mode differs from inventory.",
            ),
          );
        }
        yield* fs.chmod(installed, 0o444);
        yield* Effect.promise(() => artifacts.acquire(prepared.release));
      }
      yield* fs.chmod(entry, 0o644);
      yield* Effect.promise(() =>
        expect(
          stageInstalledPluginWebArtifacts(publicRoot, environment, "darwin", target),
        ).rejects.toThrow("Artifact file mode differs from inventory."),
      );
    } finally {
      yield* Effect.promise(() => artifacts.close());
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["./missing/mf-manifest.json", "./../mf-manifest.json"])(
  "refuses to stage a nested manifest outside the inventory (%s)",
  (entry) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { input } = yield* makeArtifacts(entry);
      yield* Effect.promise(() =>
        expect(preparePluginArtifacts(input)).rejects.toThrow("federation manifest"),
      );
      expect(yield* fs.readDirectory(path.join(input.store, "installed"))).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
