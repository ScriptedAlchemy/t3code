import {
  prepareArtifactSelection,
  readArtifactSelection,
} from "@t3tools/plugin-api/artifact-selection";
import {
  canonicalArtifactJson,
  PluginArtifactInventory,
  PluginArtifactLock,
  validatePluginArtifactInventory,
} from "@t3tools/plugin-api/artifacts";
import {
  FEATURE_PLUGIN_API_VERSION,
  FeaturePluginRelease,
  validateFeatureReleaseCompatibility,
} from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { acquireServiceSelectionLock } from "../../apps/server/src/cloud/serviceSelectionLock.ts";
import { ArtifactFiles } from "../../apps/server/src/plugins/artifactFiles.ts";
import { artifactSha256, pluginArtifactLock } from "./plugin-artifact-staging.ts";

const Digest = PluginArtifactLock.fields.plugins.value.fields.inventorySha256;
const isDigest = Schema.is(Digest);
const variantFields = {
  architecture: Schema.Literals(["arm64", "x64"]),
  minNapi: Schema.Int.check(Schema.isGreaterThan(0)),
  release: FeaturePluginRelease,
  inventorySha256: Digest,
};
const Variant = Schema.Union([
  Schema.Struct({ platform: Schema.Literal("darwin"), ...variantFields }),
  Schema.Struct({
    platform: Schema.Literal("linux"),
    libc: Schema.Literals(["glibc", "musl"]),
    ...variantFields,
  }),
]);
const Manifest = Schema.Struct({
  format: Schema.Literal(1),
  pluginId: FeaturePluginRelease.fields.pluginId,
  releaseId: FeaturePluginRelease.fields.releaseId,
  variants: Schema.NonEmptyArray(Variant),
});
const manifestName = "federation-artifacts.json";
const metadataLimit = 8_388_608;
const decodeManifest = Schema.decodeSync(Schema.fromJsonString(Manifest), {
  onExcessProperty: "error",
});
const decodeInventory = Schema.decodeSync(Schema.fromJsonString(PluginArtifactInventory), {
  onExcessProperty: "error",
});

export class PluginDistributionError extends Schema.TaggedError<
  PluginDistributionError,
  { readonly brand: unique symbol }
>()("PluginDistributionError", {
  reason: Schema.Literals(["invalid", "unsupported", "unavailable", "conflict"]),
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const invalid = (message: string, cause?: unknown) =>
  new PluginDistributionError({ reason: "invalid", message, cause });

const download = Effect.fn("PluginDistribution.download")(
  function* (url: URL, limit: number) {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* client.get(url, { headers: { "accept-encoding": "identity" } });
    if (response.status !== 200)
      return yield* new PluginDistributionError({
        reason: "unavailable",
        message: `Artifact request returned HTTP ${response.status} for ${url.pathname}.`,
      });
    const encoding = response.headers["content-encoding"];
    if ((encoding && encoding !== "identity") || Number(response.headers["content-length"]) > limit)
      return yield* invalid(`Invalid artifact response for ${url.pathname}.`);
    const bytes = new Uint8Array(limit);
    let length = 0;
    yield* Stream.runForEach(response.stream, (chunk) => {
      if (length + chunk.length > limit)
        return Effect.fail(invalid(`Artifact exceeds its size limit for ${url.pathname}.`));
      bytes.set(chunk, length);
      length += chunk.length;
      return Effect.void;
    });
    return bytes.subarray(0, length);
  },
  Effect.scoped,
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
  Effect.catchTags({
    HttpClientError: (cause) =>
      Effect.fail(
        new PluginDistributionError({
          reason: "unavailable",
          message: "Artifact download failed.",
          cause,
        }),
      ),
  }),
);

const selectVariant = Effect.fn("PluginDistribution.selectVariant")(function* (bytes: Uint8Array) {
  const manifest = yield* Effect.try({
    try: () => decodeManifest(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    catch: (cause) => invalid("Invalid federation artifact manifest.", cause),
  });
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const linuxLibc = platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const libc = linuxLibc === "gnu" ? "glibc" : linuxLibc;
  const napi = Number(process.versions.napi);
  if (
    manifest.variants.some(
      ({ release }) =>
        release.pluginId !== manifest.pluginId || release.releaseId !== manifest.releaseId,
    )
  )
    return yield* invalid("Artifact manifest mixes release identities.");
  const matches = manifest.variants.filter(
    (variant) =>
      variant.platform === platform &&
      variant.architecture === architecture &&
      (variant.platform !== "linux" || variant.libc === libc) &&
      variant.minNapi <= napi,
  );
  if (matches.length > 1) return yield* invalid("Ambiguous artifact variants for this host.");
  const variant = matches[0];
  if (!variant)
    return yield* new PluginDistributionError({
      reason: "unsupported",
      message: `No compatible artifact for ${platform}/${architecture}${libc ? "/" + libc : ""}, Node-API ${napi}.`,
    });
  return variant;
});

function verifyInventory(bytes: Uint8Array, variant: typeof Variant.Type) {
  const inventory = decodeInventory(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  validatePluginArtifactInventory(inventory);
  const { release, inventorySha256, platform, architecture } = variant;
  const { node, web, resources } = inventory.targets;
  if (
    artifactSha256(canonicalArtifactJson(inventory)) !== inventorySha256 ||
    inventory.pluginId !== release.pluginId ||
    inventory.releaseId !== release.releaseId ||
    inventory.platforms.length !== 1 ||
    inventory.platforms[0] !== platform ||
    inventory.architectures.length !== 1 ||
    inventory.architectures[0] !== architecture ||
    !node ||
    !resources ||
    !web ||
    release.artifacts.web?.entry !== `/federation/installed/${inventorySha256}/${web}`
  )
    throw new Error("The inventory does not match the selected release.");
  const files = new Map(inventory.files.map((file) => [file.path, file]));
  const workers = release.projectWorkers?.flatMap((worker) => worker.resources ?? []) ?? [];
  if (!workers.some((resource) => resource.protocol === "query-v1"))
    throw new Error("No compatible project query worker.");
  for (const resource of workers) {
    const file = files.get(`${resources}/${resource.path}`);
    if (
      resource.platforms.length !== 1 ||
      resource.platforms[0] !== platform ||
      resource.architectures.length !== 1 ||
      resource.architectures[0] !== architecture ||
      file?.sha256 !== resource.sha256 ||
      file.size !== resource.size ||
      (resource.kind === "native-worker" && file.mode !== 0o555)
    )
      throw new Error("Worker resource differs from its declaration.");
  }
  return inventory;
}

const readMetadata = Effect.fn("PluginDistribution.readMetadata")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.lstat(file);
  if (stat.type !== "File" || stat.size > BigInt(metadataLimit))
    return yield* invalid("Invalid installed artifact metadata.");
  const bytes = yield* Stream.mkUint8Array(fs.stream(file, { bytesToRead: Number(stat.size) + 1 }));
  if (bytes.length !== Number(stat.size))
    return yield* invalid("Installed metadata changed while reading.");
  return bytes;
});

export const installPluginDistribution = Effect.fn("PluginDistribution.install")(function* (input: {
  readonly manifest: string;
  readonly sha256: string;
  readonly output: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const url = URL.parse(input.manifest);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\//.test(input.manifest))
  )
    return yield* invalid(
      "Expected a credential-free HTTPS manifest URL or literal loopback HTTP.",
    );
  if (!isDigest(input.sha256) || !input.output)
    return yield* invalid("Expected a SHA-256 pin and an output directory.");
  const output = path.resolve(input.output);
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => acquireServiceSelectionLock(output),
      catch: (cause) =>
        new PluginDistributionError({
          reason: "conflict",
          message: "Cannot lock the installation directory.",
          cause,
        }),
    }),
    (unlock) => Effect.sync(unlock),
  );
  const parent = path.dirname(output);
  const stagePrefix = ".plugin-install-" + artifactSha256(output) + "-";
  // The output lock excludes every other installer using this staging prefix.
  for (const name of yield* fs.readDirectory(parent)) {
    if (!name.startsWith(stagePrefix) || name.length === stagePrefix.length) continue;
    const stage = path.join(parent, name);
    if ((yield* fs.lstat(stage)).type === "Directory")
      yield* fs.remove(stage, { recursive: true, force: true });
  }
  const existing = yield* fs.lstat(output).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  const savedManifest = path.join(output, manifestName);
  if (existing && (existing.type !== "Directory" || !(yield* fs.exists(savedManifest))))
    return yield* new PluginDistributionError({
      reason: "conflict",
      message: "Choose a new output directory or the same pinned installation.",
    });
  const bytes = existing ? yield* readMetadata(savedManifest) : yield* download(url, metadataLimit);
  if (artifactSha256(bytes) !== input.sha256)
    return yield* new PluginDistributionError({
      reason: existing ? "conflict" : "invalid",
      message: "The artifact manifest does not match the trusted SHA-256 pin.",
    });
  const variant = yield* selectVariant(bytes);
  const { release, inventorySha256, platform, architecture } = variant;
  yield* Effect.try({
    try: () =>
      validateFeatureReleaseCompatibility(release, {
        hostApiVersion: FEATURE_PLUGIN_API_VERSION,
        effectVersion: effectPackageJson.version,
      }),
    catch: (cause) =>
      new PluginDistributionError({
        reason: "unsupported",
        message: "The selected plugin requires a different T3 host API or Effect version.",
        cause,
      }),
  });
  const lock = pluginArtifactLock(release, inventorySha256);
  const selection = yield* prepareArtifactSelection(
    {
      T3CODE_FEATURE_PLUGINS: canonicalArtifactJson({
        format: 1,
        plugins: [{ enabled: true, release }],
      }),
    },
    lock,
  );
  const root = existing
    ? output
    : yield* fs.makeTempDirectoryScoped({
        directory: parent,
        prefix: stagePrefix,
      });
  const store = path.join(root, "plugin-artifacts");
  const web = path.join(root, "public");
  const metadata = [
    ["lock.json", canonicalArtifactJson(lock)],
    ["selection.json", canonicalArtifactJson(selection)],
  ] as const;
  if (existing) {
    for (const directory of [
      store,
      path.join(store, "installed"),
      path.join(store, "installed", inventorySha256),
      web,
      path.join(web, "federation"),
      path.join(web, "federation", "installed"),
      path.join(web, "federation", "installed", inventorySha256),
    ]) {
      if ((yield* fs.lstat(directory)).type !== "Directory")
        return yield* invalid("Invalid installed artifact directory.");
    }
    for (const [name, value] of metadata) {
      const saved = yield* readMetadata(path.join(store, name));
      if (new TextDecoder().decode(saved) !== value)
        return yield* invalid("The installed plugin selection differs from the pinned release.");
    }
  }
  const base = new URL(`plugin-artifacts/installed/${inventorySha256}/`, url);
  const data = existing
    ? yield* readMetadata(path.join(store, "installed", inventorySha256, "inventory.json"))
    : yield* download(new URL("inventory.json", base), metadataLimit);
  const inventory = yield* Effect.try({
    try: () => verifyInventory(data, variant),
    catch: (cause) => invalid("Invalid artifact inventory or worker resources.", cause),
  });
  if (!existing) {
    const staged = path.join(store, "staged", inventorySha256);
    yield* fs.makeDirectory(staged, { recursive: true });
    yield* fs.writeFileString(
      path.join(staged, "inventory.json"),
      canonicalArtifactJson(inventory),
    );
    for (const file of inventory.files) {
      const content = yield* download(new URL(`files/${file.path}`, base), file.size);
      if (content.length !== file.size || artifactSha256(content) !== file.sha256)
        return yield* invalid(`Artifact integrity check failed for ${file.path}.`);
      const target = path.join(staged, "files", file.path);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFile(target, content, { flag: "wx", mode: file.mode });
    }
  }
  yield* Effect.tryPromise({
    try: async () => {
      const artifacts = new ArtifactFiles(store, lock, platform, architecture);
      try {
        await artifacts.stageWeb(release, web);
      } finally {
        await artifacts.close();
      }
    },
    catch: (cause) => invalid("Installed artifact verification failed.", cause),
  }).pipe(Effect.uninterruptible);
  if (!existing) {
    yield* fs.remove(path.join(store, "staged"), { recursive: true });
    yield* fs.writeFile(path.join(root, manifestName), bytes);
    for (const [name, value] of metadata) yield* fs.writeFileString(path.join(store, name), value);
    yield* readArtifactSelection(store);
    yield* fs.rename(root, output);
  }
  return { release, lock };
}, Effect.scoped);
