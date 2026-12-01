import type { EnvironmentId } from "@t3tools/contracts";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  featureServiceKey,
  type FeatureServiceImplementation,
  type FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { PlannedFeatureService } from "./FeatureDependencyPlan.ts";

export interface ActivatedFeatureService {
  readonly definition: FeatureServiceImplementation["definition"];
  readonly handle: Effect.Success<FeatureServiceImplementation["acquire"]>;
}

interface ServiceProvider {
  readonly releaseId: string;
  readonly scope: Scope.Closeable;
  readonly closed: Deferred.Deferred<void>;
  readonly services: ReadonlyMap<string, ActivatedFeatureService>;
}

class ServiceHandlerError extends Schema.TaggedError<
  ServiceHandlerError,
  { readonly brand: unique symbol }
>()("ServiceHandlerError", {
  cause: Schema.Defect(),
}) {}

const isServiceError = Schema.is(FeatureServiceError);
const scopeRank = { environment: 0, project: 1, thread: 2 } as const;

function compileService(definition: ActivatedFeatureService["definition"]) {
  return {
    decodeInput: Schema.decodeUnknownEffect(definition.input),
    encodeOutput: Schema.encodeEffect(definition.output),
    encodeError: Schema.encodeEffect(definition.error),
  };
}

export function bindFeatureServices(input: {
  readonly pluginId: string;
  readonly environmentId: EnvironmentId;
  readonly bindings: ReadonlyArray<PlannedFeatureService>;
  readonly activations: ReadonlyMap<string, ServiceProvider>;
  readonly isCurrent: () => boolean;
}): FeatureServices["Service"] {
  return {
    resolve: Effect.fn("FeatureServices.resolve")(function* (localId, token) {
      const binding = input.bindings.find((entry) => entry.localId === localId);
      if (binding === undefined) return yield* new FeatureServiceError({ reason: "undeclared" });
      if (featureServiceKey(binding.token) !== featureServiceKey(token))
        return yield* new FeatureServiceError({ reason: "incompatible" });
      const scopeType = binding.token.scope;
      const identity = binding.provider;
      const provider =
        identity === undefined ? undefined : input.activations.get(identity.pluginId);
      const service = identity === undefined ? undefined : provider?.services.get(identity.localId);
      if (identity === undefined || provider === undefined || service === undefined)
        return binding.required
          ? yield* new FeatureServiceError({ reason: "unavailable" })
          : Object.freeze({ status: "absent" as const });
      const isCurrent = () =>
        input.isCurrent() && input.activations.get(identity.pluginId) === provider;
      const codecs = compileService(service.definition);
      return Object.freeze({
        status: "bound" as const,
        provider: Object.freeze({ pluginId: identity.pluginId, releaseId: provider.releaseId }),
        invoke: Effect.fn("FeatureServices.invoke")(function* (value: unknown) {
          // This check runs before requesting invocation context, including during activation.
          if (!isCurrent()) return yield* new FeatureServiceError({ reason: "unavailable" });
          const invocation = yield* FeatureServiceInvocation;
          if (
            invocation.scope.environmentId !== input.environmentId ||
            invocation.pluginId !== input.pluginId
          )
            return yield* new FeatureServiceError({ reason: "unavailable" });
          if (scopeRank[scopeType] > scopeRank[invocation.scope.type])
            return yield* new FeatureServiceError({ reason: "incompatible" });
          const scope = Object.freeze({
            type: scopeType,
            environmentId: input.environmentId,
            ...(scopeType !== "environment" && "projectId" in invocation.scope
              ? { projectId: invocation.scope.projectId }
              : {}),
            ...(scopeType === "thread" && "threadId" in invocation.scope
              ? { threadId: invocation.scope.threadId }
              : {}),
          }) as FeatureServiceInvocation["Service"]["scope"];
          const execute = Effect.gen(function* () {
            if (!isCurrent()) return yield* new FeatureServiceError({ reason: "unavailable" });
            const decoded = yield* codecs
              .decodeInput(value)
              .pipe(Effect.mapError(() => new FeatureServiceError({ reason: "invalid-input" })));
            if (!isCurrent()) return yield* new FeatureServiceError({ reason: "unavailable" });
            // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- The declared service error is encoded before returning to its consumer.
            const result = yield* Effect.suspend(() => service.handle(decoded)).pipe(
              Effect.mapError((cause) => new ServiceHandlerError({ cause })),
              Effect.provideService(FeatureServiceInvocation, {
                scope,
                principal: invocation.principal,
                pluginId: identity.pluginId,
                consumerPluginId: input.pluginId,
              }),
              Effect.catchTags({
                ServiceHandlerError: (error) =>
                  isServiceError(error.cause)
                    ? Effect.fail(error.cause)
                    : codecs.encodeError(error.cause).pipe(
                        Effect.mapError(() => new FeatureServiceError({ reason: "internal" })),
                        Effect.flatMap((encodedError) =>
                          Effect.fail(
                            new FeatureServiceError({ reason: "provider-error", encodedError }),
                          ),
                        ),
                      ),
              }),
            );
            const encoded = yield* codecs
              .encodeOutput(result)
              .pipe(Effect.mapError(() => new FeatureServiceError({ reason: "invalid-output" })));
            if (!isCurrent()) return yield* new FeatureServiceError({ reason: "unavailable" });
            return encoded;
          }).pipe(
            Effect.scoped,
            Effect.raceFirst(
              Deferred.await(provider.closed).pipe(
                Effect.andThen(Effect.fail(new FeatureServiceError({ reason: "unavailable" }))),
              ),
            ),
            Effect.catchCause((cause) => {
              if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
              const error = Cause.findErrorOption(cause);
              return Option.isSome(error) && isServiceError(error.value)
                ? Effect.fail(error.value)
                : Effect.fail(new FeatureServiceError({ reason: "internal" }));
            }),
          );
          return yield* Effect.acquireUseRelease(
            Effect.forkIn(execute, provider.scope),
            Fiber.join,
            Fiber.interrupt,
          );
        }),
      });
    }),
  };
}
