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
import * as Scope from "effect/Scope";
import * as PartitionedSemaphore from "effect/PartitionedSemaphore";

/** The client lifetime a web service is bound to. */
export interface WebServiceOwner {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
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

export interface ScopedWebServices {
  readonly owner: WebServiceOwner;
  readonly activations: ReadonlyMap<string, ActivatedWebService>;
}

export interface WebServiceContainer {
  readonly plan: WebServicePlan;
  /** Leases the owner's shared providers until this acquisition is released. */
  readonly acquire: (
    owner: WebServiceOwner,
  ) => Effect.Effect<ScopedWebServices, FeatureServiceError>;
  /** Resolves a consumer's declared services against an acquired owner. */
  readonly bind: (scoped: ScopedWebServices, pluginId: string) => FeatureServices["Service"];
  /** Releases an acquired owner and runs provider finalizers in reverse order. Resolves when they finish. */
  readonly release: (scoped: ScopedWebServices) => Promise<void>;
  readonly forOwner: (owner: WebServiceOwner) => ScopedWebServices | undefined;
  /** Every owner that is currently acquired. */
  readonly acquired: () => ReadonlyArray<ScopedWebServices>;
  /** Releases every acquired owner. Plugin unload calls this so no provider outlives its release. */
  readonly dispose: () => Promise<void>;
}

const ownerKey = (owner: WebServiceOwner) =>
  JSON.stringify([owner.environmentId, owner.projectId, owner.threadId]);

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
  const plan = planFeatureDependencies(input.definitions, input.loaded, "web");
  const planned = new Map(plan.plugins.map((entry) => [entry.pluginId, entry]));
  const exposedPlan: WebServicePlan = Object.freeze({
    order: plan.order,
    plugins: planned,
  });
  const live = new Map<
    string,
    {
      readonly scoped: ScopedWebServices;
      readonly closeable: Scope.Closeable;
      readonly leases: Set<ScopedWebServices>;
    }
  >();
  const ownerLocks = PartitionedSemaphore.makeUnsafe<string>({ permits: 1 });
  const opening = new Set<Scope.Closeable>();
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
      const isCurrent = () => {
        const entry = live.get(ownerKey(current.owner));
        return (
          !disposed &&
          entry !== undefined &&
          (entry.scoped === current || entry.leases.has(current))
        );
      };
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
          // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- A remote handler failure is wrapped at this boundary.
          return yield* Effect.suspend(() => service.handle(value)).pipe(
            Effect.provideService(FeatureServiceInvocation, {
              scope: narrowed,
              principal: invocation.principal,
              pluginId: identity.pluginId,
              consumerPluginId: pluginId,
            }),
            Effect.mapError(
              (cause) => new FeatureServiceError({ reason: "provider-error", encodedError: cause }),
            ),
            Effect.scoped,
          );
        }),
      });
    }),
  });

  const acquire: WebServiceContainer["acquire"] = Effect.fn("WebServices.acquire")(
    function* (owner: WebServiceOwner) {
      if (disposed) return yield* new FeatureServiceError({ reason: "unavailable" });
      const key = ownerKey(owner);
      const existing = live.get(key);
      if (existing !== undefined) {
        const lease = { ...existing.scoped };
        existing.leases.add(lease);
        return lease;
      }
      // The container owns this scope; release() closes it so provider finalizers run.
      const closeable = yield* Scope.make();
      opening.add(closeable);
      let retained = false;
      const activations = new Map<string, ActivatedWebService>();
      const scoped: ScopedWebServices = { owner, activations };
      const activate = Effect.gen(function* () {
        for (const pluginId of plan.order) {
          if (disposed) return yield* new FeatureServiceError({ reason: "unavailable" });
          if (planned.get(pluginId)?.unavailable !== undefined) continue;
          const services = new Map<string, ActivatedWebServiceHandle>();
          for (const implementation of input.implementations.get(pluginId) ?? []) {
            // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- A remote acquisition failure is wrapped at this boundary.
            const handle = yield* implementation.acquire.pipe(
              Effect.provideService(FeatureServices, bind(scoped, pluginId)),
              Effect.provideService(FeatureState, statelessFeatureState),
              Effect.mapError(() => new FeatureServiceError({ reason: "unavailable" })),
            );
            if (typeof handle !== "function")
              return yield* new FeatureServiceError({ reason: "unavailable" });
            services.set(implementation.localId, { definition: implementation.definition, handle });
          }
          activations.set(pluginId, {
            releaseId: input.releaseIds.get(pluginId) ?? "",
            services,
          });
        }
      });
      // Providers register their finalizers on the owner's scope, so they outlive this acquisition.
      return yield* Effect.gen(function* () {
        yield* activate.pipe(
          Scope.provide(closeable),
          Effect.mapError(() => new FeatureServiceError({ reason: "unavailable" })),
        );
        if (disposed) return yield* new FeatureServiceError({ reason: "unavailable" });
        const lease = { ...scoped };
        live.set(key, { scoped, closeable, leases: new Set([lease]) });
        retained = true;
        return lease;
      }).pipe(
        Effect.onExit(() => {
          opening.delete(closeable);
          return retained ? Effect.void : Scope.close(closeable, Exit.void);
        }),
      );
    },
    (effect, owner) => ownerLocks.withPermit(ownerKey(owner))(effect),
  );

  const release: WebServiceContainer["release"] = (scoped) => {
    const key = ownerKey(scoped.owner);
    const entry = live.get(key);
    if (entry === undefined || !entry.leases.delete(scoped) || entry.leases.size > 0)
      return Promise.resolve();
    live.delete(key);
    return Effect.runPromise(Scope.close(entry.closeable, Exit.void));
  };

  const acquired: WebServiceContainer["acquired"] = () =>
    [...live.values()].map(({ scoped }) => scoped);

  const dispose: WebServiceContainer["dispose"] = async () => {
    disposed = true;
    const closeables = [...opening, ...[...live.values()].map((entry) => entry.closeable)];
    live.clear();
    await Promise.all(
      closeables.map((closeable) => Effect.runPromise(Scope.close(closeable, Exit.void))),
    );
  };

  const forOwner = (owner: WebServiceOwner) => live.get(ownerKey(owner))?.scoped;
  return Object.freeze({ plan: exposedPlan, acquire, bind, release, forOwner, acquired, dispose });
}
