import { PluginOperationJson } from "@t3tools/contracts/plugins";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  FeatureResourceDeclaration,
  FeatureResourceError,
  featureResourceDirectory,
  MAX_FEATURE_SCRIPT_BYTES,
} from "@t3tools/plugin-api/feature-resources";
import { readPluginFile } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import * as ProcessRunner from "../processRunner.ts";
import { resolvePluginNodeProcess } from "./pluginNodeProcess.ts";

type Json = typeof PluginOperationJson.Type;
export interface BoundTaskResources {
  readonly run: (
    localId: string,
    input: Json,
    active: Effect.Effect<boolean>,
  ) => Effect.Effect<Json, FeatureResourceError>;
}

export class FeatureTaskResources extends Context.Service<
  FeatureTaskResources,
  {
    readonly bind: (
      release: FeaturePluginIdentity,
      declarations: ReadonlyArray<FeatureResourceDeclaration>,
      root: string,
    ) => Effect.Effect<BoundTaskResources, FeatureResourceError>;
  }
>()("t3/plugins/FeatureTaskResources") {}

const json = Schema.fromJsonString(PluginOperationJson);
const encode = Schema.encodeEffect(json);
const decode = Schema.decodeUnknownEffect(json);
const validateResources = Schema.decodeUnknownEffect(Schema.Array(FeatureResourceDeclaration));
const validate = Schema.decodeUnknownEffect(PluginOperationJson);
const encoder = new TextEncoder();
const failure = (code: FeatureResourceError["code"]) =>
  // oxlint-disable-next-line t3code/require-error-cause -- Paths and process output are private to the host.
  Effect.mapError(() => new FeatureResourceError({ code }));

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const runner = yield* ProcessRunner.ProcessRunner;
  const node = yield* resolvePluginNodeProcess();
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const { SystemRoot } = yield* HostProcess.Environment;

  const read = Effect.fn("FeatureTaskResources.read")(function* (
    directory: string,
    resource: FeatureResourceDeclaration,
  ) {
    const file = path.join(directory, resource.path);
    if ((yield* fs.realPath(file)) !== file)
      return yield* new FeatureResourceError({ code: "integrity" });
    const bytes = yield* readPluginFile(file, MAX_FEATURE_SCRIPT_BYTES).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    if ((yield* digest.digestHex(Digest.sha256, bytes)) !== resource.sha256)
      return yield* new FeatureResourceError({ code: "integrity" });
    return bytes;
  }, failure("integrity"));

  const bind = Effect.fn("FeatureTaskResources.bind")(function* (
    release: FeaturePluginIdentity,
    declarations: ReadonlyArray<FeatureResourceDeclaration>,
    root: string,
  ) {
    const directory = path.resolve(
      root,
      featureResourceDirectory(release.pluginId, release.releaseId),
    );
    const resources = new Map<string, FeatureResourceDeclaration>();
    for (const resource of yield* validateResources(declarations).pipe(failure("integrity"))) {
      if (
        !resource.platforms.some((os) => os === platform) ||
        !resource.architectures.some((cpu) => cpu === architecture)
      ) {
        return yield* new FeatureResourceError({ code: "incompatible" });
      }
      yield* read(directory, resource);
      resources.set(resource.localId, Object.freeze({ ...resource }));
    }
    const run = Effect.fn("FeatureTaskResources.run")(function* (
      localId: string,
      input: Json,
      active: Effect.Effect<boolean>,
    ) {
      const resource = resources.get(localId);
      if (!resource) return yield* new FeatureResourceError({ code: "unavailable" });
      const stdin = yield* validate(input).pipe(Effect.flatMap(encode), failure("invalid-input"));
      if (encoder.encode(stdin).length > resource.maxInputBytes)
        return yield* new FeatureResourceError({ code: "invalid-input" });
      const source = yield* read(directory, resource);
      const temporary = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-task-" })
        .pipe(failure("internal"));
      const script = path.join(temporary, "helper.mjs");
      yield* fs.writeFile(script, source, { flag: "wx", mode: 0o400 }).pipe(failure("internal"));
      if (!(yield* active)) return yield* new FeatureResourceError({ code: "stale" });
      const output = yield* runner
        .run({
          command: node.command,
          args: [...node.args, script],
          cwd: temporary,
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            ...(platform === "win32" && SystemRoot !== undefined ? { SystemRoot } : {}),
          },
          extendEnv: false,
          stdin,
          maxOutputBytes: resource.maxOutputBytes,
          outputMode: "error",
          timeout: resource.timeoutMs,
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
      if (output.code !== 0) return yield* new FeatureResourceError({ code: "process" });
      if (output.stdoutInvalidUtf8 || output.stderrInvalidUtf8)
        return yield* new FeatureResourceError({ code: "invalid-output" });
      return yield* decode(output.stdout).pipe(failure("invalid-output"));
    }, Effect.scoped);
    return { run };
  });
  return FeatureTaskResources.of({ bind });
});

export const layer = Layer.effect(FeatureTaskResources, make).pipe(
  Layer.provide(ProcessRunner.layer),
);
