import { PluginOperationInput, type PluginIntelligenceCapability } from "@t3tools/contracts";
import type { InstalledFeatureRelease } from "@t3tools/plugin-api/feature-release";
import { ProviderInstallationError, readPluginFile } from "@t3tools/plugin-api/installation";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const id = Schema.optionalKey(PluginOperationInput.fields.pluginId);
const Choices = Schema.Struct({ code: id, memory: id, summaries: id });
type Choices = typeof Choices.Type;
const file = Schema.fromJsonString(Schema.Struct({ format: Schema.Literal(1), choices: Choices }));
const decode = Schema.decodeUnknownEffect(file);
const encode = Schema.encodeEffect(file);

export const unreadable = "(unreadable)";
export const unavailableChoices = { code: unreadable, memory: unreadable, summaries: unreadable };

export class AtStartup extends Context.Reference<Choices | undefined>(
  "t3/plugins/IntelligencePlugins.AtStartup",
  { defaultValue: () => undefined },
) {}

export const read = Effect.fn("IntelligencePlugins.read")(function* (root: string) {
  const path = (yield* Path.Path).join(root, "intelligence.json");
  return yield* readPluginFile(path, 4096).pipe(
    Effect.flatMap((bytes) =>
      decode(new TextDecoder().decode(bytes), { onExcessProperty: "error" }),
    ),
    Effect.map(({ choices }) => choices),
    Effect.catch((cause) =>
      cause._tag === "PlatformError" && cause.reason._tag === "NotFound"
        ? Effect.succeed<Choices>({})
        : Effect.fail(
            new ProviderInstallationError({
              problem: `Cannot read ${path}. Restore the file or remove it to reset the code, memory and summary choices.`,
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

export function resolve(environment: NodeJS.ProcessEnv, saved: Choices = {}) {
  const project = environment.T3CODE_PROJECT_CODE_PLUGIN?.trim();
  const thread = environment.T3CODE_THREAD_CODE_PLUGIN?.trim();
  const memory = environment.T3CODE_PROJECT_MEMORY_PLUGIN?.trim();
  const summaries = environment.T3CODE_CONVERSATION_SUMMARY_PLUGIN?.trim();
  const legacyMemory =
    environment.T3CODE_PROJECT_MEMORY_PLAN !== undefined ||
    environment.T3CODE_PROJECT_MEMORY_CURATION_PLAN !== undefined;
  const installed = environment.T3CODE_FEATURE_PLUGINS === undefined ? saved : {};
  return {
    code: {
      pluginId: project || thread || installed.code,
      overridden: Boolean(project || thread),
      includeProject: Boolean(project || !thread),
    },
    memory: {
      pluginId: memory || (legacyMemory ? undefined : installed.memory),
      overridden: Boolean(memory || legacyMemory),
    },
    summaries: { pluginId: summaries || installed.summaries, overridden: Boolean(summaries) },
  };
}

export const selected = Effect.gen(function* () {
  return resolve(yield* HostProcess.Environment, yield* AtStartup);
});

export const codePlugin = Effect.map(selected, ({ code: { pluginId, includeProject } }) =>
  pluginId ? { pluginId, includeProject } : undefined,
);

export function supports(
  release: InstalledFeatureRelease,
  capability: PluginIntelligenceCapability,
) {
  if (!("operations" in release)) return false;
  const provides = (id: string, scope: "project" | "thread") =>
    release.providedServices?.filter(
      ({ token }) =>
        token.id === id &&
        token.version === "1" &&
        token.target === "node" &&
        token.scope === scope,
    ).length === 1;
  switch (capability) {
    case "memory":
      return provides("t3/project-memory-plan", "project");
    case "summaries":
      return (
        provides("t3/conversation-summary-plan", "thread") &&
        provides("t3/conversation-summary-retrieval", "project")
      );
    case "code":
      return Boolean(
        release.tools?.some(
          (tool) =>
            tool.localId === "code-query" &&
            tool.access === "read" &&
            tool.operationId === "code-query",
        ) &&
        release.operations.some(
          (op) =>
            op.localId === "code-query" &&
            op.access === "read" &&
            op.version === "1" &&
            op.scope === "thread",
        ) &&
        release.projectWorkers?.some(
          (worker) =>
            worker.localId === "project" &&
            worker.resources?.some((resource) => resource.localId === "engine"),
        ),
      );
  }
}
