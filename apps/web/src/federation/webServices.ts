import type { RpcSession } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { PlannedFeatureService } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  FeatureProjectStorage,
  FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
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
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

/** The mounted client lifetime web services are bound to. A new session is a new owner. */
export interface WebServiceOwner {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly session: RpcSession;
}

/** An admitted plugin, in activation order, with the bindings the plan resolved for it. */
export interface WebServicePlugin {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly services: ReadonlyArray<PlannedFeatureService>;
  readonly hasComposerValidator?: boolean;
  readonly implementations: ReadonlyArray<FeatureServiceImplementation>;
}

interface ActivatedService {
  readonly definition: FeatureServiceImplementation["definition"];
  readonly handle: Effect.Success<FeatureServiceImplementation["acquire"]>;
}

interface ScopedWebServices {
  readonly owner: WebServiceOwner;
  readonly withheld: ReadonlySet<string>;
  readonly activations: ReadonlyMap<string, ReadonlyMap<string, ActivatedService>>;
}

export interface WebServiceContainer {
  readonly hasServiceValidators: boolean;
  /** Holds the owner's providers until the returned release. The last release closes them. */
  readonly retain: (owner: WebServiceOwner) => () => void;
  /** Settles once a retained owner's acquisition finished, successfully or not. */
  readonly whenAcquired: (owner: WebServiceOwner) => Promise<void>;
  /** Null until the owner is acquired. Only required consumers of unavailable providers are withheld. */
  readonly withheld: (owner: WebServiceOwner) => ReadonlySet<string> | null;
  readonly subscribe: (listener: () => void) => () => void;
  /** Resolves a consumer's declared services against an acquired owner. */
  readonly bind: (owner: WebServiceOwner, pluginId: string) => FeatureServices["Service"];
  /** Closes every owner. Unloading the composition calls this so no provider outlives it. */
  readonly dispose: () => Promise<void>;
}

class WebServiceHandlerError extends Schema.TaggedError<
  WebServiceHandlerError,
  { readonly brand: unique symbol }
>()("WebServiceHandlerError", { cause: Schema.Defect() }) {}

const isFeatureServiceError = Schema.is(FeatureServiceError);
const unavailable = () => new FeatureServiceError({ reason: "unavailable" });

// Codec failures and provider errors can carry another plugin's private data. Only the reason crosses.
const sanitize =
  (reason: FeatureServiceError["reason"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logDebug("Web service call failed", {
          reason,
          errorType: error instanceof Error ? error.name : typeof error,
        }),
      ),
      Effect.mapError(() => new FeatureServiceError({ reason })),
    );

function scopeFor(
  token: FeatureServiceToken,
  caller: FeatureServiceScope,
): FeatureServiceScope | null {
  const { environmentId } = caller;
  switch (token.scope) {
    case "environment":
      return { type: "environment", environmentId };
    case "project":
      return caller.type === "environment"
        ? null
        : { type: "project", environmentId, projectId: caller.projectId };
    case "thread":
      return caller.type === "thread"
        ? { type: "thread", environmentId, projectId: caller.projectId, threadId: caller.threadId }
        : null;
  }
}

// The browser has neither feature state nor project collections.
const statelessFeatureState: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("A web service has no feature state capability.");
  },
};
const undeclaredStorage = () =>
  Effect.fail(new FeatureProjectStorageError({ reason: "undeclared" }));
const browserCapabilities = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(FeatureState, statelessFeatureState),
    Effect.provideService(FeatureProjectStorage, {
      read: undeclaredStorage,
      list: undeclaredStorage,
    }),
    Effect.provideService(FeatureProjectStorageWriter, { commit: undeclaredStorage }),
  );

/**
 * Owns web service providers per mounted owner. Providers acquire in plan order and their
 * finalizers run in reverse when the owner's last view, its session or the composition ends.
 */
export function createWebServiceContainer(
  plugins: ReadonlyArray<WebServicePlugin>,
): WebServiceContainer {
  const planned = new Map(plugins.map((plugin) => [plugin.pluginId, plugin]));
  const sessionIds = new WeakMap<RpcSession, number>();
  let nextSessionId = 0;
  const ownerKey = (owner: WebServiceOwner) => {
    let id = sessionIds.get(owner.session);
    if (id === undefined) sessionIds.set(owner.session, (id = nextSessionId++));
    return JSON.stringify([owner.environmentId, owner.projectId, owner.threadId, id]);
  };
  const live = new Map<string, { scoped: ScopedWebServices; closeable: Scope.Closeable }>();
  const leases = new Map<
    string,
    { count: number; controller: AbortController; acquired: Promise<unknown> }
  >();
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of listeners) listener();
  };
  let disposed = false;

  const bindScoped = (
    current: ScopedWebServices,
    pluginId: string,
  ): FeatureServices["Service"] => ({
    resolve: Effect.fn("WebServices.resolve")(function* (localId, token) {
      if (current.withheld.has(pluginId)) return yield* unavailable();
      const binding = planned.get(pluginId)?.services.find((entry) => entry.localId === localId);
      if (binding === undefined) return yield* new FeatureServiceError({ reason: "undeclared" });
      if (featureServiceKey(binding.token) !== featureServiceKey(token))
        return yield* new FeatureServiceError({ reason: "incompatible" });
      const identity = binding.provider;
      const service =
        identity === undefined
          ? undefined
          : current.activations.get(identity.pluginId)?.get(identity.localId);
      if (identity === undefined || service === undefined)
        return binding.required
          ? yield* unavailable()
          : Object.freeze({ status: "absent" as const });
      const isCurrent = () => !disposed && live.get(ownerKey(current.owner))?.scoped === current;
      const decodeInput = Schema.decodeUnknownEffect(service.definition.input);
      const encodeOutput = Schema.encodeEffect(service.definition.output);
      const encodeError = Schema.encodeEffect(service.definition.error);
      return Object.freeze({
        status: "bound" as const,
        provider: Object.freeze({
          pluginId: identity.pluginId,
          releaseId: planned.get(identity.pluginId)?.releaseId ?? "",
        }),
        invoke: Effect.fn("WebServices.invoke")(function* (value: unknown) {
          if (!isCurrent()) return yield* unavailable();
          const invocation = yield* FeatureServiceInvocation;
          const caller = invocation.scope;
          if (
            invocation.pluginId !== pluginId ||
            caller.environmentId !== current.owner.environmentId ||
            (caller.type !== "environment" && caller.projectId !== current.owner.projectId) ||
            (caller.type === "thread" && caller.threadId !== current.owner.threadId)
          )
            return yield* unavailable();
          const narrowed = scopeFor(binding.token, caller);
          if (narrowed === null) return yield* new FeatureServiceError({ reason: "incompatible" });
          // The consumer's SDK encoded the input; the provider's codecs decode it and encode replies.
          const decoded = yield* decodeInput(value).pipe(sanitize("invalid-input"));
          if (!isCurrent()) return yield* unavailable();
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The provider's declared error is encoded at this boundary.
          const result = yield* Effect.suspend(() => service.handle(decoded)).pipe(
            Effect.mapError((cause) => new WebServiceHandlerError({ cause })),
            browserCapabilities,
            Effect.provideService(FeatureServiceInvocation, {
              scope: Object.freeze(narrowed),
              principal: invocation.principal,
              pluginId: identity.pluginId,
              consumerPluginId: pluginId,
            }),
            Effect.catchTags({
              WebServiceHandlerError: ({ cause }) =>
                isFeatureServiceError(cause)
                  ? Effect.fail(cause)
                  : encodeError(cause).pipe(
                      sanitize("internal"),
                      Effect.flatMap((encodedError) =>
                        Effect.fail(
                          new FeatureServiceError({ reason: "provider-error", encodedError }),
                        ),
                      ),
                    ),
            }),
            Effect.scoped,
          );
          const encoded = yield* encodeOutput(result).pipe(sanitize("invalid-output"));
          if (!isCurrent()) return yield* unavailable();
          return encoded;
        }),
      });
    }),
  });

  const acquire = (owner: WebServiceOwner, signal: AbortSignal) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const key = ownerKey(owner);
        if (disposed || live.has(key)) return;
        const closeable = yield* Scope.make();
        const activations = new Map<string, Map<string, ActivatedService>>();
        const withheld = new Set<string>();
        const scoped: ScopedWebServices = { owner, activations, withheld };
        // Plan order makes a missing required dependency transitive. Optional bindings stay absent.
        for (const plugin of plugins) {
          if (
            plugin.services.some(
              ({ required, provider }) =>
                required &&
                (!provider || !activations.get(provider.pluginId)?.has(provider.localId)),
            )
          ) {
            withheld.add(plugin.pluginId);
            continue;
          }
          if (plugin.implementations.length === 0) continue;
          // Publish a plugin's handlers together. A failed factory rolls back just that plugin.
          const resources = yield* Scope.fork(closeable);
          const services = new Map<string, ActivatedService>();
          const activate = Effect.forEach(
            plugin.implementations,
            (implementation) =>
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Remote acquisition errors stay inside the owner.
              implementation.acquire.pipe(
                Effect.provideService(FeatureServices, bindScoped(scoped, plugin.pluginId)),
                browserCapabilities,
                sanitize("unavailable"),
                Effect.flatMap((handle) =>
                  typeof handle === "function"
                    ? Effect.sync(() => {
                        services.set(implementation.localId, {
                          definition: implementation.definition,
                          handle,
                        });
                      })
                    : Effect.fail(unavailable()),
                ),
              ),
            { discard: true },
          );
          const acquired = yield* restore(activate).pipe(Scope.provide(resources), Effect.exit);
          // A factory can interrupt itself. Only the owner's release cancels its other providers.
          if (signal.aborted || disposed) {
            yield* Scope.close(closeable, acquired);
            return;
          }
          if (Exit.isFailure(acquired)) {
            yield* Scope.close(resources, acquired);
            continue;
          }
          activations.set(plugin.pluginId, services);
        }
        if (signal.aborted || disposed || live.has(key)) {
          yield* Scope.close(closeable, Exit.void);
          return;
        }
        live.set(key, { scoped, closeable });
        publish();
      }),
    );

  const close = (key: string) => {
    const entry = live.get(key);
    if (entry === undefined) return Promise.resolve();
    live.delete(key);
    publish();
    return Effect.runPromise(Scope.close(entry.closeable, Exit.void));
  };

  return Object.freeze({
    hasServiceValidators: plugins.some(
      (plugin) =>
        plugin.hasComposerValidator && plugin.services.some((binding) => binding.required),
    ),
    withheld: (owner: WebServiceOwner) => live.get(ownerKey(owner))?.scoped.withheld ?? null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retain: (owner: WebServiceOwner) => {
      if (disposed) return () => {};
      const key = ownerKey(owner);
      let lease = leases.get(key);
      if (lease === undefined) {
        const controller = new AbortController();
        const acquired = Effect.runPromiseExit(acquire(owner, controller.signal), {
          signal: controller.signal,
        });
        lease = { count: 0, controller, acquired };
        leases.set(key, lease);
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
        void close(key);
      };
    },
    whenAcquired: async (owner: WebServiceOwner) => {
      await leases.get(ownerKey(owner))?.acquired;
    },
    bind: (owner: WebServiceOwner, pluginId: string) => {
      const scoped = live.get(ownerKey(owner))?.scoped;
      return scoped === undefined
        ? { resolve: () => Effect.fail(unavailable()) }
        : bindScoped(scoped, pluginId);
    },
    dispose: async () => {
      disposed = true;
      const pending = [...leases.values()];
      for (const lease of pending) lease.controller.abort();
      leases.clear();
      await Promise.all([
        ...pending.map((lease) => lease.acquired),
        ...[...live.keys()].map(close),
      ]);
      listeners.clear();
    },
  });
}
