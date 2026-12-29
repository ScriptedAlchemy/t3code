import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import type { ProviderInstallPointer } from "@t3tools/contracts/desktopBootstrap";
import { PluginKind } from "@t3tools/contracts/pluginCatalog";
import { readProviderPreparationSelection } from "@t3tools/contracts/providerInstance";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  ProviderInstallationError,
  WEB_INSTALLED_PREFIX,
  type ProviderInstallation,
} from "./installation.ts";
import type { ProviderPluginRelease } from "./release.ts";

const fail = (problem: string, cause: unknown) => new ProviderInstallationError({ problem, cause });
const Digest256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
/**
 * Where an installed release came from. `artifact` ties it to exactly one release on disk. It is
 * absent while an install runs, so that a crash after activation still leaves the source. Then
 * `replaces` names the files that were active before, which this record does not describe.
 */
const InstallRecord = Schema.Struct({
  kind: PluginKind,
  pluginId: Schema.String,
  releaseId: Schema.String,
  artifact: Schema.optionalKey(Digest256),
  replaces: Schema.optionalKey(Digest256),
  /** Tied to its files after a crash, by release id. A good guess, but no proof of who made them. */
  restored: Schema.optionalKey(Schema.Literal(true)),
  sha256: Digest256,
  registryUrl: Schema.String,
  registryName: Schema.String,
  title: Schema.String,
  description: Schema.String,
  publisher: Schema.optionalKey(Schema.String),
  homepage: Schema.optionalKey(Schema.String),
  icon: Schema.optionalKey(Schema.String),
});
export type InstallRecord = typeof InstallRecord.Type;
const SavedRegistries = Schema.Struct({
  format: Schema.Literal(1),
  officialEnabled: Schema.Boolean,
  registries: Schema.Array(
    Schema.Struct({ url: Schema.String, name: Schema.String, enabled: Schema.Boolean }),
  ),
  installs: Schema.Array(InstallRecord),
});
export type SavedRegistries = typeof SavedRegistries.Type;
const decodeRegistries = Schema.decodeEffect(Schema.fromJsonString(SavedRegistries));
export const encodeSavedRegistries = Schema.encodeEffect(Schema.fromJsonString(SavedRegistries));

export const pluginRegistriesFile = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "plugin-registries.json");

export const readSavedRegistries = Effect.fn("PluginRegistries.readSaved")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = pluginRegistriesFile(yield* Path.Path, stateDir);
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeRegistries),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed<SavedRegistries>({
              format: 1,
              officialEnabled: true,
              registries: [],
              installs: [],
            })
          : Effect.fail(error),
    }),
    Effect.mapError((cause) => fail(`Cannot read the saved plugin registries in ${file}.`, cause)),
  );
});

export const findInstallRecord = (
  records: ReadonlyArray<InstallRecord>,
  plugin: Pick<InstallRecord, "kind" | "pluginId" | "releaseId"> & { readonly artifact: string },
) => {
  const own = records.filter(
    (record) => record.kind === plugin.kind && record.pluginId === plugin.pluginId,
  );
  return (
    own.find((record) => record.artifact === plugin.artifact) ??
    own.find(
      (record) =>
        record.artifact === undefined &&
        record.releaseId === plugin.releaseId &&
        record.replaces !== plugin.artifact,
    )
  );
};

/** A record found by release id alone, or tied to its files that way, proves no source. */
export const isCertainRecord = (record: InstallRecord) =>
  record.artifact !== undefined && record.restored !== true;

/**
 * Who chose a release: a registry and the publisher it names, or else this server's operator, by
 * local copy or host catalog. A plugin id alone does not say who wrote the code.
 */
export const releaseSource = (
  record: Pick<InstallRecord, "registryUrl" | "publisher"> | undefined,
) =>
  record && record.registryUrl !== ""
    ? canonicalizeJson([record.registryUrl, record.publisher ?? null])
    : undefined;

export interface ProviderSource {
  readonly key: string;
  readonly origin: "registry" | "url" | "local" | "unknown";
  /** T3 cannot be sure of the source, so the user answers for exactly these files. */
  readonly uncertain?: true;
  readonly publisher?: string | undefined;
  /** A registry's name and address, or the address a provider was added from. */
  readonly registry?: string | undefined;
  readonly url?: string | undefined;
}

export interface ProviderSelectionSource {
  /** Undefined when it cannot be read. */
  readonly pointer: ProviderInstallPointer | undefined;
  readonly plugins: ReadonlyArray<{
    readonly enabled: boolean;
    readonly release: ProviderPluginRelease;
  }>;
}

type ListedRegistry = Pick<InstallRecord, "registryUrl" | "registryName" | "publisher">;
const registrySource = (record: ListedRegistry): ProviderSource => ({
  // Whoever runs this server chose what its own catalog lists, so an update there is no new source.
  key: releaseSource(record) ?? CATALOG_KEY,
  origin: "registry",
  publisher: record.publisher,
  registry: record.registryName,
  url: record.registryUrl || undefined,
});

/** What a local copy and this server's own catalog shared as their key at first. */
const OLD_LOCAL_KEY = "local";
const CATALOG_KEY = canonicalizeJson(["catalog"]);
/** The digest covers every file of the copy, for the server and for the page. */
const localKey = (artifact: string) => canonicalizeJson(["local", artifact]);

const decodeKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String))),
);
/** What a saved key says about its source, for showing one that is not installed any more. */
export function describeSourceKey(key: string): Omit<ProviderSource, "key"> {
  if (key === OLD_LOCAL_KEY) return { origin: "local" };
  if (key === CATALOG_KEY) return { origin: "registry" };
  const [first, second, third] = Option.getOrElse(decodeKey(key), () => []);
  if (first === "local") return { origin: "local" };
  if (first === "url" && second) return { origin: "url", url: second };
  if (first === "restored" && third) return describeSourceKey(third);
  if (!first || first === "unknown") return { origin: "unknown" };
  return { origin: "registry", url: first, ...(second ? { publisher: second } : {}) };
}

/** `listed` is the registry of an install that runs now, whose record is not finished yet. */
export const readProviderSources = Effect.fn("ProviderSources.read")(function* (
  stateDir: string,
  { pointer, plugins }: ProviderSelectionSource,
  listed?: { readonly pluginId: string; readonly registry?: ListedRegistry },
) {
  const records = yield* readSavedRegistries(stateDir).pipe(
    Effect.map(({ installs }) => installs),
    Effect.orElseSucceed(() => undefined),
  );
  const remotes = new Map(
    pointer?.format === 2
      ? pointer.remotes.map(({ release, source }) => [
          Predicate.hasProperty(release, "pluginId") ? release.pluginId : undefined,
          source,
        ])
      : [],
  );
  return new Map(
    plugins.map(({ release }): [string, ProviderSource] => {
      const { pluginId, releaseId } = release;
      const url = remotes.get(pluginId);
      if (url !== undefined)
        return [pluginId, { key: canonicalizeJson(["url", url]), origin: "url", url }];
      if (listed?.registry && listed.pluginId === pluginId)
        return [pluginId, registrySource(listed.registry)];
      const { entry } = release.artifacts.web;
      const artifact = entry.startsWith(WEB_INSTALLED_PREFIX)
        ? entry.slice(WEB_INSTALLED_PREFIX.length).split("/", 1)[0]
        : entry;
      if (!pointer || !records || artifact === undefined)
        return [
          pluginId,
          { key: canonicalizeJson(["unknown", artifact]), origin: "unknown", uncertain: true },
        ];
      const record = findInstallRecord(records, {
        kind: "provider",
        pluginId,
        releaseId,
        artifact,
      });
      if (!record) return [pluginId, { key: localKey(artifact), origin: "local" }];
      const source = registrySource(record);
      // The same answer before and after the next change ties an interrupted record to its files.
      return isCertainRecord(record)
        ? [pluginId, source]
        : [
            pluginId,
            {
              ...source,
              key: canonicalizeJson(["restored", artifact, source.key]),
              uncertain: true,
            },
          ];
    }),
  );
});

/**
 * Provider accounts are saved by provider type, and a plugin id does not say who wrote the code.
 * So the user agrees to each source before its code may use accounts that are already there.
 */
const AllowedSource = Schema.Struct({
  pluginId: Schema.String,
  source: Schema.String,
  driverKinds: Schema.Array(Schema.String),
  /**
   * Only on what T3 allowed by itself, because there was no account to protect: the accounts that
   * came while this source ran. Another one means that something else ran in between, such as an
   * older T3 Code, which switches sources without asking. Then this no longer counts.
   */
  seen: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AllowedSource = typeof AllowedSource.Type;
const SavedSources = Schema.fromJsonString(
  Schema.Struct({ format: Schema.Literal(1), allowed: Schema.Array(AllowedSource) }),
);
const decodeSources = Schema.decodeEffect(SavedSources);
export const encodeSavedSources = Schema.encodeEffect(SavedSources);

export const providerSourcesFile = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "provider-account-sources.json");

/**
 * Says that a version of T3 Code that asks has saved approvals here before. It is kept apart from
 * them, so that approvals which are missing afterwards count as lost and not as an upgrade. The
 * activation file cannot say it: older versions refuse one with a field they do not know.
 */
export const approvalsStartedFile = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "plugin-artifacts", "account-approvals-started");

/** `absent` means no version of T3 Code that asks has changed or started these plugins yet. */
export const readAllowedSources = Effect.fn("ProviderSources.readAllowed")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const contents = yield* fs.readFileString(providerSourcesFile(path, stateDir)).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError((cause) => fail("Cannot read which plugins may use your accounts.", cause)),
  );
  if (contents === undefined) {
    const started = yield* fs
      .exists(approvalsStartedFile(path, stateDir))
      .pipe(Effect.orElseSucceed(() => true));
    return started ? [] : ("absent" as const);
  }
  // A damaged file allows nothing.
  return yield* decodeSources(contents).pipe(
    Effect.map(({ allowed }) => allowed),
    Effect.orElseSucceed((): ReadonlyArray<AllowedSource> => []),
  );
});

/**
 * What the first version that asks starts from: updating T3 Code must not ask about plugins that
 * already use these accounts. That needs a source it can be sure of.
 */
export const firstApprovals = (
  { plugins }: ProviderSelectionSource,
  sources: ReadonlyMap<string, ProviderSource>,
): ReadonlyArray<AllowedSource> =>
  plugins.flatMap(({ release: { pluginId, providers } }) => {
    const source = sources.get(pluginId);
    return source && !source.uncertain
      ? [
          {
            pluginId,
            source: source.key,
            driverKinds: providers.map(({ driverKind }) => driverKind),
          },
        ]
      : [];
  });

/** Whether the user, or the lack of anything to protect, lets this source run. */
export const isAllowedSource = (
  live: ReadonlyArray<AllowedSource>,
  { pluginId, providers }: ProviderPluginRelease,
  source: ProviderSource | undefined,
) => {
  const kinds = live.flatMap((item) =>
    item.pluginId === pluginId && item.source === source?.key ? [item.driverKinds] : [],
  );
  return kinds.length > 0 && providers.every(({ driverKind }) => kinds.flat().includes(driverKind));
};

/**
 * All local copies had one key once. What was allowed then belongs to the copy in use now, so
 * updating T3 Code does not ask. Anything that replaces that copy has to do this first.
 */
export const withLocalDigests = (
  allowed: ReadonlyArray<AllowedSource>,
  sources: ReadonlyMap<string, ProviderSource>,
): ReadonlyArray<AllowedSource> =>
  allowed.map((item) => {
    const source = item.source === OLD_LOCAL_KEY ? sources.get(item.pluginId) : undefined;
    return source && !source.uncertain && /^\["(?:local|catalog)"/.test(source.key)
      ? { ...item, source: source.key }
      : item;
  });
export const isOldLocal = ({ source }: AllowedSource) => source === OLD_LOCAL_KEY;

const decodeSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
/** Undefined when the settings cannot be read, so nobody takes that for "no accounts". */
export const readProviderAccounts = Effect.fn("ProviderSources.readAccounts")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* Path.Path).join(stateDir, "settings.json");
  return yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("{}"),
    ),
    Effect.flatMap((text) => decodeSettings(text.trim() === "" ? "{}" : text)),
    Effect.map(({ providerInstances }) =>
      Predicate.isObject(providerInstances)
        ? Object.entries(providerInstances)
        : providerInstances === undefined
          ? []
          : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

/** Finds the accounts of these types, and with `prepared` also those this plugin prepares. */
export const accountsUsing = (
  instances: ReadonlyArray<readonly [string, unknown]>,
  pluginId: string,
  driverKinds: ReadonlyArray<string>,
  prepared: boolean,
): ReadonlyArray<{ readonly id: string; readonly name: string }> =>
  instances.flatMap(([id, instance]) => {
    if (!Predicate.isObject(instance)) return [];
    const { driver, displayName, environment } = instance as Record<string, unknown>;
    const selection =
      prepared && Array.isArray(environment)
        ? readProviderPreparationSelection(environment)
        : undefined;
    return (typeof driver === "string" && driverKinds.includes(driver)) ||
      selection === null ||
      selection?.split("#", 1)[0] === pluginId
      ? [{ id, name: typeof displayName === "string" && displayName.trim() ? displayName : id }]
      : [];
  });

/** The secret that holds the settings and keys a plugin manages itself. */
export const pluginSettingsSecret = (pluginId: string) =>
  "provider-plugin-" + encodeURIComponent(pluginId);

export const savesOwnKeys = Effect.fn("ProviderSources.savesOwnKeys")(function* (
  stateDir: string,
  pluginId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs
    .exists(path.join(stateDir, "secrets", pluginSettingsSecret(pluginId) + ".bin"))
    .pipe(Effect.orElseSucceed(() => true));
});

/** Every account a source with these provider types could reach, and the keys the plugin keeps. */
export const reachableAccounts = Effect.fn("ProviderSources.reachable")(function* (
  stateDir: string,
  instances: ReadonlyArray<readonly [string, unknown]>,
  { pluginId, driverKinds }: Pick<AllowedSource, "pluginId" | "driverKinds">,
) {
  const ids = accountsUsing(instances, pluginId, driverKinds, true).map(({ id }) => id);
  return (yield* savesOwnKeys(stateDir, pluginId)) ? [...ids, "(plugin settings)"] : ids;
});

/** What still counts. Undefined accounts could not be read, so none of them was certainly seen. */
export const liveApprovals = Effect.fn("ProviderSources.live")(function* (
  stateDir: string,
  allowed: ReadonlyArray<AllowedSource>,
  instances: ReadonlyArray<readonly [string, unknown]> | undefined,
) {
  const live: Array<AllowedSource> = [];
  for (const item of allowed) {
    const { seen } = item;
    if (seen !== undefined) {
      if (instances === undefined) continue;
      const reachable = yield* reachableAccounts(stateDir, instances, item);
      if (reachable.some((id) => !seen.includes(id))) continue;
    }
    live.push(item);
  }
  return live;
});

/**
 * For a host that only serves plugin pages, such as the desktop window. It also holds what the
 * server still has to decide, and it cannot see accounts from a policy or the environment.
 * `heldBefore` are what a server of this launch left out. Allowed since, they start with the next.
 */
export const heldProviderPlugins = Effect.fn("ProviderSources.held")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
  heldBefore: ReadonlySet<string> = new Set(),
) {
  const sources = yield* readProviderSources(stateDir, selection);
  const saved = yield* readAllowedSources(stateDir).pipe(Effect.orElseSucceed(() => []));
  const allowed = yield* liveApprovals(
    stateDir,
    saved === "absent" ? firstApprovals(selection, sources) : withLocalDigests(saved, sources),
    yield* readProviderAccounts(stateDir),
  );
  return new Set(
    selection.plugins.flatMap(({ enabled, release }) =>
      enabled &&
      (heldBefore.has(release.pluginId) ||
        !isAllowedSource(allowed, release, sources.get(release.pluginId)))
        ? [release.pluginId]
        : [],
    ),
  );
});

/** Leaves held plugins out completely: a page runs plugin code with the user's session. */
export function withoutProviderPlugins<
  Installation extends Pick<ProviderInstallation, "selection" | "webFiles" | "nodeFiles">,
>(installation: Installation, held: ReadonlySet<string>): Installation {
  if (held.size === 0) return installation;
  const isHeld = ({ release }: { readonly release: ProviderPluginRelease }) =>
    held.has(release.pluginId);
  const prefixes = installation.selection.plugins
    .filter(isHeld)
    .map(({ release }) => release.artifacts.web.entry)
    .filter((entry) => entry.startsWith(WEB_INSTALLED_PREFIX))
    .map((entry) => entry.slice(0, WEB_INSTALLED_PREFIX.length + 64) + "/");
  const kept = (files: ReadonlyMap<string, Uint8Array>) =>
    new Map([...files].filter(([file]) => !prefixes.some((prefix) => file.startsWith(prefix))));
  return {
    ...installation,
    selection: {
      ...installation.selection,
      plugins: installation.selection.plugins.filter((plugin) => !isHeld(plugin)),
    },
    webFiles: kept(installation.webFiles),
    nodeFiles: kept(installation.nodeFiles),
  };
}
