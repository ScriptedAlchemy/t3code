import {
  planFeatureDependencies,
  type FeatureDependencyDefinition,
  type FeatureDependencyUnavailableReason,
  type PlannedFeatureService,
} from "@t3tools/plugin-api/feature-dependency-plan";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
  featureServiceKey,
  type FeatureServiceImplementation,
  type FeatureServiceScope,
  type FeatureServiceToken,
} from "@t3tools/plugin-api/feature-services";
import { FeatureState } from "@t3tools/plugin-api/feature-state";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { RpcSession } from "@t3tools/client-runtime/rpc";

/** The client lifetime a web service is bound to. */
export interface WebServiceOwner {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly session?: RpcSession;
}

export interface WebServicePlanEntry {
  readonly services: ReadonlyArray<PlannedFeatureService>;
  readonly unavailable?: FeatureDependencyUnavailableReason;
}

export interface WebServicePlan {
  readonly order: ReadonlyArray<string>;
  readonly plugins: ReadonlyMap<string, WebServicePlanEntry>;
}

interface ActivatedWebServiceHandle {
  readonly definition: FeatureServiceImplementation["definition"];
  readonly handle: (
    input: unknown,
  ) => Effect.Effect<unknown, unknown, FeatureServiceInvocation | Scope.Scope>;
}

interface ActivatedWebService {
  readonly releaseId: string;
  readonly services: ReadonlyMap<string, ActivatedWebServiceHandle>;
}

class WebServiceHandlerError extends Schema.TaggedError<
  WebServiceHandlerError,
  { readonly brand: unique symbol }
>()("WebServiceHandlerError", { cause: Schema.Defect() }) {}

const isFeatureServiceError = Schema.is(FeatureServiceError);

export interface ScopedWebServices {
  readonly owner: WebServiceOwner;
  readonly activations: ReadonlyMap<string, ActivatedWebService>;
}

export interface WebServiceContainer {
  readonly plan: WebServicePlan;
  /** Acquires every planned provider for this owner. Re-acquiring the same owner is a no-op. */
  readonly acquire: (
    owner: WebServiceOwner,
  ) => Effect.Effect<ScopedWebServices, FeatureServiceError>;
  /** Resolves a consumer's declared services against an acquired owner. */
  readonly bind: (scoped: ScopedWebServices, pluginId: string) => FeatureServices["Service"];
  /** Releases an acquired owner and runs provider finalizers in reverse order. Resolves when they finish. */
  readonly release: (scoped: ScopedWebServices) => Promise<void>;
  readonly retain: (owner: WebServiceOwner) => () => void;
  readonly forOwner: (owner: WebServiceOwner) => ScopedWebServices | undefined;
  /** Every owner that is currently acquired. */
  readonly acquired: () => ReadonlyArray<ScopedWebServices>;
  /** Releases every acquired owner. Plugin unload calls this so no provider outlives its release. */
  readonly dispose: () => Promise<void>;
}

function scopeFor(token: FeatureServiceToken, owner: WebServiceOwner): FeatureServiceScope | null {
  switch (token.scope) {
    case "environment":
      return { type: "environment", environmentId: owner.environmentId };
    case "project":
      return owner.projectId === null
        ? null
        : { type: "project", environmentId: owner.environmentId, projectId: owner.projectId };
    case "thread":
      return owner.threadId === null || owner.projectId === null
        ? null
        : {
            type: "thread",
            environmentId: owner.environmentId,
            projectId: owner.projectId,
            threadId: owner.threadId,
          };
  }
}

const statelessFeatureState: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("A web service has no feature state capability.");
  },
};

export function createWebServiceContainer(input: {
  readonly definitions: ReadonlyArray<FeatureDependencyDefinition>;
  /** Plugins whose web module loaded, whether or not they provide a service. */
  readonly loaded: ReadonlySet<string>;
  readonly implementations: ReadonlyMap<string, ReadonlyArray<FeatureServiceImplementation>>;
  readonly releaseIds: ReadonlyMap<string, string>;
}): WebServiceContainer {
  const sessionIds = new WeakMap<RpcSession, number>();
  let nextSessionId = 0;
  const ownerKey = (owner: WebServiceOwner) => {
    const session = owner.session;
    let id = session === undefined ? undefined : sessionIds.get(session);
    if (session !== undefined && id === undefined) sessionIds.set(session, (id = nextSessionId++));
    return JSON.stringify([owner.environmentId, owner.projectId, owner.threadId, id]);
  };
  const plan = planFeatureDependencies(input.definitions, input.loaded, "web");
  const planned = new Map(plan.plugins.map((entry) => [entry.pluginId, entry]));
  const exposedPlan: WebServicePlan = Object.freeze({
    order: plan.order,
    plugins: planned,
  });
  const live = new Map<
    string,
    { readonly scoped: ScopedWebServices; readonly closeable: Scope.Closeable }
  >();
  let disposed = false;

  const bind: WebServiceContainer["bind"] = (current, pluginId) => ({
    resolve: Effect.fn("FeatureServices.resolve")(function* (localId, token) {
      const binding = planned.get(pluginId)?.services.find((entry) => entry.localId === localId);
      if (binding === undefined) return yield* new FeatureServiceError({ reason: "undeclared" });
      if (featureServiceKey(binding.token) !== featureServiceKey(token))
        return yield* new FeatureServiceError({ reason: "incompatible" });
      const identity = binding.provider;
      const provider =
        identity === undefined ? undefined : current.activations.get(identity.pluginId);
      const service = identity === undefined ? undefined : provider?.services.get(identity.localId);
      if (identity === undefined || provider === undefined || service === undefined)
        return binding.required
          ? yield* new FeatureServiceError({ reason: "unavailable" })
          : Object.freeze({ status: "absent" as const });
      const isCurrent = () => !disposed && live.get(ownerKey(current.owner))?.scoped === current;
      const decodeInput = Schema.decodeUnknownEffect(service.definition.input);
      const encodeOutput = Schema.encodeEffect(service.definition.output);
      const encodeError = Schema.encodeEffect(service.definition.error);
      return Object.freeze({
        status: "bound" as const,
        provider: Object.freeze({ pluginId: identity.pluginId, releaseId: provider.releaseId }),
        invoke: Effect.fn("FeatureServices.invoke")(function* (value: unknown) {
          if (!isCurrent()) return yield* new FeatureServiceError({ reason: "unavailable" });
          const invocation = yield* FeatureServiceInvocation;
          if (invocation.pluginId !== pluginId)
            return yield* new FeatureServiceError({ reason: "unavailable" });
          const narrowed = scopeFor(binding.token, current.owner);
          if (narrowed === null) return yield* new FeatureServiceError({ reason: "incompatible" });
          const decoded = yield* decodeInput(value).pipe(
            Effect.tapError((error) =>
              Effect.logDebug("webServices invalid-input", {
                errorType: error instanceof Error ? error.name : typeof error,
              }),
            ),
            Effect.mapError(() => new FeatureServiceError({ reason: "invalid-input" })),
          );
          if (!isCurrent()) return yield* new FeatureServiceError({ reason: "unavailable" });
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The provider's declared error is encoded at this boundary.
          const result = yield* Effect.suspend(() => service.handle(decoded)).pipe(
            Effect.mapError((cause) => new WebServiceHandlerError({ cause })),
            Effect.provideService(FeatureServiceInvocation, {
              scope: narrowed,
              principal: invocation.principal,
              pluginId: identity.pluginId,
              consumerPluginId: pluginId,
            }),
            Effect.catchTags({
              WebServiceHandlerError: ({ cause }) =>
                isFeatureServiceError(cause)
                  ? Effect.fail(cause)
                  : encodeError(cause).pipe(
                      Effect.tapError((error) =>
                        Effect.logDebug("webServices internal", {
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
            Effect.scoped,
          );
          const encoded = yield* encodeOutput(result).pipe(
            Effect.tapError((error) =>
              Effect.logDebug("webServices invalid-output", {
                errorType: error instanceof Error ? error.name : typeof error,
              }),
            ),
            Effect.mapError(() => new FeatureServiceError({ reason: "invalid-output" })),
          );
          if (!isCurrent()) return yield* new FeatureServiceError({ reason: "unavailable" });
          return encoded;
        }),
      });
    }),
  });

  const acquire: WebServiceContainer["acquire"] = Effect.fn("WebServices.acquire")((owner) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (disposed) return yield* new FeatureServiceError({ reason: "unavailable" });
        const key = ownerKey(owner);
        const existing = live.get(key);
        if (existing !== undefined) return existing.scoped;
        // The container owns this scope; release() closes it so provider finalizers run.
        const closeable = yield* Scope.make();
        const activations = new Map<string, ActivatedWebService>();
        const scoped: ScopedWebServices = { owner, activations };
        const activate = Effect.gen(function* () {
          for (const pluginId of plan.order) {
            if (planned.get(pluginId)?.unavailable !== undefined) continue;
            const services = new Map<string, ActivatedWebServiceHandle>();
            for (const implementation of input.implementations.get(pluginId) ?? []) {
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A remote acquisition failure is wrapped at this boundary.
              const handle = yield* implementation.acquire.pipe(
                Effect.provideService(FeatureServices, bind(scoped, pluginId)),
                Effect.provideService(FeatureState, statelessFeatureState),
                Effect.tapError((error) =>
                  Effect.logDebug("webServices unavailable", {
                    errorType: error instanceof Error ? error.name : typeof error,
                  }),
                ),
                Effect.mapError(() => new FeatureServiceError({ reason: "unavailable" })),
              );
              if (typeof handle !== "function")
                return yield* new FeatureServiceError({ reason: "unavailable" });
              services.set(implementation.localId, {
                definition: implementation.definition,
                handle,
              });
            }
            activations.set(pluginId, {
              releaseId: input.releaseIds.get(pluginId) ?? "",
              services,
            });
          }
        });
        // Providers register their finalizers on the owner's scope, so they outlive this acquisition.
        const acquired = yield* restore(activate).pipe(
          Scope.provide(closeable),
          Effect.tapError((error) =>
            Effect.logDebug("webServices unavailable", {
              errorType: error instanceof Error ? error.name : typeof error,
            }),
          ),
          Effect.mapError(() => new FeatureServiceError({ reason: "unavailable" })),
          Effect.exit,
        );
        if (Exit.isFailure(acquired) || disposed || live.has(key)) {
          yield* Scope.close(closeable, acquired);
          if (Exit.isFailure(acquired)) return yield* Effect.failCause(acquired.cause);
          const current = live.get(key);
          if (disposed || current === undefined)
            return yield* new FeatureServiceError({ reason: "unavailable" });
          return current.scoped;
        }
        live.set(key, { scoped, closeable });
        return scoped;
      }),
    ),
  );

  const release: WebServiceContainer["release"] = (scoped) => {
    const key = ownerKey(scoped.owner);
    const entry = live.get(key);
    if (entry === undefined || entry.scoped !== scoped) return Promise.resolve();
    live.delete(key);
    return Effect.runPromise(Scope.close(entry.closeable, Exit.void));
  };

  const acquired: WebServiceContainer["acquired"] = () =>
    [...live.values()].map(({ scoped }) => scoped);

  const leases = new Map<string, { count: number; controller: AbortController }>();
  const retain: WebServiceContainer["retain"] = (owner) => {
    const key = ownerKey(owner);
    let lease = leases.get(key);
    if (lease === undefined) {
      lease = { count: 0, controller: new AbortController() };
      leases.set(key, lease);
      void Effect.runPromiseExit(acquire(owner), { signal: lease.controller.signal });
    }
    const held = lease;
    held.count++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (leases.get(key) !== held || --held.count > 0) return;
      leases.delete(key);
      held.controller.abort();
      const scoped = live.get(key)?.scoped;
      if (scoped !== undefined) void release(scoped);
    };
  };

  const dispose: WebServiceContainer["dispose"] = async () => {
    disposed = true;
    for (const lease of leases.values()) lease.controller.abort();
    leases.clear();
    await Promise.all(acquired().map(release));
  };

  const forOwner = (owner: WebServiceOwner) => live.get(ownerKey(owner))?.scoped;
  return Object.freeze({
    plan: exposedPlan,
    acquire,
    bind,
    release,
    retain,
    forOwner,
    acquired,
    dispose,
  });
}
