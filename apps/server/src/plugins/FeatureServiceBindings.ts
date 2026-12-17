import type { EnvironmentId } from "@t3tools/contracts";
import type { PlannedFeatureService } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  featureServiceKey,
  type FeatureServiceImplementation,
  type FeatureServiceScope,
  type FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  ProjectStorageWorker,
  unavailableProjectStorage,
  type ProjectStorageBinding,
} from "./FeatureProjectStorageStore.ts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export interface ActivatedFeatureService {
  readonly definition: FeatureServiceImplementation["definition"];
  readonly handle: Effect.Success<FeatureServiceImplementation["acquire"]>;
}

interface ServiceProvider {
  readonly releaseId: string;
  readonly projectStorage?: ProjectStorageBinding;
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
          const callerScope = invocation.scope;
          const workerAccess = yield* Effect.serviceOption(ProjectStorageWorker);
          const worker =
            "workerId" in invocation.principal && Option.isSome(workerAccess)
              ? workerAccess.value
              : undefined;
          if (
            "workerId" in invocation.principal &&
            (worker === undefined ||
              worker.workerId !== invocation.principal.workerId ||
              worker.generation !== invocation.principal.generation ||
              (callerScope.type !== "environment" && worker.projectId !== callerScope.projectId))
          )
            return yield* new FeatureServiceError({ reason: "unavailable" });
          const current = Effect.gen(function* () {
            if (!isCurrent()) return false;
            if (worker !== undefined && !(yield* worker.isCurrent)) return false;
            return isCurrent();
          }).pipe(
            Effect.tapError((error) =>
              Effect.logDebug("Feature service worker state unavailable", { reason: error.reason }),
            ),
            Effect.mapError(() => new FeatureServiceError({ reason: "unavailable" })),
          );
          if (!(yield* current)) return yield* new FeatureServiceError({ reason: "unavailable" });
          if (
            callerScope.environmentId !== input.environmentId ||
            invocation.pluginId !== input.pluginId
          )
            return yield* new FeatureServiceError({ reason: "unavailable" });
          const { environmentId } = callerScope;
          let scope: FeatureServiceScope;
          switch (scopeType) {
            case "environment":
              scope = { type: "environment", environmentId };
              break;
            case "project":
              if (callerScope.type === "environment")
                return yield* new FeatureServiceError({ reason: "incompatible" });
              scope = { type: "project", environmentId, projectId: callerScope.projectId };
              break;
            case "thread":
              if (callerScope.type !== "thread")
                return yield* new FeatureServiceError({ reason: "incompatible" });
              scope = {
                type: "thread",
                environmentId,
                projectId: callerScope.projectId,
                threadId: callerScope.threadId,
              };
          }
          const execute = Effect.gen(function* () {
            if (!(yield* current)) return yield* new FeatureServiceError({ reason: "unavailable" });
            const decoded = yield* codecs.decodeInput(value).pipe(
              Effect.tapError((error) =>
                Effect.logDebug("FeatureServiceBindings invalid-input", {
                  errorType: error instanceof Error ? error.name : typeof error,
                }),
              ),
              Effect.mapError(() => new FeatureServiceError({ reason: "invalid-input" })),
            );
            if (!(yield* current)) return yield* new FeatureServiceError({ reason: "unavailable" });
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The declared service error is encoded before returning to its consumer.
            const result = yield* Effect.suspend(() => service.handle(decoded)).pipe(
              Effect.mapError((cause) => new ServiceHandlerError({ cause })),
              Effect.provideService(
                FeatureProjectStorage,
                provider.projectStorage?.reader ?? unavailableProjectStorage.reader,
              ),
              Effect.provideService(
                FeatureProjectStorageWriter,
                provider.projectStorage?.writer ?? unavailableProjectStorage.writer,
              ),
              Effect.provideService(FeatureServiceInvocation, {
                scope: Object.freeze(scope),
                principal: invocation.principal,
                pluginId: identity.pluginId,
                consumerPluginId: input.pluginId,
              }),
              Effect.catchTags({
                ServiceHandlerError: (error) =>
                  isServiceError(error.cause)
                    ? Effect.fail(error.cause)
                    : codecs.encodeError(error.cause).pipe(
                        Effect.tapError((error) =>
                          Effect.logDebug("FeatureServiceBindings internal", {
                            errorType: error instanceof Error ? error.name : typeof error,
                          }),
                        ),
                        Effect.mapError(() => new FeatureServiceError({ reason: "internal" })),
                        Effect.flatMap((encodedError) =>
                          Effect.fail(
                            new FeatureServiceError({ reason: "provider-error", encodedError }),
                          ),
                        ),
                      ),
              }),
            );
            const encoded = yield* codecs.encodeOutput(result).pipe(
              Effect.tapError((error) =>
                Effect.logDebug("FeatureServiceBindings invalid-output", {
                  errorType: error instanceof Error ? error.name : typeof error,
                }),
              ),
              Effect.mapError(() => new FeatureServiceError({ reason: "invalid-output" })),
            );
            if (!(yield* current)) return yield* new FeatureServiceError({ reason: "unavailable" });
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
          const call = Effect.acquireUseRelease(
            Effect.forkIn(execute, provider.scope),
            Fiber.join,
            Fiber.interrupt,
          );
          if (worker === undefined) return yield* call;
          return yield* Effect.acquireUseRelease(
            Effect.forkIn(call, worker.scope),
            Fiber.join,
            Fiber.interrupt,
          );
        }),
      });
    }),
  };
}
