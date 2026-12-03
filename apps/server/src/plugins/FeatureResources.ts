import { PluginOperationJson } from "@t3tools/contracts";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  FeatureResourceDeclaration,
  FeatureResourceError,
  assertFeatureResourcePaths,
  featureResourceDirectory,
  FeatureResources as PublicFeatureResources,
} from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import * as ProcessRunner from "../processRunner.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

interface ResourceSelection extends FeaturePluginIdentity {
  readonly resources?: ReadonlyArray<FeatureResourceDeclaration>;
}

export class FeatureResources extends Context.Service<
  FeatureResources,
  {
    readonly bind: (
      release: ResourceSelection,
      isCurrent: () => boolean,
    ) => Effect.Effect<PublicFeatureResources["Service"], FeatureResourceError>;
  }
>()("t3/plugins/FeatureResources") {}

const MAX_SCRIPT_BYTES = 65_536;
const decodeInput = Schema.decodeUnknownEffect(PluginOperationJson);
const encodeInput = Schema.encodeEffect(Schema.fromJsonString(PluginOperationJson));
const decodeOutput = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginOperationJson));
const decodeDeclarations = Schema.decodeUnknownEffect(Schema.Array(FeatureResourceDeclaration));

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const root = yield* ResourceRoot;
  const artifacts = yield* Effect.serviceOption(ArtifactStore.ArtifactStore);
  const nodeExecutable = resolveNodeExecutable("Plugin helpers", environment).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })),
  );

  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  const readResource = Effect.fn("FeatureResources.readResource")(function* (
    release: ResourceSelection,
    declaration: FeatureResourceDeclaration,
  ) {
    const selectedRoot = Option.isSome(artifacts)
      ? yield* artifacts.value
          .resourceRoot(release)
          .pipe(Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })))
      : root;
    if (!selectedRoot) return yield* new FeatureResourceError({ code: "unavailable" });
    const directory = yield* fs
      .realPath(selectedRoot)
      .pipe(Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })));
    const releaseRoot = Option.isSome(artifacts)
      ? directory
      : yield* fs
          .realPath(
            path.join(directory, featureResourceDirectory(release.pluginId, release.releaseId)),
          )
          .pipe(Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })));
    const resource = yield* fs
      .realPath(path.join(releaseRoot, declaration.path))
      .pipe(Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })));
    if (!within(directory, releaseRoot) || !within(releaseRoot, resource)) {
      return yield* new FeatureResourceError({ code: "integrity" });
    }
    const file = yield* fs
      .open(resource, { flag: "r" })
      .pipe(Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })));
    const info = yield* file.stat.pipe(
      Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })),
    );
    if (info.type !== "File") return yield* new FeatureResourceError({ code: "integrity" });
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const chunk = yield* file
        .readAlloc(MAX_SCRIPT_BYTES + 1 - length)
        .pipe(Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })));
      if (Option.isNone(chunk)) break;
      length += chunk.value.byteLength;
      if (length > MAX_SCRIPT_BYTES) return yield* new FeatureResourceError({ code: "integrity" });
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const checksum = yield* digest
      .digest(Digest.sha256, bytes)
      .pipe(Effect.mapError(() => new FeatureResourceError({ code: "internal" })));
    if (Hex.encode(checksum) !== declaration.sha256) {
      return yield* new FeatureResourceError({ code: "integrity" });
    }
    return bytes;
  }, Effect.scoped);

  const bind = Effect.fn("FeatureResources.bind")(function* (
    selection: ResourceSelection,
    isCurrent: () => boolean,
  ) {
    const declarations = yield* decodeDeclarations(selection.resources ?? []).pipe(
      Effect.mapError(() => new FeatureResourceError({ code: "incompatible" })),
    );
    yield* Effect.try({
      try: () => assertFeatureResourcePaths(declarations),
      catch: () => new FeatureResourceError({ code: "incompatible" }),
    });
    const resources = new Map<string, FeatureResourceDeclaration>();
    const release = Object.freeze({
      pluginId: selection.pluginId,
      releaseId: selection.releaseId,
      hostApiVersion: selection.hostApiVersion,
    });
    for (const declaration of declarations) {
      if (resources.has(declaration.localId)) {
        return yield* new FeatureResourceError({ code: "incompatible" });
      }
      if (
        !declaration.platforms.some((target) => target === platform) ||
        !declaration.architectures.some((target) => target === architecture)
      ) {
        return yield* new FeatureResourceError({ code: "incompatible" });
      }
      yield* readResource(release, declaration);
      resources.set(declaration.localId, Object.freeze({ ...declaration }));
    }
    if (resources.size > 0) yield* nodeExecutable;
    const run = Effect.fn("FeatureResources.run")(function* (
      localId: string,
      input: typeof PluginOperationJson.Type,
    ) {
      if (!isCurrent()) return yield* new FeatureResourceError({ code: "stale" });
      const declaration = resources.get(localId);
      if (declaration === undefined)
        return yield* new FeatureResourceError({ code: "unavailable" });
      const value = yield* decodeInput(input).pipe(
        Effect.mapError(() => new FeatureResourceError({ code: "invalid-input" })),
      );
      const stdin = yield* encodeInput(value).pipe(
        Effect.mapError(() => new FeatureResourceError({ code: "invalid-input" })),
      );
      if (new TextEncoder().encode(stdin).byteLength > declaration.maxInputBytes) {
        return yield* new FeatureResourceError({ code: "invalid-input" });
      }
      const source = yield* readResource(release, declaration);
      const executable = yield* nodeExecutable;
      const temporary = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-plugin-helper-" })
        .pipe(Effect.mapError(() => new FeatureResourceError({ code: "internal" })));
      const script = path.join(temporary, "helper.mjs");
      // Execute the verified bytes, so replacing the staged source after validation cannot change this call.
      yield* fs
        .writeFile(script, source, { mode: 0o600 })
        .pipe(Effect.mapError(() => new FeatureResourceError({ code: "internal" })));
      if (!isCurrent()) return yield* new FeatureResourceError({ code: "stale" });
      const output = yield* runner
        .run({
          command: executable,
          args: ["--", script],
          cwd: temporary,
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            ...(platform === "win32" && environment.SystemRoot !== undefined
              ? { SystemRoot: environment.SystemRoot }
              : {}),
          },
          extendEnv: false,
          stdin,
          maxOutputBytes: declaration.maxOutputBytes,
          outputMode: "error",
          timeout: declaration.timeoutMs,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new FeatureResourceError({
                code:
                  error._tag === "ProcessTimeoutError"
                    ? "deadline"
                    : error._tag === "ProcessOutputLimitError"
                      ? "output-limit"
                      : "process",
              }),
          ),
        );
      if (!isCurrent()) return yield* new FeatureResourceError({ code: "stale" });
      if (output.code !== 0) return yield* new FeatureResourceError({ code: "process" });
      if (output.stdoutInvalidUtf8 || output.stderrInvalidUtf8) {
        return yield* new FeatureResourceError({ code: "invalid-output" });
      }
      return yield* decodeOutput(output.stdout).pipe(
        Effect.mapError(() => new FeatureResourceError({ code: "invalid-output" })),
      );
    }, Effect.scoped);
    return PublicFeatureResources.of({ run });
  });

  return FeatureResources.of({ bind });
});

const ResourceRoot = Context.Reference<string | undefined>("t3/plugins/FeatureResources/Root", {
  defaultValue: () => undefined,
});

export const layerFromRoot = (root: string | undefined) =>
  Layer.effect(FeatureResources, make).pipe(Layer.provide(Layer.succeed(ResourceRoot, root)));

export const layer = Layer.unwrap(
  Effect.map(HostProcess.Environment, (environment) =>
    layerFromRoot(environment.T3CODE_PLUGIN_RESOURCE_ROOT?.trim() || undefined),
  ),
);
