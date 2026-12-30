import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ServerSettings as Settings,
  type TextGeneratorConfig,
  type TextGeneratorModel,
  TextGeneratorError,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
} from "./textGeneratorDrivers.ts";

/** A feature runner with the instructions saved on the same generator configuration it dispatches
 * with. */
export type FeatureRunner = TextGenerationOperations.Runner<"generateFeature"> & {
  readonly featureInstructions?: string;
  readonly isConfigCurrent?: () => boolean;
  readonly matchesConfig: (settings: Settings) => boolean;
  /** Fails once the generator's saved configuration differs. Check it in `beforeDispatch`. */
  readonly checkConfig: Effect.Effect<void, TextGenerationError>;
};

/** Text generators configured in settings: model APIs that generate text but cannot run agents. */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    /** The runner for a text generator id, or undefined when the id names no text generator. */
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    /** Runs each request's `beforeDispatch` after resolving credentials, immediately before sending. */
    readonly featureRunner: (id: ProviderInstanceId) => Effect.Effect<FeatureRunner | undefined>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
  }
>()("t3/textGeneration/TextGenerators") {}

interface CachedModels {
  readonly config: TextGeneratorConfig;
  readonly models: ReadonlyArray<TextGeneratorModel>;
}

/** The generator's name for messages: its label, else the host it reaches. */
const generatorLabel = (config: TextGeneratorConfig) => {
  if (config.label) return config.label;
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return "The model API";
  }
};

/** @public */
export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const modelCache = yield* Ref.make(new Map<ProviderInstanceId, CachedModels>());
  // Settings already drop saved generators under an allow-list; this stops unsaved ones too.
  const allowListed =
    settingsService.managedPolicy?.limits?.providers?.allowedDrivers !== undefined;

  const readConfig = Effect.fn("TextGenerators.readConfig")(function* (id: ProviderInstanceId) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TextGeneratorRequestError({
            detail: "Couldn't read this environment's settings.",
            cause,
          }),
      ),
    );
    return textGeneratorForSelection(settings, id);
  });

  const connect = Effect.fn("TextGenerators.connect")(function* (
    config: TextGeneratorConfig,
    onGuard?: (guard: SecretResolver.SecretGuard) => void,
  ) {
    const label = generatorLabel(config);
    const apiKey = yield* requireSettingsSecret(secrets, config.apiKey, onGuard).pipe(
      Effect.mapError((cause) => new TextGeneratorRequestError({ detail: cause.message, cause })),
    );
    return { baseUrl: config.baseUrl, apiKey, label } satisfies TextGeneratorConnection;
  });

  const runnerFor =
    (
      config: TextGeneratorConfig,
      connectionForRequest = connect(config),
      getGuard?: () => SecretResolver.SecretGuard | undefined,
    ): TextGenerationOperations.Runner<TextGenerationOperations.Operation> =>
    (request) => {
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const label = generatorLabel(config);
      return connectionForRequest.pipe(
        Effect.flatMap((connection) => {
          const guard = getGuard?.();
          const changed = () =>
            new TextGeneratorRequestError({ detail: "The model API key changed." });
          const generate = (request.beforeDispatch ?? Effect.void).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                if (guard && !guard.isCurrent()) return Effect.fail(changed());
                return driver.generate(
                  connection,
                  request.modelSelection.model,
                  request.prompt,
                  request.maxOutputTokens,
                  request.operation === "generateFeature"
                    ? {
                        isDispatchCurrent: guard
                          ? () => guard.isCurrent() && request.isDispatchCurrent?.() !== false
                          : request.isDispatchCurrent,
                      }
                    : undefined,
                );
              }),
            ),
          );
          return guard
            ? Effect.raceFirst(
                generate,
                guard.revoked.pipe(Effect.andThen(() => Effect.fail(changed()))),
              )
            : generate;
        }),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError((error) =>
          error._tag === "TextGenerationError"
            ? error
            : new TextGenerationError({
                operation: request.operation,
                detail: error.detail,
                ...(error.kind === undefined ? {} : { kind: error.kind }),
                cause: error,
              }),
        ),
        Effect.flatMap((text) => TextGenerationOperations.decodeJsonReply(request, label, text)),
      );
    };

  const runner = Effect.fn("TextGenerators.runner")(function* (id: ProviderInstanceId) {
    const config = yield* readConfig(id).pipe(Effect.orElseSucceed(() => undefined));
    if (config === undefined) return undefined;
    if (config.enabled) return runnerFor(config);
    return ((request) =>
      Effect.fail(
        new TextGenerationError({
          operation: request.operation,
          detail: `${generatorLabel(config)} is off. Turn it on in Settings → Providers.`,
        }),
      )) satisfies TextGenerationOperations.Runner<TextGenerationOperations.Operation>;
  });

  const featureRunner = Effect.fn("TextGenerators.featureRunner")(function* (
    id: ProviderInstanceId,
  ) {
    const config = yield* readConfig(id).pipe(Effect.orElseSucceed(() => undefined));
    if (!config?.enabled) return undefined;
    const changed = (cause?: TextGeneratorRequestError) =>
      new TextGenerationError({
        operation: "generateFeature",
        detail: cause?.detail ?? "The model API settings changed.",
        ...(cause && { cause }),
      });
    // File selection and its answer share a runner. Refreshing a named secret must
    // never send the selected files under a different account.
    let connected = false;
    let guard: SecretResolver.SecretGuard | undefined;
    const keyCurrent = () => guard?.isCurrent() !== false;
    const connection = yield* Effect.cached(
      connect(config, (current) => {
        guard = current;
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            connected = true;
          }),
        ),
      ),
    );
    const checkConfig = Effect.gen(function* () {
      const current = yield* readConfig(id).pipe(Effect.mapError(changed));
      if (!keyCurrent() || !Equal.equals(current, config)) return yield* changed();
      if (connected && isSecretReference(config.apiKey)) {
        const first = yield* connection.pipe(Effect.mapError(changed));
        const latest = yield* connect(config).pipe(Effect.mapError(changed));
        if (!keyCurrent() || latest.apiKey !== first.apiKey) return yield* changed();
      }
    });
    const matchesConfig = (settings: Settings) =>
      keyCurrent() && Equal.equals(textGeneratorForSelection(settings, id), config);
    return Object.assign(
      runnerFor(config, connection, () => guard),
      {
        checkConfig,
        matchesConfig,
        isConfigCurrent: () => {
          if (!keyCurrent()) return false;
          if (
            !Object.hasOwn(settingsService, "currentSettings") ||
            !settingsService.currentSettings
          )
            return true;
          const current = settingsService.currentSettings();
          return current !== undefined && matchesConfig(current);
        },
        ...(config.featureInstructions !== undefined && {
          featureInstructions: config.featureInstructions,
        }),
      },
    );
  });

  const listModels = Effect.fn("TextGenerators.listModels")(
    function* (input: ListTextGeneratorModelsInput) {
      if (allowListed) {
        return yield* new TextGeneratorRequestError({
          detail: "Your organization's provider policy turns off text generators.",
        });
      }
      const saved = yield* readConfig(input.id);
      const config =
        input.config === undefined
          ? saved
          : input.config.apiKey === SECRET_REDACTED
            ? // The saved key goes only to the endpoint it was saved for.
              {
                ...input.config,
                apiKey: saved?.baseUrl === input.config.baseUrl ? saved.apiKey : "",
              }
            : input.config;
      if (config === undefined) {
        return yield* new TextGeneratorRequestError({
          detail: "That text generator no longer exists.",
        });
      }
      // Checking unsaved settings, or testing, must reach the API rather than trust the cache.
      const fresh = input.config !== undefined || input.test === true;
      const cached = (yield* Ref.get(modelCache)).get(input.id);
      // Keyed on the whole config so a changed URL or key never serves another API's list.
      if (
        !fresh &&
        input.refresh !== true &&
        cached !== undefined &&
        Equal.equals(cached.config, config)
      ) {
        return { models: cached.models };
      }
      const connection = yield* connect(config);
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const models = yield* driver
        .listModels(connection)
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      if (input.test === true) {
        // An explicit test sends one tiny request: some APIs list models without checking the key.
        const model =
          input.model ??
          (
            models.find((candidate) =>
              /(?:^|[^a-z])(?:haiku|mini|flash|nano)(?:$|[^a-z])/i.test(candidate.id),
            ) ?? models[0]
          )?.id;
        if (model === undefined) {
          return yield* new TextGeneratorRequestError({
            detail: `${connection.label} lists no models to test with.`,
          });
        }
        yield* driver
          .generate(connection, model, "Reply with OK.")
          .pipe(Effect.provideService(HttpClient.HttpClient, http));
        return { models, testedModel: model };
      }
      yield* Ref.update(modelCache, (current) =>
        new Map(current).set(input.id, { config, models }),
      );
      return { models };
    },
    Effect.mapError((error) => new TextGeneratorError({ detail: error.detail })),
  );

  return TextGenerators.of({ runner, featureRunner, listModels });
});

export const layer = Layer.effect(TextGenerators, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);
