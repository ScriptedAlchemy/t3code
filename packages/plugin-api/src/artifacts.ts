import * as Schema from "effect/Schema";

import { ProviderPluginRelease } from "./release.ts";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const ArtifactPath = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(512),
  Schema.isPattern(/^[a-zA-Z0-9_@.+/-]+$/),
);

export const PluginArtifactInventory = Schema.Struct({
  format: Schema.Literal(1),
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  platforms: Schema.NonEmptyArray(Schema.Literals(["linux", "darwin", "win32"])),
  architectures: Schema.NonEmptyArray(Schema.Literals(["arm64", "x64"])),
  targets: Schema.Struct({
    node: Schema.optionalKey(ArtifactPath),
    web: Schema.optionalKey(ArtifactPath),
    resources: Schema.optionalKey(ArtifactPath),
  }),
  files: Schema.NonEmptyArray(
    Schema.Struct({
      path: ArtifactPath,
      sha256: Digest,
      size: Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(67_108_864),
      ),
      mode: Schema.Literals([0o444, 0o555]),
    }),
  ).check(Schema.isMaxLength(16_384)),
});
export type PluginArtifactInventory = typeof PluginArtifactInventory.Type;

export const PluginArtifactLock = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(
    Schema.Struct({
      pluginId: ProviderPluginRelease.fields.pluginId,
      releaseId: ProviderPluginRelease.fields.releaseId,
      descriptorSha256: Digest,
      inventorySha256: Digest,
    }),
  ).check(Schema.isMaxLength(128)),
});
export type PluginArtifactLock = typeof PluginArtifactLock.Type;

export function assertPluginArtifactPath(value: string): void {
  if (
    !/^[a-zA-Z0-9_@.+/-]+$/.test(value) ||
    value.length > 512 ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("Artifact paths must be confined relative paths.");
  }
}

export function validatePluginArtifactInventory(inventory: PluginArtifactInventory): void {
  const files = new Set<string>();
  let bytes = 0;
  for (const file of inventory.files) {
    assertPluginArtifactPath(file.path);
    // Case aliases cannot be installed consistently on case-insensitive packaged targets.
    const key = file.path.toLowerCase();
    if (files.has(key)) throw new Error("Artifact inventory contains duplicate paths.");
    files.add(key);
    bytes += file.size;
  }
  if (bytes > 536_870_912) throw new Error("Artifact inventory exceeds the release size limit.");
  const directories: string[] = [];
  for (const [target, entry] of Object.entries(inventory.targets)) {
    assertPluginArtifactPath(entry);
    const directory = target === "resources" ? entry : entry.slice(0, entry.lastIndexOf("/"));
    if (!entry.includes("/") && target !== "resources")
      throw new Error("Artifact targets require separate directories.");
    if (
      directories.some(
        (other) =>
          directory === other ||
          directory.startsWith(`${other}/`) ||
          other.startsWith(`${directory}/`),
      )
    )
      throw new Error("Artifact target directories must not overlap.");
    directories.push(directory);
    if (
      target === "resources"
        ? !inventory.files.some((file) => file.path.startsWith(`${entry}/`))
        : !inventory.files.some((file) => file.path === entry)
    ) {
      throw new Error("Artifact target is absent from its inventory.");
    }
  }
}

export function canonicalArtifactJson(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (input !== null && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input)
          .filter(([, nested]) => nested !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, nested]) => [key, canonical(nested)]),
      );
    }
    return input;
  };
  const encoded = JSON.stringify(canonical(value));
  if (encoded === undefined) throw new Error("Expected an artifact JSON value.");
  return encoded;
}
