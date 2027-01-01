import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import { NodeApiVersion } from "@t3tools/plugin-api/feature-installation";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";

// Windows file opens cannot use the no-follow flag selected by a simulated Unix host.
export const companionPlatform =
  HostProcess.Platform.defaultValue() === "win32" ? "win32" : "darwin";

const encoder = new TextEncoder();
const manifest = (expose: string) =>
  JSON.stringify({
    metaData: { publicPath: "auto", remoteEntry: { name: "remoteEntry.js", path: "" } },
    shared: [],
    exposes: [{ name: expose }],
    remotes: [],
  });

export const writeCompanion = Effect.fn("test.writeCompanion")(function* (
  root: string,
  options: {
    readonly pluginId?: string;
    readonly nativeWorker?: boolean;
    readonly executableWorker?: boolean;
    readonly releaseId?: string;
    readonly hosted?: boolean;
    /** A release without workers that declares native input through its one preview. */
    readonly nativeInput?: boolean;
    readonly incompatible?: boolean;
    readonly invalidExpansion?: boolean;
    readonly conflictingPath?: string;
    readonly nodeOnly?: boolean;
    readonly modelEvaluation?: FeaturePluginRelease["modelEvaluation"];
    readonly codeQuery?: boolean;
    readonly resourceTarget?: string;
    readonly providedServices?: FeaturePluginRelease["providedServices"];
    readonly finalizations?: Pick<FeaturePluginRelease, "domains" | "finalizations">;
  } = {},
) {
  const releaseId = options.releaseId ?? "companion-v1";
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  const pluginId = options.pluginId ?? "example/companion";
  const plain = options.hosted === true || options.nativeInput === true;
  const resources =
    options.resourceTarget ??
    (plain ? "resources/release" : "resources/" + featureResourceDirectory(pluginId, releaseId));
  const contents = new Map<string, Uint8Array>([
    ["node/mf-manifest.json", encoder.encode(manifest("feature"))],
    ["node/remoteEntry.js", encoder.encode("module.exports = {};")],
  ]);
  if (options.invalidExpansion) {
    const gzip = new Blob([encoder.encode("compiled addon")])
      .stream()
      .pipeThrough(new CompressionStream("gzip"));
    contents.set(
      resources + "/data.gz",
      new Uint8Array(yield* Effect.promise(() => new Response(gzip).arrayBuffer())),
    );
  }
  if (!options.nodeOnly) {
    contents.set("web/mf-manifest.json", encoder.encode(manifest("ui")));
    contents.set("web/remoteEntry.js", encoder.encode("self.ui = {};"));
  }
  contents.set(`${resources}/engine.mjs`, encoder.encode("export {};"));
  const files = [];
  for (const [file, bytes] of contents) {
    const mode = options.executableWorker && file.endsWith("/engine.mjs") ? 0o555 : 0o444;
    files.push({ path: file, sha256: yield* sha(bytes), size: bytes.length, mode });
  }
  // Hash the conflicting inventory without asking the host filesystem to create the conflict.
  if (options.conflictingPath) {
    files.push({
      ...files.find((file) => file.path === "node/remoteEntry.js")!,
      path: options.conflictingPath,
    });
  }
  const inventoryBytes = encoder.encode(
    canonicalizeJson({
      format: 1,
      pluginId,
      releaseId,
      platforms: [companionPlatform],
      architectures: ["arm64"],
      targets: {
        node: "node/mf-manifest.json",
        ...(!options.nodeOnly && { web: "web/mf-manifest.json" }),
        resources,
      },
      files,
    }),
  );
  const inventorySha256 = yield* sha(inventoryBytes);
  const engine = files.find((file) => file.path.endsWith("engine.mjs"))!;
  const data = files.find((file) => file.path.endsWith("/data.gz"));
  const release = {
    format: options.hosted ? 1 : 29,
    pluginId,
    releaseId,
    hostApiVersion: options.incompatible ? "unavailable" : FEATURE_PLUGIN_API_VERSION,
    effectVersion: featureHostCompatibility.effectVersion,
    reactVersion: options.nodeOnly ? "unused" : featureHostCompatibility.reactVersion,
    operations: [
      {
        localId: "project-map",
        version: "1",
        scope: plain ? "thread" : "project",
        access: "read",
      },
      ...(options.codeQuery
        ? [{ localId: "code-query", version: "1", scope: "thread", access: "read" }]
        : []),
    ],
    ...(options.codeQuery && {
      tools: [
        {
          localId: "code-query",
          title: "Query code",
          description: "Query code.",
          access: "read",
          operationId: "code-query",
        },
      ],
    }),
    ...(options.nativeInput && {
      previews: [{ localId: "window", version: "1", title: "Mac Windows" }],
      nativeInput: { preview: "window", stop: "project-map" },
    }),
    contributions: options.hosted ? [{ kind: "toolbar", localId: "tools", order: 0 }] : [],
    artifacts: {
      node: { entry: "http://127.0.0.1:1/unavailable/mf-manifest.json", expose: "./feature" },
      ...(!options.nodeOnly && {
        web: {
          entry: `/federation/installed/${inventorySha256}/web/mf-manifest.json`,
          expose: "./ui",
        },
      }),
    },
    ...(options.providedServices && { providedServices: options.providedServices }),
    ...(options.modelEvaluation && { modelEvaluation: options.modelEvaluation }),
    ...options.finalizations,
    ...(!plain &&
      !options.finalizations && {
        projectWorkers: [
          {
            localId: "project",
            version: 1,
            resources: [
              {
                localId: "engine",
                kind: options.nativeWorker ? "native-worker" : "node-worker",
                path: "engine.mjs",
                sha256: engine.sha256,
                size: engine.size,
                platforms: [companionPlatform],
                architectures: ["arm64"],
                maxInputBytes: 1024,
                maxFrameBytes: 1024,
              },
              ...(data
                ? [
                    {
                      localId: "data",
                      kind: "data",
                      path: "data.gz",
                      sha256: data.sha256,
                      size: data.size,
                      gzip: { size: "compiled addon".length, sha256: "f".repeat(64) },
                      platforms: [companionPlatform],
                      architectures: ["arm64"],
                      maxInputBytes: 1024,
                      maxFrameBytes: 1024,
                    },
                  ]
                : []),
            ],
          },
        ],
      }),
  };
  const artifact = path.join(root, "plugin-artifacts", "installed", inventorySha256);
  for (const [file, bytes] of contents) {
    yield* fs.makeDirectory(path.dirname(path.join(artifact, "files", file)), { recursive: true });
    yield* fs.writeFile(path.join(artifact, "files", file), bytes);
  }
  yield* fs.writeFile(path.join(artifact, "inventory.json"), inventoryBytes);
  const manifestBytes = encoder.encode(
    canonicalizeJson({
      format: 1,
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      variants: [
        {
          platform: companionPlatform,
          architecture: "arm64",
          minNapi: 8,
          release,
          inventorySha256,
        },
      ],
    }),
  );
  yield* fs.writeFile(path.join(root, "federation-artifacts.json"), manifestBytes);
  return {
    pin: yield* sha(manifestBytes),
    inventorySha256,
    artifact,
    pluginId,
    releaseId,
    resources,
  };
});

export const onCompanionHost = <A, E, R>(effect: Effect.Effect<A, E, R>, napi = 10) =>
  effect.pipe(
    Effect.provideService(HostProcess.Platform, companionPlatform),
    Effect.provideService(HostProcess.Architecture, "arm64"),
    Effect.provideService(NodeApiVersion, napi),
  );

export const installer = (stateDir: string, napi = 10) =>
  onCompanionHost(
    FeaturePluginInstaller.FeaturePluginInstaller.pipe(
      Effect.provide(FeaturePluginInstaller.layer(stateDir)),
    ),
    napi,
  );
