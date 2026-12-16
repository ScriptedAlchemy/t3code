import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  readArtifactSelection,
  resolvePluginEnvironment,
  type SelectionEnvironment,
} from "@t3tools/plugin-api/artifact-selection";

import { ArtifactFiles, type ArtifactRelease } from "./artifactFiles.ts";
import * as ServerConfig from "../config.ts";

export class PluginArtifactError extends Schema.TaggedError<
  PluginArtifactError,
  { readonly brand: unique symbol }
>()("PluginArtifactError", {
  operation: Schema.Literals(["configure", "load", "resources", "collect"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The installed plugin artifact could not ${this.operation}.`;
  }
}

export class ArtifactStore extends Context.Service<
  ArtifactStore,
  {
    readonly selection: SelectionEnvironment;
    readonly nodeEntry: (release: ArtifactRelease) => Effect.Effect<string, PluginArtifactError>;
    readonly webAsset: (
      digest: string,
      path: string,
    ) => Effect.Effect<Uint8Array, PluginArtifactError>;
    readonly resourceRoot: (release: {
      readonly pluginId: string;
      readonly releaseId: string;
    }) => Effect.Effect<string, PluginArtifactError>;
    readonly collect: () => Effect.Effect<ReadonlyArray<string>, PluginArtifactError>;
  }
>()("t3/plugins/ArtifactStore") {}

export const make = Effect.fn("ArtifactStore.make")(function* (
  root: string,
  lock: unknown,
  seedRoot?: string,
  selection: SelectionEnvironment = {},
) {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const files = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new ArtifactFiles(root, lock, platform, architecture, seedRoot),
      catch: (cause) => new PluginArtifactError({ operation: "configure", cause }),
    }),
    (files) => Effect.promise(() => files.close()).pipe(Effect.ignore({ log: true })),
  );
  return ArtifactStore.of({
    selection,
    webAsset: Effect.fn("ArtifactStore.webAsset")((digest, path) =>
      Effect.tryPromise({
        try: () => files.webAsset(digest, path),
        catch: (cause) => new PluginArtifactError({ operation: "load", cause }),
      }),
    ),
    nodeEntry: Effect.fn("ArtifactStore.nodeEntry")((release: ArtifactRelease) =>
      Effect.tryPromise({
        try: () => files.nodeEntry(release),
        catch: (cause) => new PluginArtifactError({ operation: "load", cause }),
      }),
    ),
    resourceRoot: Effect.fn("ArtifactStore.resourceRoot")((release) =>
      Effect.try({
        try: () => {
          const root = files.resourceRoot(release);
          if (root === undefined) throw new Error("The release has no installed resources.");
          return root;
        },
        catch: (cause) => new PluginArtifactError({ operation: "resources", cause }),
      }),
    ),
    collect: Effect.fn("ArtifactStore.collect")(() =>
      Effect.tryPromise({
        try: () => files.collect(),
        catch: (cause) => new PluginArtifactError({ operation: "collect", cause }),
      }),
    ),
  });
});

export const resolveNodeEntry = Effect.fn("ArtifactStore.resolveNodeEntry")(function* <
  Release extends ArtifactRelease & {
    readonly artifacts: { readonly node: { readonly entry: string } };
  },
>(release: Release, selected?: Option.Option<ArtifactStore["Service"]>) {
  const store = selected ?? (yield* Effect.serviceOption(ArtifactStore));
  if (Option.isNone(store)) return release;
  const entry = yield* store.value.nodeEntry(release);
  return {
    ...release,
    artifacts: { ...release.artifacts, node: { ...release.artifacts.node, entry } },
  };
});

/** @public */
export const layerFromLock = (
  root: string,
  lock: unknown,
  seedRoot?: string,
  selection: SelectionEnvironment = {},
) => Layer.effect(ArtifactStore, make(root, lock, seedRoot, selection));

export const selectedEnvironment = Effect.gen(function* () {
  const environment = yield* HostProcess.Environment;
  const store = yield* Effect.serviceOption(ArtifactStore);
  return Option.isSome(store)
    ? resolvePluginEnvironment(store.value.selection, environment)
    : environment;
});

const decodeLock = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const discoverCliStore = Effect.fn("ArtifactStore.discoverCliStore")(function* () {
  if (!(yield* HostProcess.IsExecutable)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const executable = yield* HostProcess.ExecutablePath;
  const root = path.join(path.dirname(executable), "plugin-artifacts");
  const lstat = (file: string) =>
    fs.lstat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      Effect.mapError((cause) => new PluginArtifactError({ operation: "configure", cause })),
    );
  if ((yield* lstat(root))?.type !== "Directory") return undefined;
  // An adjacent store opts in through its packaged selection, bound to the archive's lock.
  const selection = yield* lstat(path.join(root, "selection.json"));
  if (selection === undefined) return undefined;
  if (selection.type !== "File" || (yield* lstat(path.join(root, "lock.json")))?.type !== "File")
    return yield* new PluginArtifactError({
      operation: "configure",
      cause: new Error("The packaged CLI plugin store requires regular selection and lock files."),
    });
  return root;
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const root = environment.T3CODE_PLUGIN_ARTIFACT_STORE?.trim() || undefined;
    const explicitPackaged = environment.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE?.trim() || undefined;
    let configured = environment.T3CODE_PLUGIN_ARTIFACT_LOCK?.trim() || undefined;
    const packaged =
      explicitPackaged ?? (root || configured ? undefined : yield* discoverCliStore());
    const store = root ?? packaged;
    if (store === undefined) {
      if (configured === undefined) return Layer.empty;
      return yield* new PluginArtifactError({
        operation: "configure",
        cause: new Error("An artifact lock requires a store."),
      });
    }
    const path = yield* Path.Path;
    if (configured === undefined) {
      const fs = yield* FileSystem.FileSystem;
      configured = yield* fs.readFileString(path.join(store, "lock.json")).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound" && root === undefined,
          () => Effect.undefined,
        ),
        Effect.mapError((cause) => new PluginArtifactError({ operation: "configure", cause })),
      );
    }
    if (configured === undefined) return Layer.empty;
    const lock = yield* decodeLock(configured).pipe(
      Effect.mapError((cause) => new PluginArtifactError({ operation: "configure", cause })),
    );
    const selection = yield* readArtifactSelection(store).pipe(
      Effect.mapError((cause) => new PluginArtifactError({ operation: "configure", cause })),
    );
    if (root) return layerFromLock(root, lock, undefined, selection);
    const config = yield* ServerConfig.ServerConfig;
    return layerFromLock(path.join(config.stateDir, "plugin-artifacts"), lock, store, selection);
  }),
);
