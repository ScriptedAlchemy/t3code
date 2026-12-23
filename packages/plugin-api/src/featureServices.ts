import {
  type ThreadIssueKey,
  type PluginOperationJson,
  PluginOperationDeclaration,
  type PluginOperationScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { FeatureState } from "./featureState.ts";
import type {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "./featureProjectStorage.ts";

const Identifier = PluginOperationDeclaration.fields.version;

export const FeatureServiceToken = Schema.Struct({
  id: Identifier,
  version: Identifier,
  scope: Schema.Literals(["environment", "project", "thread"]),
  target: Schema.Literals(["node", "web", "native"]),
});
export type FeatureServiceToken = typeof FeatureServiceToken.Type;
export type FeatureServiceTarget = FeatureServiceToken["target"];

/** Feature releases carry no native artifact. A `NativePluginRelease` declares these services. */
export { NATIVE_SERVICE_TARGET_REFUSAL } from "./featureReleaseDeclarations.ts";

export const FeatureProvidedService = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  token: FeatureServiceToken,
});
export type FeatureProvidedService = typeof FeatureProvidedService.Type;

export const FeatureServiceDependency = Schema.Struct({
  ...FeatureProvidedService.fields,
  providers: Schema.NonEmptyArray(Identifier).check(Schema.isMaxLength(16)),
});
export type FeatureServiceDependency = typeof FeatureServiceDependency.Type;

export function featureServiceKey(token: FeatureServiceToken): string {
  return JSON.stringify([token.id, token.version, token.scope, token.target]);
}

export interface FeatureServiceDefinition<Input, Output, Error> extends FeatureServiceToken {
  readonly input: Schema.Codec<Input, unknown>;
  readonly output: Schema.Codec<Output, unknown>;
  readonly error: Schema.Codec<Error, unknown>;
}

export function defineFeatureService<Input, Output, Error>(
  definition: FeatureServiceDefinition<Input, Output, Error>,
): FeatureServiceDefinition<Input, Output, Error> {
  return Object.freeze(definition);
}

export type FeatureServiceScope =
  | { readonly type: "environment"; readonly environmentId: PluginOperationScope["environmentId"] }
  | {
      readonly type: "project";
      readonly environmentId: PluginOperationScope["environmentId"];
      readonly projectId: PluginOperationScope["projectId"];
    }
  | ({ readonly type: "thread" } & PluginOperationScope);

export class FeatureServiceInvocation extends Context.Service<
  FeatureServiceInvocation,
  {
    readonly scope: FeatureServiceScope;
    /** Read from this activation's worker at the project root. The host chooses the checkout. */
    readonly queryProjectRoot?: (
      workerId: string,
      resourceId: string,
      input: typeof PluginOperationJson.Type,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureServiceError>;
    /** The project's registered Git repositories as checked out now. An id selects one checkout
     * for `queryProjectRepository` and is refused once that checkout is replaced. */
    readonly readProjectRepositories?: Effect.Effect<
      ReadonlyArray<{ readonly id: string; readonly name: string }>,
      FeatureServiceError
    >;
    /** Read from this activation's worker in a listed repository. A host without this member
     * cannot select one, and `queryProjectRoot` never does. */
    readonly queryProjectRepository?: (
      workerId: string,
      resourceId: string,
      input: typeof PluginOperationJson.Type,
      repositoryId: string,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureServiceError>;
    /** Available only during admitted project operations that declare open issue evidence. */
    readonly readOpenIssues?: Effect.Effect<
      {
        readonly issues: ReadonlyArray<
          ThreadIssueKey & {
            readonly displayKey: string;
            readonly title: string;
            readonly stateName: string;
          }
        >;
        readonly partial: boolean;
        readonly observedAt: string;
      },
      FeatureServiceError
    >;
    readonly principal:
      | { readonly sessionId: string }
      | { readonly runId: string }
      | { readonly workerId: string; readonly generation: string }
      | { readonly taskId: string; readonly commandId: string };
    readonly pluginId: string;
    readonly consumerPluginId: string;
  }
>()("@t3tools/plugin-api/featureServices/FeatureServiceInvocation") {}

export class FeatureServiceError extends Schema.TaggedError<
  FeatureServiceError,
  { readonly brand: unique symbol }
>()("FeatureServiceError", {
  reason: Schema.Literals([
    "undeclared",
    "unavailable",
    "incompatible",
    "invalid-input",
    "invalid-output",
    "provider-error",
    "internal",
  ]),
  encodedError: Schema.optionalKey(Schema.Unknown),
}) {}

interface BoundService {
  readonly status: "bound";
  readonly provider: { readonly pluginId: string; readonly releaseId: string };
  readonly invoke: (
    input: unknown,
  ) => Effect.Effect<unknown, FeatureServiceError, FeatureServiceInvocation | Scope.Scope>;
  /** Whether the provider still serves this consumer. Absent on hosts that check it in `invoke`. */
  readonly isCurrent?: () => boolean;
}

export class FeatureServices extends Context.Service<
  FeatureServices,
  {
    readonly resolve: (
      localId: string,
      token: FeatureServiceToken,
    ) => Effect.Effect<BoundService | { readonly status: "absent" }, FeatureServiceError>;
  }
>()("@t3tools/plugin-api/featureServices") {}

export type FeatureServiceBinding<Input, Output, Error> =
  | { readonly status: "absent" }
  | {
      readonly status: "bound";
      readonly provider: BoundService["provider"];
      readonly invoke: (
        input: Input,
      ) => Effect.Effect<
        Output,
        Error | FeatureServiceError,
        FeatureServiceInvocation | Scope.Scope
      >;
    };

function compileConsumerService<Input, Output, Error>(
  definition: FeatureServiceDefinition<Input, Output, Error>,
) {
  return {
    encodeInput: Schema.encodeEffect(definition.input),
    decodeOutput: Schema.decodeUnknownEffect(definition.output),
    decodeError: Schema.decodeUnknownEffect(definition.error),
  };
}

/**
 * An optional service is `absent` until its provider has started, which can be after this plugin
 * activated. Resolve it where it is used rather than keeping the answer from `activate`.
 */
export const resolveFeatureService: <Input, Output, Error>(
  localId: string,
  definition: FeatureServiceDefinition<Input, Output, Error>,
) => Effect.Effect<
  FeatureServiceBinding<Input, Output, Error>,
  FeatureServiceError,
  FeatureServices
> = Effect.fn("FeatureServices.resolve")(function* <Input, Output, Error>(
  localId: string,
  definition: FeatureServiceDefinition<Input, Output, Error>,
) {
  const codecs = compileConsumerService(definition);
  const services = yield* FeatureServices;
  const binding = yield* services.resolve(localId, definition);
  if (binding.status === "absent") return binding;
  // Decoding a reply can take time, and its provider can be withdrawn meanwhile.
  const stillServed = Effect.suspend(() =>
    binding.isCurrent?.() === false
      ? Effect.fail(new FeatureServiceError({ reason: "unavailable" }))
      : Effect.void,
  );
  return Object.freeze({
    status: "bound" as const,
    provider: binding.provider,
    invoke: (input: Input) =>
      codecs.encodeInput(input).pipe(
        Effect.tapError((error) =>
          Effect.logDebug("featureServices invalid-input", {
            errorType: error instanceof Error ? error.name : typeof error,
          }),
        ),
        Effect.mapError(() => new FeatureServiceError({ reason: "invalid-input" })),
        Effect.flatMap(binding.invoke),
        Effect.flatMap((value) =>
          codecs.decodeOutput(value).pipe(
            Effect.tapError((error) =>
              Effect.logDebug("featureServices invalid-output", {
                errorType: error instanceof Error ? error.name : typeof error,
              }),
            ),
            Effect.mapError(() => new FeatureServiceError({ reason: "invalid-output" })),
          ),
        ),
        Effect.tap(() => stillServed),
        Effect.catchTags({
          FeatureServiceError: (error) =>
            error.reason === "provider-error"
              ? codecs.decodeError(error.encodedError).pipe(
                  Effect.tapError((error) =>
                    Effect.logDebug("featureServices incompatible", {
                      errorType: error instanceof Error ? error.name : typeof error,
                    }),
                  ),
                  Effect.mapError(() => new FeatureServiceError({ reason: "incompatible" })),
                  Effect.flatMap((decoded) => Effect.andThen(stillServed, Effect.fail(decoded))),
                )
              : Effect.fail(error),
        }),
      ),
  });
});

export interface FeatureServiceImplementation extends FeatureProvidedService {
  readonly definition: FeatureServiceDefinition<unknown, unknown, unknown>;
  readonly acquire: Effect.Effect<
    (
      input: unknown,
    ) => Effect.Effect<
      unknown,
      unknown,
      FeatureServiceInvocation | FeatureProjectStorage | FeatureProjectStorageWriter | Scope.Scope
    >,
    unknown,
    | FeatureServices
    | FeatureState
    | FeatureProjectStorage
    | FeatureProjectStorageWriter
    | Scope.Scope
  >;
}

export function implementFeatureService<Input, Output, Error>(input: {
  readonly localId: string;
  readonly definition: FeatureServiceDefinition<Input, Output, Error>;
  readonly acquire: Effect.Effect<
    (
      input: NoInfer<Input>,
    ) => Effect.Effect<
      NoInfer<Output>,
      NoInfer<Error> | FeatureServiceError,
      FeatureServiceInvocation | FeatureProjectStorage | FeatureProjectStorageWriter | Scope.Scope
    >,
    unknown,
    | FeatureServices
    | FeatureState
    | FeatureProjectStorage
    | FeatureProjectStorageWriter
    | Scope.Scope
  >;
}): FeatureServiceImplementation {
  const { id, version, scope, target } = input.definition;
  return Object.freeze({
    localId: input.localId,
    token: Object.freeze({ id, version, scope, target }),
    definition: input.definition,
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Service acquisition failures are wrapped by the host before activation can publish.
    acquire: input.acquire.pipe(Effect.map((handle) => (value: unknown) => handle(value as Input))),
  });
}

const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(value),
);
const decodeImplementation = Schema.decodeUnknownSync(
  Schema.Struct({
    ...FeatureProvidedService.fields,
    definition: Schema.Struct({
      ...FeatureServiceToken.fields,
      input: Codec,
      output: Codec,
      error: Codec,
    }),
    acquire: Schema.declare((value): value is FeatureServiceImplementation["acquire"] =>
      Effect.isEffect(value),
    ),
  }),
);

export function validateFeatureServiceImplementations(
  input: ReadonlyArray<unknown> | undefined,
  declarations: ReadonlyArray<FeatureProvidedService> | undefined,
  target: FeatureServiceTarget,
): ReadonlyArray<FeatureServiceImplementation> {
  const expected = declarations?.filter(({ token }) => token.target === target) ?? [];
  if ((input?.length ?? 0) !== expected.length)
    throw new Error("A feature exported a different provided service catalog.");
  const seen = new Set<string>();
  return Object.freeze(
    (input ?? []).map((value) => {
      const implementation = decodeImplementation(value);
      const declared = expected.find(({ localId }) => localId === implementation.localId);
      if (
        declared === undefined ||
        seen.has(implementation.localId) ||
        featureServiceKey(declared.token) !== featureServiceKey(implementation.token) ||
        featureServiceKey(declared.token) !== featureServiceKey(implementation.definition)
      )
        throw new Error("A feature exported an undeclared or incompatible service.");
      seen.add(implementation.localId);
      return Object.freeze({
        ...implementation,
        token: Object.freeze({ ...implementation.token }),
        definition: Object.freeze({ ...implementation.definition }),
      });
    }),
  );
}
