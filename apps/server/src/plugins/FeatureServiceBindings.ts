import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import { FeatureState } from "@t3tools/plugin-api/feature-state";
import type { PlannedFeatureService } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  featureServiceKey,
  type FeatureServiceImplementation,
  type FeatureServiceScope,
  FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  ProjectStorageObservation,
  ProjectStorageTask,
  ProjectStorageWorker,
  unavailableProjectStorage,
  type ProjectStorageBinding,
} from "./FeatureProjectStorageStore.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";

// Remote plugin code gets no host capability, but its spans still belong in the host trace.
// The parent travels by id so the remote cannot annotate or end the host's live span.
export function hostTracingContext(context: Context.Context<never>): Context.Context<never> {
  const tracing = Context.pick(
    Tracer.Tracer,
    References.TracerEnabled,
    Tracer.MinimumTraceLevel,
  )(context);
  const parent = Context.getOption(context, Tracer.ParentSpan);
  return Option.isNone(parent)
    ? tracing
    : Context.add(
        tracing,
        Tracer.ParentSpan,
        Tracer.externalSpan({
          traceId: parent.value.traceId,
          spanId: parent.value.spanId,
          sampled: parent.value.sampled,
        }),
      );
}

export interface ActivatedFeatureService {
  readonly definition: FeatureServiceImplementation["definition"];
  readonly handle: Effect.Success<FeatureServiceImplementation["acquire"]>;
}

export interface ServiceProvider {
  readonly releaseId: string;
  readonly projectStorage?: ProjectStorageBinding;
  readonly scope: Scope.Closeable;
  readonly closed: Deferred.Deferred<void>;
  readonly services: ReadonlyMap<string, ActivatedFeatureService>;
}

export class FeatureServiceAcquisitionError extends Schema.TaggedError<FeatureServiceAcquisitionError>()(
  "FeatureServiceAcquisitionError",
  { cause: Schema.Defect() },
) {}

/** Acquire every declared handler before publishing any of them to dependent plugins. */
export const acquireFeatureServices = Effect.fn("FeatureRuntime.acquireServices")(
  function* (input: {
    readonly plugin: ServerFeaturePlugin;
    readonly scope: Scope.Closeable;
    readonly state: FeatureState["Service"];
    readonly bindings: FeatureServices["Service"];
    readonly projectStorage: ProjectStorageBinding;
  }) {
    const services = new Map<string, ActivatedFeatureService>();
    const closed = yield* Deferred.make<void>();
    for (const implementation of input.plugin.providedServices ?? []) {
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Normalize a remote service acquisition failure at the host boundary.
      const handle = yield* implementation.acquire.pipe(
        Effect.provideService(FeatureState, input.state),
        Effect.provideService(FeatureProjectStorage, input.projectStorage.reader),
        Effect.provideService(FeatureProjectStorageWriter, input.projectStorage.writer),
        Effect.provideService(FeatureServices, input.bindings),
        Scope.provide(input.scope),
        Effect.updateContext<never, never>(hostTracingContext),
        Effect.mapError((cause) => new FeatureServiceAcquisitionError({ cause })),
      );
      if (typeof handle !== "function")
        return yield* new FeatureServiceAcquisitionError({ cause: "Expected a service handler." });
      services.set(implementation.localId, { definition: implementation.definition, handle });
    }
    yield* Scope.addFinalizer(input.scope, Deferred.succeed(closed, undefined));
    return { services, closed };
  },
);

class ServiceHandlerError extends Schema.TaggedError<
  ServiceHandlerError,
  { readonly brand: unique symbol }
>()("ServiceHandlerError", {
  cause: Schema.Defect(),
}) {}

const isServiceError = Schema.is(FeatureServiceError);

const serviceFailure =
  (reason: FeatureServiceError["reason"]) =>
  <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logDebug("Feature service call failed", {
          reason,
          errorType: error._tag,
        }),
      ),
      Effect.mapError(() => new FeatureServiceError({ reason })),
    );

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
  /** Finds the provider of an optional service that had none when the plugin started. */
  readonly lateProvider?: (localId: string) => PlannedFeatureService["provider"];
  readonly activations: ReadonlyMap<string, ServiceProvider>;
  readonly isCurrent: () => boolean;
  /** Completes once the host publishes its admitted features, or closes. */
  readonly published?: Effect.Effect<void>;
}): FeatureServices["Service"] {
  return {
    resolve: Effect.fn("FeatureServices.resolve")(function* (localId, token) {
      const binding = input.bindings.find((entry) => entry.localId === localId);
      if (binding === undefined) return yield* new FeatureServiceError({ reason: "undeclared" });
      if (featureServiceKey(binding.token) !== featureServiceKey(token))
        return yield* new FeatureServiceError({ reason: "incompatible" });
      const scopeType = binding.token.scope;
      const identity =
        binding.provider ?? (binding.required ? undefined : input.lateProvider?.(localId));
      const provider =
        identity === undefined ? undefined : input.activations.get(identity.pluginId);
      const service = identity === undefined ? undefined : provider?.services.get(identity.localId);
      if (
        identity === undefined ||
        provider === undefined ||
        provider.scope.state._tag === "Closed" ||
        service === undefined
      )
        return binding.required
          ? yield* new FeatureServiceError({ reason: "unavailable" })
          : Object.freeze({ status: "absent" as const });
      const isCurrent = () =>
        input.isCurrent() &&
        provider.scope.state._tag !== "Closed" &&
        input.activations.get(identity.pluginId) === provider;
      const codecs = compileService(service.definition);
      return Object.freeze({
        status: "bound" as const,
        provider: Object.freeze({ pluginId: identity.pluginId, releaseId: provider.releaseId }),
        invoke: Effect.fn("FeatureServices.invoke")(function* (value: unknown) {
          // This check runs before requesting invocation context, including during activation.
          if (!isCurrent()) return yield* new FeatureServiceError({ reason: "unavailable" });
          // An admitted caller that runs before publication waits rather than racing the registries.
          if (input.published !== undefined) yield* input.published;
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
            return worker?.scope.state._tag !== "Closed" && isCurrent();
          }).pipe(serviceFailure("unavailable"));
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
          const verifyDelivery = current.pipe(
            Effect.flatMap((ok) =>
              ok ? Effect.void : Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
            ),
          );
          const execute = Effect.gen(function* () {
            if (!(yield* current)) return yield* new FeatureServiceError({ reason: "unavailable" });
            const decoded = yield* codecs.decodeInput(value).pipe(serviceFailure("invalid-input"));
            if (!(yield* current)) return yield* new FeatureServiceError({ reason: "unavailable" });
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Encode the declared service error before returning to its consumer.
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
                        serviceFailure("internal"),
                        Effect.flatMap((encodedError) =>
                          Effect.fail(
                            new FeatureServiceError({ reason: "provider-error", encodedError }),
                          ),
                        ),
                      ),
              }),
            );
            return yield* codecs.encodeOutput(result).pipe(serviceFailure("invalid-output"));
          }).pipe(
            Effect.scoped,
            // The provider needs the host's write guards and revision observer, never the
            // consumer's own invocation, generation port or evidence binding.
            Effect.updateContext<never, never>((context) =>
              Context.merge(
                hostTracingContext(context),
                Context.pick(
                  ProjectStorageWorker,
                  ProjectStorageTask,
                  ProjectStorageObservation,
                )(context),
              ),
            ),
            // Provider finalizers may close a registration. Check both data and encoded errors.
            Effect.result,
            Effect.tap(() => verifyDelivery),
            Effect.flatMap(Effect.fromResult),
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
          const joined =
            worker === undefined
              ? call
              : Effect.acquireUseRelease(
                  Effect.forkIn(call, worker.scope),
                  Fiber.join,
                  Fiber.interrupt,
                );
          // A completed child can outlive its registration while the caller waits to resume.
          const delivery = yield* Effect.result(joined);
          yield* verifyDelivery;
          return yield* Effect.fromResult(delivery);
        }),
      });
    }),
  };
}
