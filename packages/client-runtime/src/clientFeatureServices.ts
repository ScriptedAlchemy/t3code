import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { FeatureResult } from "@t3tools/plugin-api/feature-client";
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
  resolveFeatureService,
  type FeatureServiceDefinition,
  type FeatureServiceImplementation,
  type FeatureServiceScope,
  type FeatureServiceToken,
} from "@t3tools/plugin-api/feature-services";
import { FeatureState } from "@t3tools/plugin-api/feature-state";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

/** The mounted client lifetime services are bound to. A new session is a new owner. */
export interface ClientServiceOwner {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly session: object;
}

/** An admitted plugin, in activation order, with the bindings the plan resolved for it. */
export interface ClientServicePlugin {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly services: ReadonlyArray<PlannedFeatureService>;
  readonly hasComposerValidator?: boolean;
  readonly implementations: ReadonlyArray<FeatureServiceImplementation>;
  /** False once a host that can withdraw a single plugin has done so. Its consumers see `unavailable`. */
  readonly isActive?: () => boolean;
}

interface ActivatedService {
  readonly definition: FeatureServiceImplementation["definition"];
  readonly handle: Effect.Success<FeatureServiceImplementation["acquire"]>;
}

interface ScopedClientServices {
  readonly owner: ClientServiceOwner;
  readonly withheld: ReadonlySet<string>;
  readonly activations: ReadonlyMap<string, ReadonlyMap<string, ActivatedService>>;
}

export interface ClientServiceContainer<Owner extends ClientServiceOwner = ClientServiceOwner> {
  readonly hasServiceValidators: boolean;
  /** Holds the owner's providers until the returned release. The last release closes them. */
  readonly retain: (owner: Owner) => () => void;
  /** Settles once a retained owner's acquisition finished, successfully or not. */
  readonly whenAcquired: (owner: Owner) => Promise<void>;
  /** Null until the owner is acquired. Only required consumers of unavailable providers are withheld. */
  readonly withheld: (owner: Owner) => ReadonlySet<string> | null;
  readonly subscribe: (listener: () => void) => () => void;
  /** Resolves a consumer's declared services against an acquired owner. */
  readonly bind: (owner: Owner, pluginId: string) => FeatureServices["Service"];
  /** Closes every owner. Unloading the composition calls this so no provider outlives it. */
  readonly dispose: () => Promise<void>;
}

class ClientServiceHandlerError extends Schema.TaggedError<
  ClientServiceHandlerError,
  { readonly brand: unique symbol }
>()("ClientServiceHandlerError", { cause: Schema.Defect() }) {}

const isFeatureServiceError = Schema.is(FeatureServiceError);
const unavailable = () => new FeatureServiceError({ reason: "unavailable" });

// Codec failures and provider errors can carry another plugin's private data. Only the reason crosses.
const sanitize =
  (reason: FeatureServiceError["reason"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logDebug("Client service call failed", {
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

// A client has neither feature state nor project collections.
const statelessFeatureState: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("A client service has no feature state capability.");
  },
};
const undeclaredStorage = () =>
  Effect.fail(new FeatureProjectStorageError({ reason: "undeclared" }));
const clientCapabilities = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(FeatureState, statelessFeatureState),
    Effect.provideService(FeatureProjectStorage, {
      read: undeclaredStorage,
      list: undeclaredStorage,
    }),
    Effect.provideService(FeatureProjectStorageWriter, { commit: undeclaredStorage }),
  );

/**
 * Owns client service providers per mounted owner. Providers acquire in plan order and their
 * finalizers run in reverse when the owner's last view, its session or the composition ends.
 */
export function createClientServiceContainer(
  plugins: ReadonlyArray<ClientServicePlugin>,
): ClientServiceContainer {
  const planned = new Map(plugins.map((plugin) => [plugin.pluginId, plugin]));
  const sessionIds = new WeakMap<object, number>();
  let nextSessionId = 0;
  const ownerKey = (owner: ClientServiceOwner) => {
    let id = sessionIds.get(owner.session);
    if (id === undefined) sessionIds.set(owner.session, (id = nextSessionId++));
    return JSON.stringify([owner.environmentId, owner.projectId, owner.threadId, id]);
  };
  const live = new Map<string, { scoped: ScopedClientServices; closeable: Scope.Closeable }>();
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
    current: ScopedClientServices,
    pluginId: string,
  ): FeatureServices["Service"] => ({
    resolve: Effect.fn("ClientServices.resolve")(function* (localId, token) {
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
      const provider = planned.get(identity.pluginId);
      const isCurrent = () =>
        !disposed &&
        live.get(ownerKey(current.owner))?.scoped === current &&
        provider?.isActive?.() !== false;
      const decodeInput = Schema.decodeUnknownEffect(service.definition.input);
      const encodeOutput = Schema.encodeEffect(service.definition.output);
      const encodeError = Schema.encodeEffect(service.definition.error);
      return Object.freeze({
        status: "bound" as const,
        provider: Object.freeze({
          pluginId: identity.pluginId,
          releaseId: provider?.releaseId ?? "",
        }),
        invoke: Effect.fn("ClientServices.invoke")(function* (value: unknown) {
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
            Effect.mapError((cause) => new ClientServiceHandlerError({ cause })),
            clientCapabilities,
            Effect.provideService(FeatureServiceInvocation, {
              scope: Object.freeze(narrowed),
              principal: invocation.principal,
              pluginId: identity.pluginId,
              consumerPluginId: pluginId,
            }),
            Effect.catchTags({
              ClientServiceHandlerError: ({ cause }) =>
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

  const acquire = (owner: ClientServiceOwner, signal: AbortSignal) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const key = ownerKey(owner);
        if (disposed || live.has(key)) return;
        const closeable = yield* Scope.make();
        const activations = new Map<string, Map<string, ActivatedService>>();
        const withheld = new Set<string>();
        const scoped: ScopedClientServices = { owner, activations, withheld };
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
                clientCapabilities,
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
    withheld: (owner: ClientServiceOwner) => live.get(ownerKey(owner))?.scoped.withheld ?? null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retain: (owner: ClientServiceOwner) => {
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
    whenAcquired: async (owner: ClientServiceOwner) => {
      await leases.get(ownerKey(owner))?.acquired;
    },
    bind: (owner: ClientServiceOwner, pluginId: string) => {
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

/** Calls a consumer's declared service for a retained owner. Aborting ends this call only. */
export async function invokeClientService<Owner extends ClientServiceOwner, Input, Output, Error>(
  container: ClientServiceContainer<Owner>,
  caller: {
    readonly owner: Owner;
    readonly pluginId: string;
    readonly principal: FeatureServiceInvocation["Service"]["principal"];
    readonly signal: AbortSignal;
  },
  localId: string,
  definition: FeatureServiceDefinition<Input, Output, Error>,
  input: Input,
): Promise<FeatureResult<Output, Error>> {
  const { owner, pluginId, principal, signal } = caller;
  const { environmentId, projectId, threadId } = owner;
  const scope: FeatureServiceScope =
    projectId === null
      ? { type: "environment", environmentId }
      : threadId === null
        ? { type: "project", environmentId, projectId }
        : { type: "thread", environmentId, projectId, threadId };
  const request = Effect.promise(() => container.whenAcquired(owner)).pipe(
    Effect.flatMap(() =>
      resolveFeatureService(localId, definition).pipe(
        Effect.provideService(FeatureServices, container.bind(owner, pluginId)),
      ),
    ),
    Effect.flatMap((binding) =>
      binding.status === "bound"
        ? binding.invoke(input).pipe(
            Effect.provideService(FeatureServiceInvocation, {
              scope,
              principal,
              pluginId,
              consumerPluginId: pluginId,
            }),
          )
        : Effect.fail(unavailable()),
    ),
    Effect.scoped,
    Effect.result,
  );
  const exit = await Effect.runPromiseExit(request, { signal });
  if (signal.aborted) return { ok: false, code: "cancelled", retryable: false };
  if (Exit.isFailure(exit)) return { ok: false, code: "internal", retryable: false };
  const result = exit.value;
  if (Result.isSuccess(result)) return { ok: true, value: result.success };
  const error = result.failure;
  if (!isFeatureServiceError(error))
    return { ok: false, code: "plugin-error", retryable: false, pluginError: error };
  const code =
    error.reason === "incompatible" || error.reason === "invalid-input"
      ? error.reason
      : error.reason === "undeclared" || error.reason === "unavailable"
        ? "unavailable"
        : "internal";
  return { ok: false, code, retryable: false };
}
