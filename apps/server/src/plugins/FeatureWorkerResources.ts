import { PluginOperationJson } from "@t3tools/contracts/plugins";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import { expandFeatureWorkerResource } from "@t3tools/plugin-api/feature-installation";
import {
  validateFeatureProjectWorkerDeclaration,
  type FeatureProjectWorker,
  type FeatureProjectWorkerDeclaration,
  type FeatureProjectWorkerResource,
  type FeatureProjectWorkerResources,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  FeatureResourceError,
  featureResourceDirectory,
} from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";

import * as ServerConfig from "../config.ts";
import * as WorkerStaging from "./FeatureWorkerStaging.ts";
import { resolvePluginNodeProcess } from "./pluginNodeProcess.ts";
import * as WorkerProcessStreams from "./workerProcessStreams.ts";

type Json = typeof PluginOperationJson.Type;

export type BoundWorkerResources = FeatureProjectWorkerResources["Service"] & {
  /** Opens a query-v1 worker: launch envelope then lines on stdin; frames are newline-delimited JSON. */
  readonly openQuery: (
    localId: string,
    lines: Stream.Stream<string>,
  ) => Stream.Stream<Json, FeatureResourceError>;
  /** maxInputBytes of a current query-v1 worker resource, else undefined. */
  readonly queryInputLimit: (localId: string) => number | undefined;
};

export interface PreparedWorkerResources {
  readonly bind: (
    worker: FeatureProjectWorker["Service"],
    isCurrent: () => boolean,
    owner: Scope.Scope,
    verify?: Effect.Effect<void, FeatureResourceError>,
  ) => BoundWorkerResources;
}

export class FeatureWorkerResources extends Context.Service<
  FeatureWorkerResources,
  {
    readonly prepare: (
      release: FeaturePluginIdentity,
      declaration: FeatureProjectWorkerDeclaration,
      resourceRoot: string,
    ) => Effect.Effect<PreparedWorkerResources, FeatureResourceError, Scope.Scope>;
  }
>()("t3/plugins/FeatureWorkerResources") {}

const jsonLine = Schema.fromJsonString(PluginOperationJson);
const decodeInput = Schema.decodeUnknownEffect(PluginOperationJson);
const encodeInput = Schema.encodeEffect(jsonLine);
const decodeFrame = Schema.decodeUnknownSync(jsonLine);
const encodeEnvelope = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encoder = new TextEncoder();
const STAGE_WRITE_BYTES = 1 << 20;
const isResourceError = Schema.is(FeatureResourceError);
const invalidInput = () => new FeatureResourceError({ code: "invalid-input" });
const integrity = () => new FeatureResourceError({ code: "integrity" });

const frames = (source: Stream.Stream<Uint8Array, FeatureResourceError>, maxBytes: number) =>
  Stream.unwrap(
    Effect.sync(() => {
      const frame = new Uint8Array(maxBytes);
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let length = 0;
      const append = (bytes: Uint8Array) => {
        if (length + bytes.length > frame.length) {
          throw new FeatureResourceError({ code: "output-limit" });
        }
        frame.set(bytes, length);
        length += bytes.length;
      };
      return source.pipe(
        Stream.mapEffect((chunk) =>
          Effect.try({
            try: () => {
              const values: Json[] = [];
              let start = 0;
              for (let index = 0; index < chunk.length; index++) {
                if (chunk[index] !== 10) continue;
                append(chunk.subarray(start, index));
                values.push(decodeFrame(decoder.decode(frame.subarray(0, length))));
                length = 0;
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
              length === 0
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
  const processes = yield* WorkerProcessStreams.WorkerProcessStreams;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const uid = yield* HostProcess.UserId;
  const node = yield* resolvePluginNodeProcess();
  const configuration = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  // Other platforms do not scan native code by path, so their stages end with the process.
  const keptRoot =
    platform === "darwin"
      ? ((yield* WorkerStaging.KeptDirectory) ??
        (Option.isSome(configuration)
          ? path.join(configuration.value.stateDir, "plugin-worker-stages")
          : undefined))
      : undefined;
  if (keptRoot !== undefined) yield* WorkerStaging.removeUnusedStages(keptRoot);
  const realPath = (pathname: string) => fs.realPath(pathname).pipe(Effect.mapError(integrity));

  const fingerprint = (value: unknown) =>
    encodeEnvelope(value).pipe(
      Effect.flatMap((text) => digest.digestHex(Digest.sha256, encoder.encode(text))),
    );

  const verifiedBytes = Effect.fn("FeatureWorkerResources.verifiedBytes")(
    function* (
      filename: string,
      entry: { readonly size: number; readonly sha256: string },
      allowed: (info: FileSystem.File.Info) => boolean,
    ) {
      const eligible = (info: FileSystem.File.Info) =>
        info.type === "File" && info.size === BigInt(entry.size) && allowed(info);
      if (!eligible(yield* fs.lstat(filename))) return yield* integrity();
      const file = yield* fs.open(filename, { flag: "r", noFollow: platform !== "win32" });
      if (!eligible(yield* file.stat)) return yield* integrity();
      const buffer = new Uint8Array(entry.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = yield* file.read(buffer.subarray(length));
        if (count === 0) break;
        length += count;
      }
      if (length !== entry.size) return yield* integrity();
      const bytes = buffer.subarray(0, length);
      if ((yield* digest.digestHex(Digest.sha256, bytes)) !== entry.sha256) {
        return yield* integrity();
      }
      return bytes;
    },
    (effect) => effect.pipe(Effect.scoped, Effect.mapError(integrity)),
  );

  // Linux can throttle one huge write for longer than the plugin startup limit. The same bytes in
  // small writes finish in a fraction of a second.
  const writeStaged = Effect.fn("FeatureWorkerResources.writeStaged")(function* (
    filename: string,
    contents: Uint8Array,
    mode: number,
  ) {
    const file = yield* fs.open(filename, { flag: "wx", mode });
    for (let offset = 0; offset < contents.length; offset += STAGE_WRITE_BYTES) {
      yield* file.writeAll(contents.subarray(offset, offset + STAGE_WRITE_BYTES));
    }
  }, Effect.scoped);

  const stageResources = Effect.fn("FeatureWorkerResources.stageResources")(function* (
    resourceRoot: string,
    release: FeaturePluginIdentity,
    workerId: string,
    selected: ReadonlyMap<string, FeatureProjectWorkerResource>,
  ) {
    const resources = new Map<
      string,
      { declaration: FeatureProjectWorkerResource; path: string }
    >();
    if (selected.size === 0) return resources;
    const root = path.resolve(resourceRoot);
    if ((yield* realPath(root)) !== root) return yield* integrity();
    const directory = path.join(
      root,
      featureResourceDirectory(release.pluginId, release.releaseId),
    );
    if ((yield* realPath(directory)) !== directory) return yield* integrity();
    const files: Array<{
      readonly localId: string;
      readonly declaration: FeatureProjectWorkerResource;
      readonly bytes: Uint8Array;
      readonly path: string;
      readonly mode: number;
      /** Size and digest of the staged file, after any expansion. */
      readonly staged: { readonly size: number; readonly sha256: string };
    }> = [];
    for (const [localId, entry] of selected) {
      const filename = path.join(directory, entry.path);
      if ((yield* realPath(filename)) !== filename) return yield* integrity();
      const bytes = yield* verifiedBytes(
        filename,
        entry,
        (info) =>
          (info.mode & 0o6000) === 0 &&
          (entry.kind !== "native-worker" || (info.mode & 0o100) !== 0),
      );
      files.push({
        localId,
        declaration: entry,
        bytes,
        path: path.join("resources", entry.gzip ? entry.path.slice(0, -3) : entry.path),
        mode: entry.kind === "native-worker" ? 0o500 : 0o400,
        staged: entry.gzip ?? entry,
      });
    }

    const write = Effect.fn("FeatureWorkerResources.writeStage")(function* (stage: string) {
      for (const file of files) {
        const expansion = file.declaration.gzip;
        const contents = expansion
          ? yield* expandFeatureWorkerResource(file.bytes, expansion).pipe(
              Effect.provideService(Digest.Digest, digest),
              Effect.mapError(integrity),
            )
          : file.bytes;
        const target = path.join(stage, file.path);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 });
        yield* writeStaged(target, contents, file.mode);
      }
    });
    const verify = Effect.fn("FeatureWorkerResources.verifyStage")(function* (stage: string) {
      const expected = new Set<string>();
      for (const file of files) {
        for (let name = file.path; name !== "."; name = path.dirname(name)) expected.add(name);
      }
      const found = yield* fs.readDirectory(stage, { recursive: true });
      if (found.length !== expected.size || !found.every((name) => expected.has(name))) {
        return yield* integrity();
      }
      for (const file of files) {
        const target = path.join(stage, file.path);
        if ((yield* realPath(target)) !== target) return yield* integrity();
        yield* verifiedBytes(
          target,
          file.staged,
          (info) =>
            (info.mode & 0o7777) === file.mode &&
            Option.getOrUndefined(info.uid) === uid &&
            Option.getOrUndefined(info.nlink) === 1n,
        );
      }
    });

    const temporary = WorkerStaging.stageDirectory().pipe(Effect.tap(write));
    // macOS scans native code on its first load from a new path, about a second for a large engine.
    const native = files.some(
      ({ declaration }) => declaration.gzip !== undefined || declaration.kind === "native-worker",
    );
    const stage = yield* (
      keptRoot !== undefined && native
        ? Effect.gen(function* () {
            const slot = yield* fingerprint([release.pluginId, workerId]);
            const key = yield* fingerprint(
              files.map((file) => [file.path, file.mode, file.staged.size, file.staged.sha256]),
            );
            return yield* WorkerStaging.keptStage({
              root: keptRoot,
              slot: slot.slice(0, 16),
              key,
              verify,
              write,
            });
          }).pipe(
            Effect.tapError((cause) =>
              Effect.logDebug("Staging worker resources for this process only", { cause }),
            ),
            Effect.catch(() => temporary),
          )
        : temporary
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    for (const { localId, declaration, path: relative } of files) {
      resources.set(localId, { declaration, path: path.join(stage, relative) });
    }
    return resources;
  });

  const prepare = Effect.fn("FeatureWorkerResources.prepare")(
    function* (
      release: FeaturePluginIdentity,
      declaration: FeatureProjectWorkerDeclaration,
      resourceRoot: string,
    ) {
      const incompatible = () => new FeatureResourceError({ code: "incompatible" });
      yield* Effect.try({
        try: () => validateFeatureProjectWorkerDeclaration(declaration),
        catch: incompatible,
      });
      const localIds = new Set<string>();
      const selected = new Map<string, FeatureProjectWorkerResource>();
      for (const entry of declaration.resources ?? []) {
        localIds.add(entry.localId);
        if (
          !entry.platforms.some((target) => target === platform) ||
          !entry.architectures.some((target) => target === architecture)
        ) {
          continue;
        }
        if (
          selected.has(entry.localId) ||
          (platform === "win32" && entry.kind === "native-worker")
        ) {
          return yield* incompatible();
        }
        selected.set(entry.localId, entry);
      }
      if (selected.size !== localIds.size) return yield* incompatible();
      const stageScope = yield* Scope.fork(yield* Effect.scope);
      const resources = yield* stageResources(
        resourceRoot,
        release,
        declaration.localId,
        selected,
      ).pipe(
        Scope.provide(stageScope),
        Effect.onError((cause) => Scope.close(stageScope, Exit.failCause(cause))),
      );
      return {
        bind: (worker, isCurrent, owner, verify = Effect.void) => {
          const current = () =>
            owner.state._tag !== "Closed" && stageScope.state._tag !== "Closed" && isCurrent();
          let active = 0;
          const open = (localId: string, input: Json, followup?: Stream.Stream<string>) =>
            Stream.unwrap(
              Effect.gen(function* () {
                if (!current()) return yield* new FeatureResourceError({ code: "stale" });
                const resource = resources.get(localId);
                if (
                  resource === undefined ||
                  resource.declaration.kind === "data" ||
                  resource.declaration.protocol !==
                    (followup === undefined ? undefined : "query-v1")
                ) {
                  return yield* new FeatureResourceError({ code: "unavailable" });
                }
                const { maxInputBytes, maxFrameBytes, kind } = resource.declaration;
                const value = yield* decodeInput(input).pipe(Effect.mapError(invalidInput));
                const encoded = yield* encodeInput(value).pipe(Effect.mapError(invalidInput));
                if (encoder.encode(encoded).length > maxInputBytes) return yield* invalidInput();
                yield* verify;
                if (!current()) return yield* new FeatureResourceError({ code: "stale" });
                const { environmentId, projectId, title, workspaceRoot, archived } = worker.project;
                const envelope = yield* encodeEnvelope({
                  format: 1,
                  project: { environmentId, projectId, title, workspaceRoot, archived },
                  workerId: worker.workerId,
                  generation: worker.generation,
                  cache: worker.cache,
                  input: value,
                }).pipe(Effect.mapError(invalidInput));
                const stdin = envelope + "\n";
                if (encoder.encode(stdin).length > maxInputBytes + 16_384)
                  return yield* invalidInput();
                yield* Effect.acquireRelease(
                  Effect.suspend(() => {
                    if (!current()) return Effect.fail(new FeatureResourceError({ code: "stale" }));
                    if (active >= 2)
                      return Effect.fail(new FeatureResourceError({ code: "unavailable" }));
                    active += 1;
                    return Effect.void;
                  }),
                  () =>
                    Effect.sync(() => {
                      active -= 1;
                    }),
                );
                const output = processes.open(
                  {
                    command: kind === "node-worker" ? node.command : resource.path,
                    args: kind === "node-worker" ? [...node.args, resource.path] : [],
                    cwd: workspaceRoot,
                    env: {
                      ...(kind === "node-worker" ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
                      ...(platform === "win32" && environment.SystemRoot !== undefined
                        ? { SystemRoot: environment.SystemRoot }
                        : {}),
                    },
                    stdin,
                    ...(followup === undefined ? {} : { followup }),
                  },
                  owner,
                );
                return frames(output, maxFrameBytes).pipe(
                  Stream.mapEffect((value) =>
                    current()
                      ? Effect.succeed(value)
                      : Effect.fail(new FeatureResourceError({ code: "stale" })),
                  ),
                );
              }),
            );
          return {
            open: (localId, input) => open(localId, input),
            openQuery: (localId, lines) => open(localId, null, lines),
            queryInputLimit: (localId) => {
              const resource = resources.get(localId)?.declaration;
              return current() && resource?.protocol === "query-v1"
                ? resource.maxInputBytes
                : undefined;
            },
            dataPath: Effect.fn("FeatureWorkerResources.dataPath")(function* (localId) {
              if (!current()) return yield* new FeatureResourceError({ code: "stale" });
              const resource = resources.get(localId);
              if (resource?.declaration.kind !== "data") {
                return yield* new FeatureResourceError({ code: "unavailable" });
              }
              return resource.path;
            }),
          };
        },
      } satisfies PreparedWorkerResources;
    },
    Effect.mapError((cause) =>
      isResourceError(cause) ? cause : new FeatureResourceError({ code: "internal" }),
    ),
  );
  return FeatureWorkerResources.of({ prepare });
});

export const layer = Layer.effect(FeatureWorkerResources, make).pipe(
  Layer.provide(WorkerProcessStreams.layer),
);
