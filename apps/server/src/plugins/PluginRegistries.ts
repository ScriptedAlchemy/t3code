import type { PluginRegistryPreview, PluginRegistryStatus } from "@t3tools/contracts/pluginCatalog";
import {
  CompanionLibc,
  FEATURE_COMPANION_MANIFEST,
  isCompanionArchive,
  readPinnedCompanionVariant,
  verifyCompanionPin,
} from "@t3tools/plugin-api/feature-installation";
import {
  MAX_METADATA_BYTES,
  ProviderInstallationError,
  featureInstallationRoot,
  isProviderInstallationError,
  readPluginFile,
} from "@t3tools/plugin-api/installation";
import {
  MAX_REGISTRY_BYTES,
  type PluginRegistry,
  type PluginRegistryEntry,
  parsePluginRegistry,
  pluginRegistryProblem,
  registryReleaseUrl,
} from "@t3tools/plugin-api/registry";
import {
  encodeSavedRegistries,
  type InstallRecord,
  pluginRegistriesFile,
  readSavedRegistries,
  type SavedRegistries,
} from "@t3tools/plugin-api/provider-sources";
import { validateRemoteProviderUrl } from "@t3tools/plugin-api/release";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import { pluginWriteError } from "./pluginArtifactStore.ts";
import { readCompanionCatalog } from "./companionCatalog.ts";
import { openRemoteCompanion, readRemotePluginFile } from "./remoteFeatureCompanion.ts";

declare const __T3CODE_BUILD_PLUGIN_REGISTRY_URL__: string | undefined;
const DEFAULT_REGISTRY_URL = "https://scriptedalchemy.github.io/t3-plugins/registry.json";
const buildRegistryUrl =
  (typeof __T3CODE_BUILD_PLUGIN_REGISTRY_URL__ === "undefined"
    ? ""
    : __T3CODE_BUILD_PLUGIN_REGISTRY_URL__) || DEFAULT_REGISTRY_URL;

const OFFICIAL_ID = "official";
const HOST_ID = "host";
const MAX_REGISTRIES = 32;
const REGISTRY_TIMEOUT = "10 seconds";
const ARCHIVE_TIMEOUT = "1 minute";
const FRESH_FOR_MS = 5 * 60_000;
const RETRY_AFTER_MS = 30_000;

export type ListedPlugin = Omit<PluginRegistryEntry, "publisher"> & {
  readonly publisher?: string;
  readonly problem?: string;
};
export interface ReadRegistry {
  readonly status: PluginRegistryStatus;
  readonly plugins: ReadonlyArray<ListedPlugin>;
}

const fail = (problem: string, cause?: unknown) =>
  new ProviderInstallationError(cause === undefined ? { problem } : { problem, cause });

const normalizeUrl = (url: string) =>
  Effect.try({
    try: () => validateRemoteProviderUrl(url.trim()),
    catch: () =>
      fail("Use the HTTPS address of a source, without a username, password, or # part."),
  });

export class PluginRegistries extends Context.Service<
  PluginRegistries,
  {
    /** Answers from the last read while it is fresh. One registry failing leaves the others. */
    readonly read: (options?: {
      readonly refresh?: boolean | undefined;
      readonly id?: string;
    }) => Effect.Effect<ReadonlyArray<ReadRegistry>, ProviderInstallationError>;
    readonly preview: (
      url: string,
    ) => Effect.Effect<PluginRegistryPreview, ProviderInstallationError>;
    readonly add: (url: string) => Effect.Effect<void, ProviderInstallationError>;
    readonly remove: (id: string) => Effect.Effect<void, ProviderInstallationError>;
    readonly setEnabled: (
      id: string,
      enabled: boolean,
    ) => Effect.Effect<void, ProviderInstallationError>;
    readonly installs: Effect.Effect<ReadonlyArray<InstallRecord>, ProviderInstallationError>;
    readonly saveInstalls: (
      update: (records: ReadonlyArray<InstallRecord>) => ReadonlyArray<InstallRecord>,
    ) => Effect.Effect<void, ProviderInstallationError>;
  }
>()("t3/plugins/PluginRegistries") {}

const make = Effect.fn("PluginRegistries.make")(function* (stateDir: string) {
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  const companionLibc = yield* CompanionLibc;
  const file = pluginRegistriesFile(path, stateDir);
  const officialUrl = yield* normalizeUrl(
    environment.T3CODE_PLUGIN_REGISTRY_URL?.trim() || buildRegistryUrl,
  ).pipe(Effect.orDie);
  const companionCatalog = environment.T3CODE_FEATURE_COMPANION_CATALOG;

  const load = readSavedRegistries(stateDir).pipe(
    Effect.mapError(({ cause }) =>
      fail(
        Schema.isSchemaError(cause)
          ? "The server’s plugin-registries.json file is invalid. Repair it or restore a backup and try again."
          : "Cannot read plugin-registries.json. Check file permissions on the server and try again.",
        cause,
      ),
    ),
    Effect.provide(services),
  );

  const update = Effect.fn("PluginRegistries.update")(
    function* <E>(change: (saved: SavedRegistries) => Effect.Effect<SavedRegistries, E>) {
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => acquireServiceSelectionLock(file),
          catch: (cause) =>
            pluginWriteError(
              "Another change to the plugin sources is still running. Try again when it is done.",
              cause,
            ),
        }),
        (release) =>
          Effect.sync(release).pipe(Effect.catchDefect((cause) => Effect.logWarning(cause))),
      );
      const saved = yield* load;
      const next = yield* change(saved);
      if (next === saved) return;
      yield* encodeSavedRegistries(next).pipe(
        Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
        Effect.mapError((cause) =>
          pluginWriteError(
            "Cannot save the plugin sources. Check the server’s plugin-registries.json file and try again.",
            cause,
          ),
        ),
      );
    },
    Effect.scoped,
    Effect.provide(services),
  );

  const idOf = (url: string) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(url)).pipe(
      Effect.map((hash) => `r-${hash.slice(0, 16)}`),
      Effect.mapError((cause) => fail("Cannot identify this source.", cause)),
    );

  interface Cached {
    readonly at: number;
    readonly registry?: PluginRegistry;
    readonly problem?: string;
  }
  const cache = new Map<string, Cached>();

  const fetchRegistry = Effect.fn("PluginRegistries.fetch")(function* (url: string) {
    const bytes = yield* readRemotePluginFile(new URL(url), MAX_REGISTRY_BYTES, {
      what: "plugin list",
      timeout: REGISTRY_TIMEOUT,
    });
    return yield* Effect.try({
      try: () => parsePluginRegistry(bytes, url),
      catch: (cause) =>
        fail(cause instanceof Error ? cause.message : "This source is not valid.", cause),
    });
  });

  // An npm package must be downloaded whole to read its manifest, so its pinned bytes are kept.
  const archiveManifests = new Map<string, Uint8Array>();
  const readCompanionManifest = Effect.fn("PluginRegistries.readCompanionManifest")(function* (
    url: URL,
    pin: string,
  ) {
    const archived = isCompanionArchive(url);
    if (archived && !archiveManifests.has(pin)) {
      yield* featureInstallationRoot(stateDir).pipe(
        Effect.flatMap((root) =>
          readPluginFile(path.join(root, "locks", pin + ".json"), MAX_METADATA_BYTES),
        ),
        Effect.tap((bytes) => verifyCompanionPin(bytes, pin)),
        Effect.map((bytes) => archiveManifests.set(pin, bytes)),
        Effect.ignore,
      );
    }
    const bytes =
      archiveManifests.get(pin) ??
      (yield* openRemoteCompanion(url).pipe(
        Effect.flatMap((readFile) => readFile(FEATURE_COMPANION_MANIFEST, MAX_METADATA_BYTES)),
        Effect.timeoutOrElse({
          duration: archived ? ARCHIVE_TIMEOUT : REGISTRY_TIMEOUT,
          orElse: () => Effect.fail(fail("The plugin file download timed out.")),
        }),
      ));
    const variant = yield* readPinnedCompanionVariant(bytes, pin);
    // A copy, because a view would keep the whole unpacked package in memory.
    if (archived) archiveManifests.set(pin, new Uint8Array(bytes));
    return variant;
  });

  // The launch environment gives a digest and an address, so the plugin's name comes from its pinned manifest.
  const fetchHostCatalog = Effect.fn("PluginRegistries.fetchHostCatalog")(function* () {
    const releases = yield* readCompanionCatalog(companionCatalog);
    const results = yield* Effect.forEach(
      releases,
      ({ title, manifestSha256, source }) =>
        Effect.gen(function* () {
          const url = new URL(source);
          if (
            !isCompanionArchive(url) &&
            !url.pathname.endsWith("/" + FEATURE_COMPANION_MANIFEST)
          ) {
            if (!url.pathname.endsWith("/")) url.pathname += "/";
            url.pathname += FEATURE_COMPANION_MANIFEST;
          }
          const { release } = yield* readCompanionManifest(url, manifestSha256);
          return {
            pluginId: release.pluginId,
            kind: "feature" as const,
            title,
            description: "Approved by the administrator of this server.",
            publisher: "This server",
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            effectVersion: release.effectVersion,
            platforms: [`${platform}-${architecture}` as PluginRegistryEntry["platforms"][number]],
            url: url.href,
            sha256: manifestSha256,
          } satisfies PluginRegistryEntry;
        }).pipe(
          Effect.provideService(CompanionLibc, companionLibc),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.Architecture, architecture),
          Effect.mapError((cause) =>
            fail(
              `Cannot read '${title}'. ${isProviderInstallationError(cause) ? cause.problem : ""}`.trim(),
              cause,
            ),
          ),
          Effect.result,
        ),
      { concurrency: 4 },
    );
    const plugins = new Map<string, PluginRegistryEntry>();
    let problem: string | undefined;
    for (const result of results) {
      if (result._tag === "Failure") {
        problem ??= result.failure.problem;
      } else if (plugins.has(result.success.pluginId)) {
        problem ??= `This server lists '${result.success.pluginId}' more than once. Only the first release is available.`;
      } else {
        plugins.set(result.success.pluginId, result.success);
      }
    }
    return {
      registry: { name: "This server", plugins: [...plugins.values()] },
      ...(problem === undefined ? {} : { problem }),
    };
  });

  const readCached = Effect.fn("PluginRegistries.readCached")(function* (
    key: string,
    refresh: boolean,
    fetch: Effect.Effect<
      Omit<Cached, "at">,
      ProviderInstallationError,
      FileSystem.FileSystem | Path.Path | Digest.Digest
    >,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const last = cache.get(key);
    if (last && !refresh && now - last.at < (last.problem ? RETRY_AFTER_MS : FRESH_FOR_MS)) {
      return last;
    }
    const next: Cached = yield* fetch.pipe(
      Effect.map((result) => ({ ...result, at: now })),
      // The last good list keeps showing what is installed and where it came from.
      Effect.catch(({ problem }) =>
        Effect.succeed({
          at: now,
          problem,
          ...(last?.registry ? { registry: last.registry } : {}),
        }),
      ),
      Effect.provide(services),
    );
    cache.set(key, next);
    return next;
  });

  const readUrl = (url: string, refresh: boolean) =>
    readCached(
      url,
      refresh,
      Effect.map(fetchRegistry(url), (registry) => ({
        registry,
        ...(registry.problem === undefined ? {} : { problem: registry.problem }),
      })),
    );

  const listed = (registry: PluginRegistry | undefined): ReadonlyArray<ListedPlugin> =>
    (registry?.plugins ?? []).map((entry) => {
      const host = { platform, architecture };
      const problem = pluginRegistryProblem(entry, host);
      const plugin = { ...entry, url: registryReleaseUrl(entry, host) };
      return problem === undefined ? plugin : { ...plugin, problem };
    });

  const read: PluginRegistries["Service"]["read"] = Effect.fn("PluginRegistries.read")(function* ({
    refresh = false,
    id: only,
  }: { readonly refresh?: boolean | undefined; readonly id?: string } = {}) {
    const saved = yield* load;
    const users = yield* Effect.forEach(saved.registries, (entry) =>
      Effect.map(idOf(entry.url), (id) => ({ ...entry, id, official: false, readOnly: false })),
    );
    const sources = [
      {
        id: OFFICIAL_ID,
        url: officialUrl,
        name: "T3 Code plugins",
        enabled: saved.officialEnabled,
        official: true,
        readOnly: false,
      },
      ...(companionCatalog === undefined
        ? []
        : [
            {
              id: HOST_ID,
              url: "",
              name: "This server",
              enabled: true,
              official: false,
              readOnly: true,
            },
          ]),
      ...users.filter(({ url }) => url !== officialUrl),
    ].filter(({ id }) => only === undefined || id === only);
    return yield* Effect.forEach(
      sources,
      Effect.fnUntraced(function* (source) {
        if (!source.enabled) return { status: source, plugins: [] };
        const { registry, problem } =
          source.id === HOST_ID
            ? yield* readCached(HOST_ID, refresh, fetchHostCatalog())
            : yield* readUrl(source.url, refresh);
        return {
          status: {
            ...source,
            name: registry?.name ?? source.name,
            ...(problem === undefined ? {} : { problem }),
          },
          plugins: listed(registry),
        };
      }),
      { concurrency: 4 },
    );
  });

  // A failed read must stop a preview or an addition, where a list only reports it.
  const readNow = Effect.fn("PluginRegistries.readNow")(function* (url: string) {
    const href = yield* normalizeUrl(url);
    const { registry, problem } = yield* readUrl(href, true);
    if (!registry || problem !== registry.problem) {
      return yield* fail(problem ?? "Cannot read this source.");
    }
    return { href, registry };
  });

  return PluginRegistries.of({
    read,
    preview: Effect.fn("PluginRegistries.preview")(function* (url) {
      const { href, registry } = yield* readNow(url);
      return {
        name: registry.name,
        url: href,
        plugins: listed(registry).map((entry) => ({
          pluginId: entry.pluginId,
          kind: entry.kind,
          ...presentation(entry),
          available: availableRelease(entry),
        })),
      };
    }),
    add: Effect.fn("PluginRegistries.add")(function* (url) {
      const { href, registry } = yield* readNow(url);
      yield* update(
        Effect.fnUntraced(function* (saved) {
          if (href === officialUrl) {
            return yield* fail("This is the official source, which is already in the list.");
          }
          if (saved.registries.some((entry) => entry.url === href)) {
            return yield* fail("This source is already in the list.");
          }
          if (saved.registries.length >= MAX_REGISTRIES) {
            return yield* fail(`You can add up to ${MAX_REGISTRIES} sources.`);
          }
          return {
            ...saved,
            registries: [...saved.registries, { url: href, name: registry.name, enabled: true }],
          };
        }),
      );
    }),
    remove: Effect.fn("PluginRegistries.remove")(function* (id) {
      if (id === OFFICIAL_ID) {
        return yield* fail("The official source cannot be removed. Turn it off instead.");
      }
      if (id === HOST_ID) return yield* fail("This source is set outside T3 Code.");
      yield* update(
        Effect.fnUntraced(function* (saved) {
          const ids = yield* Effect.forEach(saved.registries, ({ url }) => idOf(url));
          if (!ids.includes(id)) return yield* fail("This source is not in the list.");
          return { ...saved, registries: saved.registries.filter((_, index) => ids[index] !== id) };
        }),
      );
    }),
    setEnabled: Effect.fn("PluginRegistries.setEnabled")(function* (id, enabled) {
      if (id === HOST_ID) return yield* fail("This source is set outside T3 Code.");
      yield* update(
        Effect.fnUntraced(function* (saved) {
          if (id === OFFICIAL_ID) return { ...saved, officialEnabled: enabled };
          const ids = yield* Effect.forEach(saved.registries, ({ url }) => idOf(url));
          if (!ids.includes(id)) return yield* fail("This source is not in the list.");
          return {
            ...saved,
            registries: saved.registries.map((entry, index) =>
              ids[index] === id ? { ...entry, enabled } : entry,
            ),
          };
        }),
      );
    }),
    installs: Effect.map(load, ({ installs }) => installs),
    saveInstalls: Effect.fn("PluginRegistries.saveInstalls")((change) =>
      update((saved) => {
        const installs = change(saved.installs);
        return Effect.succeed(installs === saved.installs ? saved : { ...saved, installs });
      }),
    ),
  });
});

export const presentation = (
  entry: Pick<ListedPlugin, "title" | "description" | "publisher" | "homepage" | "icon">,
) => ({
  title: entry.title,
  description: entry.description,
  ...(entry.publisher === undefined ? {} : { publisher: entry.publisher }),
  ...(entry.homepage === undefined ? {} : { homepage: entry.homepage }),
  ...(entry.icon === undefined ? {} : { icon: entry.icon }),
});

export const availableRelease = ({ releaseId, sha256, problem }: ListedPlugin) => ({
  releaseId,
  digest: sha256,
  ...(problem === undefined ? {} : { problem }),
});

export const layer = (stateDir: string) => Layer.effect(PluginRegistries, make(stateDir));
