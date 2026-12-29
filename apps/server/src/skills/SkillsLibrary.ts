import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { SkillsLibraryError, SkillsLibraryStatus } from "@t3tools/contracts/server";
import { CodexSettings } from "@t3tools/contracts/settings";
import { defineFeatureService } from "@t3tools/plugin-api/feature-services";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { FeatureRuntime } from "../plugins/FeatureRuntime.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";

const codexDefaults = Schema.decodeSync(CodexSettings)({});
const pluginId = "t3/skills-library";
export const available = (catalog: ReadonlyArray<ServerFeaturePlugin>) =>
  catalog.some((entry) => entry.pluginId === pluginId && entry.available);

const service = defineFeatureService({
  id: "skills-library",
  version: "1",
  scope: "environment",
  target: "node",
  input: Schema.Struct({
    operation: Schema.Literals(["status", "apply", "detach", "finishDetach", "refresh"]),
    enabled: Schema.Boolean,
    home: Schema.String,
    stateDir: Schema.String,
    claudeHome: Schema.String,
    codexHome: Schema.String,
    instances: Schema.Array(
      Schema.Struct({
        driverKind: Schema.String,
        sharedSkillsDirectory: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  output: Schema.NullOr(SkillsLibraryStatus),
  error: SkillsLibraryError,
});

export class SkillsLibrary extends Context.Service<
  SkillsLibrary,
  {
    readonly status: Effect.Effect<SkillsLibraryStatus, SkillsLibraryError>;
    readonly refresh: Effect.Effect<SkillsLibraryStatus, SkillsLibraryError>;
  }
>()("t3/skills/SkillsLibrary") {}

const make = Effect.gen(function* () {
  const runtime = yield* FeatureRuntime;
  const unavailable = new SkillsLibraryError({ operation: "scan", path: pluginId });
  if (!runtime.catalog.some((entry) => entry.pluginId === pluginId)) {
    return SkillsLibrary.of({
      status: Effect.fail(unavailable),
      refresh: Effect.fail(unavailable),
    });
  }
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const claudeHome = yield* resolveClaudeHomePath({ homePath: "" }, environment);
  const { sharedHomePath: codexHome } = yield* resolveCodexHomeLayout({
    ...codexDefaults,
    homePath: environment.CODEX_HOME?.trim() ?? "",
  });
  const instances = registry.listInstances.pipe(
    Effect.map((entries) =>
      entries
        .filter((entry) => entry.enabled)
        .map(({ driverKind, sharedSkillsDirectory }) => ({
          driverKind,
          ...(sharedSkillsDirectory !== undefined && { sharedSkillsDirectory }),
        })),
    ),
  );
  const invoke = Effect.fn("SkillsLibrary.invoke")(function* (
    operation: (typeof service.input.Type)["operation"],
  ) {
    if (!runtime.invokeEnvironmentService || !available(runtime.catalog)) return yield* unavailable;
    const enabled = yield* settings.getSettings.pipe(
      Effect.map((s) => s.skillsLibraryEnabled),
      Effect.mapError(
        (cause) => new SkillsLibraryError({ operation: "scan", path: "settings", cause }),
      ),
    );
    return yield* runtime
      .invokeEnvironmentService(pluginId, "library", service, {
        operation,
        enabled,
        home,
        stateDir,
        claudeHome,
        codexHome,
        instances: yield* instances,
      })
      .pipe(
        Effect.mapError((error) => (error._tag === "SkillsLibraryError" ? error : unavailable)),
      );
  });
  const read = (operation: "status" | "refresh") =>
    invoke(operation).pipe(
      Effect.filterOrFail(
        (status) => status !== null,
        () => unavailable,
      ),
    );

  const logFailure = Effect.catch((error: SkillsLibraryError) =>
    Effect.logWarning("Skills library could not be updated", error),
  );
  const settingsChanges = yield* settings.subscribeChanges;
  const instanceChanges = yield* registry.subscribeChanges;
  let enabled = yield* settings.getSettings.pipe(
    Effect.map((s) => s.skillsLibraryEnabled),
    Effect.orElseSucceed(() => false),
  );
  let known = yield* instances;
  yield* runtime.catalogChanges.pipe(
    Stream.map(available),
    Stream.changes,
    Stream.runForEach((active) =>
      active ? invoke(enabled ? "apply" : "finishDetach").pipe(logFailure) : Effect.void,
    ),
    Effect.forkScoped,
  );
  yield* Stream.runForEach(settingsChanges, (next) => {
    if (next.skillsLibraryEnabled === enabled) return Effect.void;
    enabled = next.skillsLibraryEnabled;
    return available(runtime.catalog)
      ? invoke(enabled ? "apply" : "detach").pipe(logFailure)
      : Effect.void;
  }).pipe(Effect.forkScoped);
  yield* Stream.fromSubscription(instanceChanges).pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const current = yield* instances;
        if (Equal.equals(current, known)) return;
        known = current;
        if (enabled && available(runtime.catalog)) yield* invoke("apply").pipe(logFailure);
      }),
    ),
    Effect.forkScoped,
  );
  return SkillsLibrary.of({ status: read("status"), refresh: read("refresh") });
});

export const layer = Layer.effect(SkillsLibrary, make);
