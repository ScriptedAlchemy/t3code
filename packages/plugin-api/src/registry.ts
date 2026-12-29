import { LocalProviderInstallPointer } from "@t3tools/contracts/desktopBootstrap";
import * as Schema from "effect/Schema";

import { parseJson } from "./artifactInstallation.ts";
import { FEATURE_COMPANION_MANIFEST, isCompanionArchive } from "./featureInstallation.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import { Identifier, PluginId } from "./identifier.ts";
import { validateRemoteProviderUrl } from "./release.ts";
import { providerHostCompatibility } from "./sharing.ts";

export const PLUGIN_LOCK_FILE = "lock.json";
export const MAX_REGISTRY_BYTES = 1024 * 1024;

const text = (maximum: number) =>
  Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(maximum));

const MAX_ICON_LENGTH = 32 * 1024;
const PluginIcon = Schema.String.check(
  Schema.isMaxLength(MAX_ICON_LENGTH),
  Schema.isPattern(/^data:image\/(?:svg\+xml|png);base64,[A-Za-z0-9+/]+={0,2}$/),
);
const isPluginIcon = Schema.is(PluginIcon);

export const PluginRegistryEntry = Schema.Struct({
  pluginId: PluginId,
  kind: Schema.Literals(["provider", "feature"]),
  title: text(80),
  description: text(280),
  publisher: text(80),
  homepage: Schema.optionalKey(text(2048).check(Schema.isPattern(/^https:\/\//))),
  /** A square SVG or PNG as a base64 data URL of at most 32 KB. Clients round its corners. */
  icon: Schema.optionalKey(PluginIcon),
  releaseId: Identifier,
  hostApiVersion: Identifier,
  effectVersion: Identifier,
  platforms: Schema.NonEmptyArray(
    Schema.Literals([
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
      "win32-arm64",
      "win32-x64",
    ]),
  ),
  /**
   * The release's lock: `lock.json` of a packed distribution, or `federation-artifacts.json` of a
   * companion. It pins every other file, which T3 reads from the same directory. May be relative
   * to the registry.
   */
  url: text(2048),
  /** SHA-256 of the file at `url`. */
  sha256: LocalProviderInstallPointer.fields.lockSha256,
  /**
   * npm packages of a companion by platform, for publishers that ship one package per target. Each
   * holds the manifest that `sha256` pins. T3 Code versions without this field read `url`.
   */
  archives: Schema.optionalKey(Schema.Record(Schema.String, text(2048))),
});
export type PluginRegistryEntry = typeof PluginRegistryEntry.Type;

const Registry = Schema.Struct({
  format: Schema.Literal(1),
  name: text(80),
  plugins: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(1000)),
});
export interface PluginRegistry {
  readonly name: string;
  readonly plugins: ReadonlyArray<PluginRegistryEntry>;
  /** Set when some entries could not be read. The others are still listed. */
  readonly problem?: string;
}

const decodeRegistry = Schema.decodeUnknownSync(Registry);
const decodeEntry = Schema.decodeUnknownSync(PluginRegistryEntry);
const hasKnownKind = Schema.is(Schema.Struct({ kind: PluginRegistryEntry.fields.kind }));
/** A bad icon must not hide its plugin. */
const withoutBadIcon = (input: unknown) => {
  const { icon, ...entry } = input as Record<string, unknown>;
  return isPluginIcon(icon) ? { ...entry, icon } : entry;
};
const isLoopback = (url: URL) => url.protocol === "http:";

export const isCompanionRelease = (entry: Pick<PluginRegistryEntry, "url">) =>
  entry.url.endsWith("/" + FEATURE_COMPANION_MANIFEST) || isCompanionArchive(new URL(entry.url));

/** Where this host downloads a listed release from. */
export const registryReleaseUrl = (
  { archives, url }: PluginRegistryEntry,
  host: { readonly platform: string; readonly architecture: string },
) => archives?.[`${host.platform}-${host.architecture}`] ?? url;

/** Throws an error whose message says what is wrong with the registry. */
export function parsePluginRegistry(bytes: Uint8Array, source: string): PluginRegistry {
  const base = new URL(validateRemoteProviderUrl(source));
  let registry: typeof Registry.Type;
  try {
    registry = decodeRegistry(parseJson(bytes));
  } catch (cause) {
    throw new Error("This address does not serve a list of T3 Code plugins.", { cause });
  }
  const resolve = (address: string) => {
    const url = new URL(validateRemoteProviderUrl(new URL(address, base).href));
    // A remote registry must not make this server request addresses on its own machine.
    if (isLoopback(url) && !isLoopback(base)) throw new Error("Loopback artifact address.");
    if (url.search) throw new Error("Unexpected query.");
    return url;
  };
  const seen = new Set<string>();
  // An unknown kind belongs to a newer T3 Code, so it must not hide the others.
  const known = registry.plugins.filter(hasKnownKind);
  const plugins = known.flatMap((input) => {
    try {
      const decoded = decodeEntry(withoutBadIcon(input));
      const url = resolve(decoded.url);
      const file = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
      if (
        file !== PLUGIN_LOCK_FILE &&
        (file !== FEATURE_COMPANION_MANIFEST || decoded.kind !== "feature")
      ) {
        throw new Error("Expected the address of a release lock.");
      }
      const archives = Object.entries(decoded.archives ?? {}).map(([platform, address]) => {
        const archive = resolve(address);
        if (
          file !== FEATURE_COMPANION_MANIFEST ||
          !isCompanionArchive(archive) ||
          !decoded.platforms.some((item) => item === platform)
        ) {
          throw new Error("Expected a companion package for a listed platform.");
        }
        return [platform, archive.href] as const;
      });
      if (seen.has(decoded.pluginId)) throw new Error("Duplicate plugin.");
      seen.add(decoded.pluginId);
      return [
        {
          ...decoded,
          url: url.href,
          ...(decoded.archives && { archives: Object.fromEntries(archives) }),
        },
      ];
    } catch {
      return [];
    }
  });
  const unreadable = known.length - plugins.length;
  if (unreadable === 0) return { name: registry.name, plugins };
  if (plugins.length === 0) {
    throw new Error("T3 Code cannot read any of the plugins this source lists.");
  }
  const problem = `T3 Code cannot read ${unreadable} of the ${known.length} plugins this source lists.`;
  return { name: registry.name, plugins, problem };
}

const platformNames = { darwin: "macOS", linux: "Linux", win32: "Windows" } as const;

/** Why a listed release cannot run on this host, in words for users. */
export function pluginRegistryProblem(
  entry: PluginRegistryEntry,
  host: { readonly platform: string; readonly architecture: string },
): string | undefined {
  if (!entry.platforms.some((item) => item === `${host.platform}-${host.architecture}`)) {
    const supported = entry.platforms.map((item) => {
      const [platform, architecture] = item.split("-") as [keyof typeof platformNames, string];
      return `${platformNames[platform]} ${architecture}`;
    });
    return `This plugin only runs on ${supported.join(", ")}.`;
  }
  const { hostApiVersion, effectVersion } =
    entry.kind === "provider" ? providerHostCompatibility : featureHostCompatibility;
  if (entry.hostApiVersion !== hostApiVersion || entry.effectVersion !== effectVersion) {
    return "This plugin was built for a different version of T3 Code.";
  }
  return undefined;
}
