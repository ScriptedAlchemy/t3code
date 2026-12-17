import { PluginOperationJson } from "@t3tools/contracts";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  FeatureProjectWorkerResources,
  validateFeatureProjectWorkerDeclaration,
  type FeatureProjectWorker,
  type FeatureProjectWorkerDeclaration,
  type FeatureProjectWorkerResource,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  FeatureResourceError,
  featureResourceDirectory,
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
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import * as ProcessRunner from "../processRunner.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

export interface PreparedWorkerResources {
  readonly bind: (
    worker: FeatureProjectWorker["Service"],
    isCurrent: () => boolean,
    owner: Scope.Scope,
  ) => FeatureProjectWorkerResources["Service"];
}
export class FeatureWorkerResources extends Context.Service<
  FeatureWorkerResources,
  {
    readonly prepare: (
      release: FeaturePluginIdentity,
      declaration: FeatureProjectWorkerDeclaration,
    ) => Effect.Effect<PreparedWorkerResources, FeatureResourceError, Scope.Scope>;
  }
>()("t3/plugins/FeatureWorkerResources") {}

const decodeInput = Schema.decodeUnknownEffect(PluginOperationJson);
const encodeInput = Schema.encodeEffect(Schema.fromJsonString(PluginOperationJson));
const encodeEnvelope = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(PluginOperationJson));
const validateWorkerInput = <A>(effect: Effect.Effect<A, Schema.SchemaError>) =>
  effect.pipe(
    Effect.tapError((error) =>
      Effect.logDebug("Invalid project worker resource input", { issue: error.issue._tag }),
    ),
    Effect.mapError(() => new FeatureResourceError({ code: "invalid-input" })),
  );
const isResourceError = Schema.is(FeatureResourceError);
const normalizeError = (cause: unknown) =>
  isResourceError(cause) ? cause : new FeatureResourceError({ code: "internal" });
const ResourceRoot = Context.Reference<string | undefined>(
  "t3/plugins/FeatureWorkerResources/Root",
  { defaultValue: () => undefined },
);

const frames = (source: Stream.Stream<Uint8Array, FeatureResourceError>, maxBytes: number) =>
  Stream.unwrap(
    Effect.sync(() => {
      let parts: Uint8Array[] = [];
      let bytes = 0;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const append = (part: Uint8Array) => {
        bytes += part.byteLength;
        if (bytes > maxBytes) throw new FeatureResourceError({ code: "output-limit" });
        if (part.byteLength > 0) parts.push(part.slice());
      };
      return source.pipe(
        Stream.mapEffect((chunk) =>
          Effect.try({
            try: () => {
              const values: Array<typeof PluginOperationJson.Type> = [];
              let start = 0;
              for (let index = 0; index < chunk.length; index++) {
                if (chunk[index] !== 10) continue;
                append(chunk.subarray(start, index));
                const value = new Uint8Array(bytes);
                let offset = 0;
                for (const part of parts) {
                  value.set(part, offset);
                  offset += part.length;
                }
                values.push(decodeFrame(decoder.decode(value)));
                parts = [];
                bytes = 0;
                start = index + 1;
              }
              append(chunk.subarray(start));
              return values;
            },
            catch: (cause) =>
              isResourceError(cause) ? cause : new FeatureResourceError({ code: "invalid-output" }),
          }),
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.concat(
          Stream.fromEffectDrain(
            Effect.suspend(() =>
              bytes === 0
                ? Effect.void
                : Effect.fail(new FeatureResourceError({ code: "invalid-output" })),
            ),
          ),
        ),
      );
    }),
  );

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const processes = yield* ProcessRunner.ProcessStreams;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const root = yield* ResourceRoot;
  const artifacts = yield* Effect.serviceOption(ArtifactStore.ArtifactStore);
  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const prepare = Effect.fn("FeatureWorkerResources.prepare")(function* (
    release: FeaturePluginIdentity,
    declaration: FeatureProjectWorkerDeclaration,
  ) {
    yield* Effect.try({
      try: () => validateFeatureProjectWorkerDeclaration(declaration),
      catch: () => new FeatureResourceError({ code: "incompatible" }),
    });
    const all = declaration.resources ?? [];
    const selected = all.filter(
      (entry) =>
        entry.platforms.some((target) => target === platform) &&
        entry.architectures.some((target) => target === architecture),
    );
    if (new Set(all.map((entry) => entry.localId)).size !== selected.length)
      return yield* new FeatureResourceError({ code: "incompatible" });
    if (platform === "win32" && selected.some((entry) => entry.kind === "native-worker"))
      return yield* new FeatureResourceError({ code: "incompatible" });
    const resources = new Map<
      string,
      { readonly declaration: FeatureProjectWorkerResource; readonly path: string }
    >();
    if (selected.length > 0) {
      const selectedRoot = Option.isSome(artifacts)
        ? yield* artifacts.value.resourceRoot(release).pipe(
            Effect.tapError((error) =>
              Effect.logDebug("Project worker resource root unavailable", {
                operation: error.operation,
              }),
            ),
            Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })),
          )
        : root;
      if (selectedRoot === undefined)
        return yield* new FeatureResourceError({ code: "unavailable" });
      const directory = yield* fs.realPath(selectedRoot);
      const releaseRoot = Option.isSome(artifacts)
        ? directory
        : yield* fs.realPath(
            path.join(directory, featureResourceDirectory(release.pluginId, release.releaseId)),
          );
      if (!within(directory, releaseRoot))
        return yield* new FeatureResourceError({ code: "integrity" });
      const staged = yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-worker-" });
      for (const entry of selected) {
        const pathname = yield* fs.realPath(path.join(releaseRoot, entry.path));
        if (!within(releaseRoot, pathname))
          return yield* new FeatureResourceError({ code: "integrity" });
        const bytes = yield* Effect.gen(function* () {
          const file = yield* fs.open(pathname, { flag: "r" });
          const info = yield* file.stat;
          if (
            info.type !== "File" ||
            Number(info.size) !== entry.size ||
            (info.mode & 0o6000) !== 0 ||
            (entry.kind === "native-worker" && (info.mode & 0o111) !== 0o111)
          )
            return yield* new FeatureResourceError({ code: "integrity" });
          const buffer = new Uint8Array(entry.size);
          let offset = 0;
          while (true) {
            const chunk = yield* file.readAlloc(Math.min(65_536, entry.size + 1 - offset));
            if (Option.isNone(chunk)) break;
            if (offset + chunk.value.length > entry.size)
              return yield* new FeatureResourceError({ code: "integrity" });
            buffer.set(chunk.value, offset);
            offset += chunk.value.length;
          }
          if (offset !== entry.size) return yield* new FeatureResourceError({ code: "integrity" });
          const checksum = Hex.encode(yield* digest.digest(Digest.sha256, buffer));
          if (checksum !== entry.sha256)
            return yield* new FeatureResourceError({ code: "integrity" });
          return buffer;
        }).pipe(Effect.scoped);
        const target = path.join(staged, entry.path);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFile(target, bytes, {
          mode: entry.kind === "native-worker" ? 0o500 : 0o400,
        });
        resources.set(entry.localId, { declaration: entry, path: target });
      }
    }
    const node = selected.some((entry) => entry.kind === "node-worker")
      ? yield* resolveNodeExecutable("Plugin helpers", environment).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.tapError((error) =>
            Effect.logDebug("Project worker Node executable unavailable", {
              errorType: error._tag,
            }),
          ),
          Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })),
        )
      : undefined;
    return {
      bind: (worker, isCurrent, owner) => {
        let active = 0;
        return FeatureProjectWorkerResources.of({
          dataPath: Effect.fn("FeatureProjectWorkerResources.dataPath")((localId) =>
            Effect.suspend(() => {
              const resource = resources.get(localId);
              return !isCurrent()
                ? Effect.fail(new FeatureResourceError({ code: "stale" }))
                : resource?.declaration.kind !== "data"
                  ? Effect.fail(new FeatureResourceError({ code: "unavailable" }))
                  : Effect.succeed(resource.path);
            }),
          ),
          open: (localId, input) =>
            Stream.unwrap(
              Effect.gen(function* () {
                if (!isCurrent()) return yield* new FeatureResourceError({ code: "stale" });
                const resource = resources.get(localId);
                if (resource === undefined || resource.declaration.kind === "data")
                  return yield* new FeatureResourceError({ code: "unavailable" });
                const value = yield* decodeInput(input).pipe(validateWorkerInput);
                const encoded = yield* encodeInput(value).pipe(validateWorkerInput);
                if (new TextEncoder().encode(encoded).length > resource.declaration.maxInputBytes)
                  return yield* new FeatureResourceError({ code: "invalid-input" });
                yield* Effect.acquireRelease(
                  Effect.suspend(() =>
                    active >= 2
                      ? Effect.fail(new FeatureResourceError({ code: "unavailable" }))
                      : Effect.sync(() => {
                          active += 1;
                        }),
                  ),
                  () =>
                    Effect.sync(() => {
                      active -= 1;
                    }),
                );
                const envelope = yield* encodeEnvelope({
                  format: 1,
                  project: worker.project,
                  workerId: worker.workerId,
                  generation: worker.generation,
                  cache: worker.cache,
                  input: value,
                }).pipe(validateWorkerInput);
                const stdin = envelope + "\n";
                if (
                  new TextEncoder().encode(stdin).length >
                  resource.declaration.maxInputBytes + 16_384
                )
                  return yield* new FeatureResourceError({ code: "invalid-input" });
                const stream = processes
                  .open(
                    {
                      command: resource.declaration.kind === "node-worker" ? node! : resource.path,
                      args:
                        resource.declaration.kind === "node-worker" ? ["--", resource.path] : [],
                      cwd: worker.project.workspaceRoot,
                      env: {
                        ...(resource.declaration.kind === "node-worker"
                          ? { ELECTRON_RUN_AS_NODE: "1" }
                          : {}),
                        ...(platform === "win32" && environment.SystemRoot !== undefined
                          ? { SystemRoot: environment.SystemRoot }
                          : {}),
                      },
                      extendEnv: false,
                      stdin,
                    },
                    owner,
                  )
                  .pipe(Stream.mapError(() => new FeatureResourceError({ code: "process" })));
                return frames(stream, resource.declaration.maxFrameBytes).pipe(
                  Stream.mapEffect((value) =>
                    isCurrent()
                      ? Effect.succeed(value)
                      : Effect.fail(new FeatureResourceError({ code: "stale" })),
                  ),
                );
              }),
            ),
        });
      },
    } satisfies PreparedWorkerResources;
  }, Effect.mapError(normalizeError));
  return FeatureWorkerResources.of({ prepare });
});

export const layerFromRoot = (root: string | undefined) =>
  Layer.effect(FeatureWorkerResources, make).pipe(Layer.provide(Layer.succeed(ResourceRoot, root)));
export const layer = Layer.unwrap(
  Effect.map(HostProcess.Environment, (environment) =>
    layerFromRoot(environment.T3CODE_PLUGIN_RESOURCE_ROOT?.trim() || undefined),
  ),
);
