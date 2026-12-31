import type { PluginIntelligenceCapability } from "@t3tools/contracts/pluginCatalog";
import { type FeatureOperationDeclaration, PluginOperationInput } from "@t3tools/contracts/plugins";
import type { InstalledFeatureRelease } from "@t3tools/plugin-api/feature-release";
import { ProviderInstallationError, readPluginFile } from "@t3tools/plugin-api/installation";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { clearedCodeSearch, failedWith, succeededWith } from "./codeSearchChoice.ts";

const id = Schema.optionalKey(PluginOperationInput.fields.pluginId);
const Choices = Schema.Struct({ code: id });
type Choices = typeof Choices.Type;
const file = Schema.fromJsonString(Schema.Struct({ format: Schema.Literal(1), choices: Choices }));
const decode = Schema.decodeUnknownEffect(file);
const encode = Schema.encodeEffect(file);

export const unreadable = "(unreadable)";
export const unavailableChoices = { code: unreadable };

export class AtStartup extends Context.Reference<Choices | undefined>(
  "t3/plugins/IntelligencePlugins.AtStartup",
  { defaultValue: () => undefined },
) {}

export const read = Effect.fn("IntelligencePlugins.read")(function* (root: string) {
  const path = (yield* Path.Path).join(root, "intelligence.json");
  return yield* readPluginFile(path, 4096).pipe(
    Effect.flatMap((bytes) => decode(new TextDecoder().decode(bytes))),
    Effect.map(({ choices }) => choices),
    Effect.catch((cause) =>
      cause._tag === "PlatformError" && cause.reason._tag === "NotFound"
        ? Effect.succeed<Choices>({})
        : Effect.fail(
            new ProviderInstallationError({
              problem: `Cannot read ${path}. Restore the file or remove it to reset the code choice.`,
              cause,
            }),
          ),
    ),
  );
});

// The feature installer holds the activation lock across the read, validation and replacement.
export const write = Effect.fn("IntelligencePlugins.write")(
  function* (root: string, choices: Choices) {
    const filePath = (yield* Path.Path).join(root, "intelligence.json");
    const contents = yield* encode({ format: 1, choices });
    yield* writeFileStringAtomically({ filePath, contents, mode: 0o600 });
  },
  Effect.mapError(
    (cause) => new ProviderInstallationError({ problem: "Cannot save plugin choices.", cause }),
  ),
);

export const canReset = (error: ProviderInstallationError) => Schema.isSchemaError(error.cause);

// Recheck under the activation lock. A stale request must never reset repaired choices.
export const resetInvalid = Effect.fn("IntelligencePlugins.resetInvalid")(function* (root: string) {
  const result = yield* Effect.result(read(root));
  if (result._tag === "Success") {
    return yield* new ProviderInstallationError({
      problem: "The project intelligence settings have changed. Refresh the list and try again.",
    });
  }
  if (!canReset(result.failure)) return yield* result.failure;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeTempDirectory({ directory: root, prefix: "intelligence-backup-" }).pipe(
    Effect.flatMap((backup) =>
      fs.rename(path.join(root, "intelligence.json"), path.join(backup, "intelligence.json")),
    ),
    Effect.mapError(
      (cause) =>
        new ProviderInstallationError({
          problem: "Cannot back up intelligence.json. The settings have not been reset.",
          cause,
        }),
    ),
  );
});

export const forget = Effect.fn("IntelligencePlugins.forget")(function* (
  root: string,
  changed: ReadonlySet<string>,
) {
  const result = yield* Effect.result(read(root));
  if (result._tag === "Failure") {
    // Invalid content cannot select a plugin. A temporary I/O failure could hide a valid choice.
    if (canReset(result.failure)) return;
    return yield* result.failure;
  }
  const saved = result.success;
  const kept = Object.entries(saved).filter(([, pluginId]) => !changed.has(pluginId));
  if (kept.length !== Object.keys(saved).length) yield* write(root, Object.fromEntries(kept));
});

/**
 * Runs a plugin change and tells the user when it cleared the code search choice. `forget` runs
 * before the activation, so a change that fails can have cleared it too.
 */
export const withClearedNotice = Effect.fn("IntelligencePlugins.withClearedNotice")(function* <
  A,
  R,
>(root: string, change: Effect.Effect<A, ProviderInstallationError, R>) {
  const saved = read(root).pipe(Effect.map(({ code }) => code));
  const before = yield* saved.pipe(Effect.orElseSucceed(() => undefined));
  const result = yield* Effect.result(change);
  const after = yield* saved.pipe(Effect.orElseSucceed(() => before));
  const pluginId = clearedCodeSearch(before, after);
  const notice =
    pluginId &&
    `This change cleared your code search choice. After a restart, T3 Code no longer uses ${pluginId} for code search. To choose a plugin again, open it in Settings → Plugins, turn on "Code search in drafts and threads" and restart.`;
  if (result._tag === "Success") return succeededWith(result.success, notice || undefined);
  const { failure } = result;
  const problem = failedWith(failure.problem, notice || undefined);
  return yield* problem === failure.problem
    ? failure
    : new ProviderInstallationError({ problem, cause: failure });
});

export function resolve(environment: NodeJS.ProcessEnv, saved: Choices = {}) {
  const project = environment.T3CODE_PROJECT_CODE_PLUGIN?.trim();
  const installed = environment.T3CODE_FEATURE_PLUGINS === undefined ? saved : {};
  return {
    code: {
      pluginId: project || installed.code,
      overridden: Boolean(project),
    },
  };
}

const selected = Effect.gen(function* () {
  return resolve(yield* HostProcess.Environment, yield* AtStartup);
});

export const codePlugin = Effect.map(selected, ({ code }) => code.pluginId);

export const codeQuery = {
  localId: "code-query",
  version: "1",
  scope: "thread",
  access: "read",
} as const satisfies FeatureOperationDeclaration;

export const isCodeQuery = (op: FeatureOperationDeclaration) =>
  op.localId === codeQuery.localId &&
  op.access === codeQuery.access &&
  op.version === codeQuery.version &&
  op.scope === codeQuery.scope;

export function supports(
  release: InstalledFeatureRelease,
  capability: PluginIntelligenceCapability,
) {
  if (!("operations" in release)) return false;
  switch (capability) {
    case "code":
      return Boolean(
        release.operations.some(isCodeQuery) &&
        release.projectWorkers?.some(
          (worker) =>
            worker.localId === "project" &&
            worker.resources?.some((resource) => resource.localId === "engine"),
        ),
      );
  }
}
