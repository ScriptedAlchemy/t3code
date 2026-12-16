import {
  PluginRegistryError,
  type PluginRegistryItem,
  type PluginRegistryList,
  type PluginSetEnabledInput,
  type ServerFeaturePlugin,
} from "@t3tools/contracts";
import { PluginArtifactLock } from "@t3tools/plugin-api/artifacts";
import {
  decodeFeaturePluginSelection,
  FeaturePluginRelease,
  type FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import {
  distributionUrl,
  installPluginDistribution,
  PluginDistributionError,
} from "./distribution.ts";
import bundled from "./registry.json" with { type: "json" };

const Pin = PluginArtifactLock.fields.plugins.value.fields.inventorySha256;
const Entry = Schema.Struct({
  pluginId: FeaturePluginRelease.fields.pluginId,
  releaseId: FeaturePluginRelease.fields.releaseId,
  name: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(128)),
  description: Schema.String.check(Schema.isMaxLength(512)),
  manifest: Schema.String.check(
    Schema.isMaxLength(2048),
    Schema.makeFilter((value) => distributionUrl(value) !== undefined),
  ),
  sha256: Pin,
  enabledByDefault: Schema.Boolean,
});
type Entry = typeof Entry.Type;
const Catalog = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(Entry).check(
    Schema.isMaxLength(64),
    Schema.makeFilter(
      (entries) => new Set(entries.map((entry) => entry.pluginId)).size === entries.length,
    ),
  ),
});
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCatalog = Schema.decodeUnknownEffect(Catalog, { onExcessProperty: "error" });

const DisabledAcrossReleases = Schema.Literal(false);
const Choices = Schema.Record(Entry.fields.pluginId, Schema.Union([DisabledAcrossReleases, Pin]));
const encodeChoices = Schema.encodeEffect(Schema.fromJsonString(Choices));
const decodeChoices = Schema.decodeUnknownEffect(Choices, { onExcessProperty: "error" });
const enabled = (entry: Entry, choices: typeof Choices.Type) =>
  choices[entry.pluginId] === undefined
    ? entry.enabledByDefault
    : choices[entry.pluginId] === entry.sha256;

interface Installation {
  readonly release: FeaturePluginRelease;
  readonly digest: string;
  readonly store: ArtifactStore.ArtifactStore["Service"];
}

type Runtime = ReadonlyArray<ServerFeaturePlugin>;

export class PluginRegistry extends Context.Service<
  PluginRegistry,
  {
    readonly selection: FeaturePluginSelection;
    readonly installations: ReadonlyMap<string, Installation>;
    readonly list: (runtime: Runtime) => PluginRegistryList;
    readonly setEnabled: (
      input: PluginSetEnabledInput,
      runtime: Runtime,
    ) => Effect.Effect<PluginRegistryList, PluginRegistryError>;
  }
>()("t3/plugins/PluginRegistry") {}

const readJson = Effect.fn("PluginRegistry.readJson")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.lstat(file);
  if (stat.type !== "File" || stat.size > 262144n)
    return yield* new PluginRegistryError({ reason: "invalid" });
  return yield* decodeJson(yield* fs.readFileString(file));
});

function withRelease(selection: FeaturePluginSelection, release: FeaturePluginRelease) {
  const namespace = release.state?.namespace;
  if (
    namespace &&
    selection.plugins.some((item) => item.enabled && item.release.state?.namespace === namespace)
  )
    throw new Error("The state namespace belongs to another enabled plugin.");
  return decodeFeaturePluginSelection({
    ...selection,
    plugins: [...selection.plugins, { enabled: true, release }],
  });
}

const isInstallationError = Schema.is(Schema.Union([PluginDistributionError, PluginRegistryError]));
const install = Effect.fn("PluginRegistry.install")(
  function* (entry: Entry, root: string) {
    const path = yield* Path.Path;
    const output = path.join(root, entry.sha256);
    const { release, lock } = yield* installPluginDistribution({
      output,
      manifest: entry.manifest,
      sha256: entry.sha256,
    });
    if (entry.pluginId !== release.pluginId || entry.releaseId !== release.releaseId)
      return yield* new PluginRegistryError({ reason: "invalid" });
    return { release, lock, root: path.join(output, "plugin-artifacts") };
  },
  Effect.mapError(
    (error) =>
      new PluginRegistryError({
        reason: isInstallationError(error) ? error.reason : "unavailable",
      }),
  ),
);

const make = Effect.fn("PluginRegistry.make")(function* () {
  const env = yield* HostProcess.Environment;
  const path = yield* Path.Path;
  if (
    env.T3CODE_FEATURE_PLUGINS !== undefined ||
    env.T3CODE_PLUGIN_ARTIFACT_STORE?.trim() ||
    env.T3CODE_PLUGIN_ARTIFACT_LOCK?.trim()
  )
    return;
  const file = env.T3CODE_PLUGIN_REGISTRY?.trim();
  if (file && !path.isAbsolute(file)) return yield* new PluginRegistryError({ reason: "invalid" });
  const catalog = yield* decodeCatalog(file ? yield* readJson(file) : bundled);
  if (!catalog.plugins.length) return;
  const config = yield* ServerConfig.ServerConfig;
  const root = path.join(config.stateDir, "plugin-registry");
  const preferences = path.join(root, "choices.json");
  const initial = yield* readJson(preferences).pipe(
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed({}),
    ),
    Effect.flatMap(decodeChoices),
  );
  const packaged = (yield* ArtifactStore.selectedEnvironment).T3CODE_FEATURE_PLUGINS?.trim();
  const seed = packaged ? yield* decodeJson(packaged) : { format: 1, plugins: [] };
  const base = yield* Effect.try({
    try: () => decodeFeaturePluginSelection(seed),
    catch: () => new PluginRegistryError({ reason: "invalid" }),
  });
  if (
    base.plugins.some(({ release }) =>
      catalog.plugins.some((entry) => entry.pluginId === release.pluginId),
    )
  )
    return yield* new PluginRegistryError({ reason: "conflict" });

  const installations = new Map<string, Installation>();
  const wanted = catalog.plugins.filter((entry) => enabled(entry, initial));
  const prepared = new Map<string, Effect.Success<ReturnType<typeof install>>>();
  const completed = yield* Effect.forEach(
    wanted,
    (entry) =>
      install(entry, root).pipe(
        Effect.tap((result) => Effect.sync(() => prepared.set(entry.pluginId, result))),
        Effect.catch((error) =>
          Effect.logWarning("Federated plugin unavailable", {
            pluginId: entry.pluginId,
            reason: error.reason,
          }),
        ),
      ),
    { concurrency: 3, discard: true },
  ).pipe(Effect.timeoutOption("10 seconds"));
  if (Option.isNone(completed))
    yield* Effect.logWarning("Plugin registry startup deadline reached");
  let selection = base;
  for (const entry of wanted) {
    const result = prepared.get(entry.pluginId);
    if (!result) continue;
    const { release, lock } = result;
    const next = yield* Effect.try({
      try: () => withRelease(selection, release),
      catch: () => new PluginRegistryError({ reason: "conflict" }),
    }).pipe(Effect.option);
    if (Option.isNone(next)) {
      yield* Effect.logWarning("Incompatible registry selection", { pluginId: release.pluginId });
      continue;
    }
    const store = yield* ArtifactStore.make(result.root, lock);
    installations.set(release.pluginId, {
      release,
      store,
      digest: lock.plugins[0]!.inventorySha256,
    });
    selection = next.value;
  }

  let choices = initial;
  const staged = new Map<string, FeaturePluginRelease>();
  const list = (runtime: Runtime): PluginRegistryList => ({
    plugins: catalog.plugins.map((entry): PluginRegistryItem => {
      const { pluginId, releaseId, name, description, enabledByDefault } = entry;
      const active = runtime.some(
        (item) => item.pluginId === pluginId && item.releaseId === releaseId && item.available,
      );
      const status = enabled(entry, choices)
        ? active
          ? "active"
          : staged.has(pluginId)
            ? "pending-enable"
            : "unavailable"
        : active
          ? "pending-disable"
          : "disabled";
      return {
        pluginId,
        releaseId,
        sha256: entry.sha256,
        name,
        description,
        enabledByDefault,
        source: new URL(entry.manifest).hostname,
        status,
      };
    }),
  });

  const writes = yield* Semaphore.make(1);
  const update = Effect.fn("PluginRegistry.update")(function* (
    input: PluginSetEnabledInput,
    runtime: Runtime,
  ) {
    const entry = catalog.plugins.find(
      (item) => item.pluginId === input.pluginId && item.releaseId === input.releaseId,
    );
    if (!entry) return yield* new PluginRegistryError({ reason: "invalid" });
    if (input.sha256 !== entry.sha256)
      return yield* new PluginRegistryError({ reason: "conflict" });
    const requested = input.enabled ? entry.sha256 : false;
    const candidate = input.enabled ? (yield* install(entry, root)).release : undefined;
    if (candidate) {
      yield* Effect.try({
        try: () => {
          let future = base;
          for (const item of catalog.plugins) {
            const release =
              item.pluginId === entry.pluginId
                ? candidate
                : enabled(item, choices)
                  ? (staged.get(item.pluginId) ?? installations.get(item.pluginId)?.release)
                  : undefined;
            if (release) future = withRelease(future, release);
          }
        },
        catch: () => new PluginRegistryError({ reason: "conflict" }),
      });
    }
    const next: typeof Choices.Type = { ...choices, [entry.pluginId]: requested };
    yield* writeFileStringAtomically({
      filePath: preferences,
      contents: yield* encodeChoices(next).pipe(
        Effect.mapError(() => new PluginRegistryError({ reason: "invalid" })),
      ),
    }).pipe(
      Effect.mapError(() => new PluginRegistryError({ reason: "unavailable" })),
      Effect.andThen(
        Effect.sync(() => {
          choices = next;
          if (candidate) staged.set(entry.pluginId, candidate);
          else staged.delete(entry.pluginId);
        }),
      ),
      Effect.uninterruptible,
    );
    return list(runtime);
  });
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof update>>>();
  return PluginRegistry.of({
    installations,
    selection,
    list,
    setEnabled: Effect.fn("PluginRegistry.setEnabled")((input, runtime) =>
      update(input, runtime).pipe(Effect.provide(context), writes.withPermits(1)),
    ),
  });
});

export const layer = Layer.unwrap(
  make().pipe(
    Effect.catch(() =>
      Effect.logWarning("Plugin registry disabled because its configuration is invalid.").pipe(
        Effect.as(undefined),
      ),
    ),
    Effect.map((registry) => (registry ? Layer.succeed(PluginRegistry, registry) : Layer.empty)),
  ),
);

export const featureStore = Effect.gen(function* () {
  const registry = Option.getOrUndefined(yield* Effect.serviceOption(PluginRegistry));
  const fallback = yield* Effect.serviceOption(ArtifactStore.ArtifactStore);
  return (id: string) => {
    const installed = registry?.installations.get(id);
    return installed ? Option.some(installed.store) : fallback;
  };
});
