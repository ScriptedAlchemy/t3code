import {
  prepareArtifactSelection,
  readArtifactSelection,
} from "@t3tools/plugin-api/artifact-selection";
import { canonicalArtifactJson, PluginArtifactLock } from "@t3tools/plugin-api/artifacts";
import {
  FeaturePluginRelease,
  validateFeatureReleaseCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import {
  ArtifactFiles,
  artifactMetadataLimit,
  artifactSha256,
  decodeArtifactInventory,
  pluginArtifactLock,
  readArtifactMetadata,
} from "./artifactFiles.ts";

const Digest = PluginArtifactLock.fields.plugins.value.fields.inventorySha256;
const isDigest = Schema.is(Digest);
const variantFields = {
  architecture: Schema.Literals(["arm64", "x64"]),
  minNapi: Schema.Int.check(Schema.isGreaterThan(0)),
  release: FeaturePluginRelease,
  inventorySha256: Digest,
};
const Variant = Schema.Union([
  Schema.Struct({ platform: Schema.Literals(["darwin", "win32"]), ...variantFields }),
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
const decodeManifest = Schema.decodeSync(Schema.fromJsonString(Manifest), {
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
        message: `Artifact request returned HTTP ${response.status}.`,
      });
    const encoding = response.headers["content-encoding"];
    const size = Number(response.headers["content-length"] ?? limit);
    if (
      (encoding && encoding !== "identity") ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > limit
    )
      return yield* invalid("Invalid artifact response headers.");
    const bytes = new Uint8Array(size);
    let length = 0;
    yield* Stream.runForEach(response.stream, (chunk) => {
      if (length + chunk.length > size)
        return Effect.fail(invalid("Artifact exceeds its size limit."));
      bytes.set(chunk, length);
      length += chunk.length;
      return Effect.void;
    });
    return bytes.subarray(0, length);
  },
  Effect.scoped,
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
  Effect.timeout("1 minute"),
  Effect.catchTags({
    TimeoutError: (cause) =>
      Effect.fail(
        new PluginDistributionError({
          reason: "unavailable",
          message: "Artifact download timed out.",
          cause,
        }),
      ),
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
  if (
    platform === "win32" &&
    variant.release.projectWorkers?.some((worker) =>
      worker.resources?.some((resource) => resource.kind === "native-worker"),
    )
  )
    return yield* new PluginDistributionError({
      reason: "unsupported",
      message: "Native project workers are unavailable on Windows.",
    });
  const { release } = variant;
  if (release.artifacts.web && release.reactVersion !== featureHostCompatibility.reactVersion)
    return yield* new PluginDistributionError({
      reason: "unsupported",
      message: "The selected plugin requires a different React version.",
    });
  yield* Effect.try({
    try: () => validateFeatureReleaseCompatibility(release, featureHostCompatibility),
    catch: (cause) =>
      new PluginDistributionError({
        reason: "unsupported",
        message: "The selected plugin requires a different T3 host API or Effect version.",
        cause,
      }),
  });
  return variant;
});

function verifyInventory(bytes: Uint8Array, variant: typeof Variant.Type) {
  const inventory = decodeArtifactInventory(bytes, variant);
  const { release, platform, architecture } = variant;
  const { web, resources } = inventory.targets;
  if (
    ((resources || release.resources?.length || release.projectWorkers?.length) &&
      (inventory.platforms.length !== 1 || inventory.architectures.length !== 1)) ||
    (web !== undefined && release.artifacts.web === undefined)
  )
    throw new Error("The inventory does not match the selected release.");
  const files = new Map(inventory.files.map((file) => [file.path, file]));
  const workers = release.projectWorkers?.flatMap((worker) => worker.resources ?? []) ?? [];
  for (const resource of [...(release.resources ?? []), ...workers]) {
    const file = resources && files.get(`${resources}/${resource.path}`);
    if (
      !file ||
      file.sha256 !== resource.sha256 ||
      !resource.platforms.includes(platform) ||
      !resource.architectures.includes(architecture) ||
      (resource.kind !== "node-script" &&
        (resource.platforms.length !== 1 ||
          resource.architectures.length !== 1 ||
          file.size !== resource.size)) ||
      (resource.kind === "native-worker" && file.mode !== 0o555)
    )
      throw new Error("Artifact resource differs from its declaration.");
  }
  return inventory;
}

const readMetadata = Effect.fn("PluginDistribution.readMetadata")((file: string) =>
  Effect.tryPromise({
    try: () => readArtifactMetadata(file),
    catch: (cause) => invalid("Invalid installed artifact metadata.", cause),
  }),
);

export function distributionUrl(manifest: string) {
  const url = URL.parse(manifest);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\//.test(manifest))
  )
    return undefined;
  return url;
}

export const installPluginDistribution = Effect.fn("PluginDistribution.install")(function* (input: {
  readonly manifest: string;
  readonly sha256: string;
  readonly output: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const url = distributionUrl(input.manifest);
  if (!url)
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
  const bytes = existing
    ? yield* readMetadata(savedManifest)
    : yield* download(url, artifactMetadataLimit);
  if (artifactSha256(bytes) !== input.sha256)
    return yield* new PluginDistributionError({
      reason: existing ? "conflict" : "invalid",
      message: "The artifact manifest does not match the trusted SHA-256 pin.",
    });
  const variant = yield* selectVariant(bytes);
  const { release, inventorySha256, platform, architecture } = variant;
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
  const installed = path.join(store, "installed", inventorySha256);
  const web = path.join(root, "public");
  const metadata = [
    ["lock.json", canonicalArtifactJson(lock)],
    ["selection.json", canonicalArtifactJson(selection)],
  ] as const;
  if (existing) {
    const directories = [store, path.join(store, "installed"), installed];
    if (release.artifacts.web) {
      directories.push(
        web,
        path.join(web, "federation"),
        path.join(web, "federation", "installed"),
        path.join(web, "federation", "installed", inventorySha256),
      );
    }
    for (const directory of directories) {
      const stat = yield* fs
        .lstat(directory)
        .pipe(Effect.mapError((cause) => invalid("Missing installed artifact directory.", cause)));
      if (stat.type !== "Directory") return yield* invalid("Invalid installed artifact directory.");
    }
    for (const [name, value] of metadata) {
      const saved = yield* readMetadata(path.join(store, name));
      if (!saved.equals(new TextEncoder().encode(value)))
        return yield* invalid("The installed plugin selection differs from the pinned release.");
    }
  }
  const base = new URL(`plugin-artifacts/installed/${inventorySha256}/`, url);
  const data = existing
    ? yield* readMetadata(path.join(installed, "inventory.json"))
    : yield* download(new URL("inventory.json", base), artifactMetadataLimit);
  const inventory = yield* Effect.try({
    try: () => verifyInventory(data, variant),
    catch: (cause) => invalid("Invalid artifact inventory or resources.", cause),
  });
  if (!existing) {
    yield* fs.makeDirectory(installed, { recursive: true });
    yield* fs.writeFileString(
      path.join(installed, "inventory.json"),
      canonicalArtifactJson(inventory),
      { flag: "wx", mode: 0o444 },
    );
    for (const file of inventory.files) {
      const content = yield* download(new URL(`files/${file.path}`, base), file.size);
      if (content.length !== file.size || artifactSha256(content) !== file.sha256)
        return yield* invalid(`Artifact integrity check failed for ${file.path}.`);
      const target = path.join(installed, "files", file.path);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFile(target, content, { flag: "wx", mode: file.mode });
      yield* fs.chmod(target, file.mode);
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
    yield* fs.writeFile(path.join(root, manifestName), bytes);
    for (const [name, value] of metadata) yield* fs.writeFileString(path.join(store, name), value);
    yield* readArtifactSelection(store);
    yield* fs.rename(root, output);
  }
  return { release, lock };
}, Effect.scoped);
