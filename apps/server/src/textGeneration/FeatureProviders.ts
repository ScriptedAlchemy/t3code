import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type TextGenerationError,
} from "@t3tools/contracts";
import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as Registry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

interface Dispatch {
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly outputSchema: Schema.Codec<unknown, unknown>;
  readonly assertCurrent: () => Effect.Effect<void, FeatureGenerationError>;
}

// Plugin prompts must stay on the selected account even when a naming helper
// could fall back to a different model. Only expose routing IDs to the plugin.
export class FeatureProviders extends Context.Service<
  FeatureProviders,
  {
    readonly models: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ModelSelection>, FeatureGenerationError>;
    readonly generate: (
      request: Dispatch,
    ) => Effect.Effect<unknown, FeatureGenerationError | TextGenerationError>;
  }
>()("t3/textGeneration/FeatureProviders") {}

const make = Effect.gen(function* () {
  const registry = yield* Registry.ProviderInstanceRegistry;
  const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const unavailable = () => new FeatureGenerationError({ code: "unavailable", retryable: true });
  const readSettings = settings.getSettings.pipe(Effect.mapError(unavailable));
  const eligible = Effect.fn("FeatureProviders.eligible")(function* (
    instance: ProviderInstance,
    projectId: ProjectId,
    config: Effect.Success<typeof readSettings>,
  ) {
    const { instanceId } = instance;
    if (
      !instance.enabled ||
      !instance.textGeneration.generateFeature ||
      !resolveProjectProviderInstanceEnabled(config, projectId, instanceId)
    )
      return [];
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (
      snapshot.instanceId !== instanceId ||
      !snapshot.enabled ||
      !snapshot.installed ||
      snapshot.auth.status === "unauthenticated" ||
      snapshot.status === "error" ||
      snapshot.status === "disabled" ||
      !isProviderAvailable(snapshot) ||
      !isProviderTextGenerationCapable(snapshot)
    )
      return [];
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    return snapshot.models.flatMap(({ slug, supportsTextGeneration }) =>
      supportsTextGeneration === false || exhaustedUsageWindow(snapshot, now, slug)
        ? []
        : [{ instanceId, model: slug }],
    );
  });
  return FeatureProviders.of({
    models: Effect.fn("FeatureProviders.models")(function* (projectId) {
      const config = yield* readSettings;
      const instances = yield* registry.listInstances;
      return (yield* Effect.forEach(instances, (instance) =>
        eligible(instance, projectId, config),
      )).flat();
    }),
    generate: Effect.fn("FeatureProviders.generate")((request: Dispatch) =>
      gate.execute(
        request.modelSelection.instanceId,
        Effect.scoped(
          Effect.gen(function* () {
            const { modelSelection, projectId, prompt, outputSchema, assertCurrent } = request;
            const instance = yield* registry.getInstance(modelSelection.instanceId);
            if (
              !instance ||
              instance.instanceId !== modelSelection.instanceId ||
              !instance.textGeneration.generateFeature ||
              !(yield* eligible(instance, projectId, yield* readSettings)).some(
                ({ model }) => model === modelSelection.model,
              )
            ) {
              return yield* new FeatureGenerationError({ code: "unsupported", retryable: false });
            }
            const cwd = yield* fs
              .makeTempDirectoryScoped({ prefix: "t3-feature-" })
              .pipe(Effect.mapError(unavailable));
            yield* assertCurrent();
            if ((yield* registry.getInstance(modelSelection.instanceId)) !== instance)
              return yield* unavailable();
            return yield* instance.textGeneration.generateFeature({
              cwd,
              modelSelection,
              prompt,
              outputSchema,
            });
          }),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(FeatureProviders, make).pipe(
  Layer.provide(ProviderInstallationGate.layer),
);
