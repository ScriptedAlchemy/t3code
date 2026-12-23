import {
  FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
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
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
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
  /** Completes when a plugin started, failed to start, timed out or lost its owner. */
  readonly settled: ReadonlyMap<string, Deferred.Deferred<void>>;
  readonly activations: Map<string, ReadonlyMap<string, ActivatedService>>;
  /** Stops a plugin that began starting, and finishes once everything it opened is closed. */
  readonly cleanups: Map<string, Effect.Effect<void>>;
  // Snapshots for `useSyncExternalStore`: replaced on change, never mutated.
  blocked: ReadonlySet<string>;
  withheld: ReadonlySet<string>;
}

type BoundClientServices = FeatureServices["Service"] & {
  /** Whether the provider behind a declared service still serves this owner. */
  readonly isCurrent: (localId: string) => boolean;
};

interface RetainedOwner {
  readonly scoped: ScopedClientServices;
  readonly controller: AbortController;
  acquired: Promise<unknown>;
  leases: number;
}

export interface ClientServiceContainer<Owner extends ClientServiceOwner = ClientServiceOwner> {
  readonly hasServiceValidators: boolean;
  /** Holds the owner's providers until the returned release. The last release closes them. */
  readonly retain: (owner: Owner) => () => void;
  /** Settles once every provider of a retained owner has started, failed or timed out. */
  readonly whenAcquired: (owner: Owner) => Promise<void>;
  /** Null unless the owner is retained. Only required consumers of unavailable providers are withheld. */
  readonly withheld: (owner: Owner) => ReadonlySet<string> | null;
  /** Consumers that cannot run yet: withheld ones, and those whose required providers still start. */
  readonly blocked: (owner: Owner) => ReadonlySet<string> | null;
  readonly subscribe: (listener: () => void) => () => void;
  /** Resolves a consumer's declared services. A resolution waits only for the provider it names. */
  readonly bind: (owner: Owner, pluginId: string) => BoundClientServices;
  /** Closes every owner. Unloading the composition calls this so no provider outlives it. */
  readonly dispose: () => Promise<void>;
}

class ClientServiceHandlerError extends Schema.TaggedError<
  ClientServiceHandlerError,
  { readonly brand: unique symbol }
>()("ClientServiceHandlerError", { cause: Schema.Defect() }) {}

const without = (set: ReadonlySet<string>, value: string): ReadonlySet<string> =>
  new Set([...set].filter((entry) => entry !== value));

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

/** A finalizer that crashes must not keep other plugins from closing, or fail whoever closed them. */
const reportCrash =
  (pluginId: string) =>
  <A>(cleanup: Effect.Effect<A>): Effect.Effect<void> =>
    cleanup.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        return Effect.logWarning("Client service provider did not close cleanly", {
          pluginId,
          errorType: error instanceof Error ? error.name : typeof error,
        });
      }),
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
 * Owns client service providers per mounted owner. They start when the owner is retained, each after
 * the providers it declares. They stop when the owner's last view, its session or the composition
 * ends, each after the providers that depend on it.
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
  const live = new Map<string, RetainedOwner>();
  const consumers: ReadonlySet<string> = new Set(
    plugins
      .filter(({ services }) => services.some(({ required }) => required))
      .map(({ pluginId }) => pluginId),
  );
  const dependents = (pluginId: string) =>
    plugins.filter(({ services }) =>
      services.some(({ provider }) => provider?.pluginId === pluginId),
    );
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of listeners) listener();
  };
  let disposed = false;
  const isRetained = (scoped: ScopedClientServices) =>
    live.get(ownerKey(scoped.owner))?.scoped === scoped;
  const awaitProvider = (scoped: ScopedClientServices, pluginId: string) => {
    const settled = scoped.settled.get(pluginId);
    return settled === undefined ? Effect.void : Deferred.await(settled);
  };

  const bindingOf = (pluginId: string, localId: string) =>
    planned.get(pluginId)?.services.find((entry) => entry.localId === localId);

  const bindScoped = (current: ScopedClientServices, pluginId: string): BoundClientServices => {
    const serves = (localId: string) => {
      const provider = bindingOf(pluginId, localId)?.provider;
      return (
        !disposed &&
        isRetained(current) &&
        provider !== undefined &&
        planned.get(provider.pluginId)?.isActive?.() !== false
      );
    };
    return {
      isCurrent: serves,
      resolve: Effect.fn("ClientServices.resolve")(function* (localId, token) {
        if (current.withheld.has(pluginId)) return yield* unavailable();
        const binding = bindingOf(pluginId, localId);
        if (binding === undefined) return yield* new FeatureServiceError({ reason: "undeclared" });
        if (featureServiceKey(binding.token) !== featureServiceKey(token))
          return yield* new FeatureServiceError({ reason: "incompatible" });
        const identity = binding.provider;
        if (identity !== undefined) yield* awaitProvider(current, identity.pluginId);
        const service =
          identity === undefined
            ? undefined
            : current.activations.get(identity.pluginId)?.get(identity.localId);
        if (identity === undefined || service === undefined)
          return binding.required
            ? yield* unavailable()
            : Object.freeze({ status: "absent" as const });
        const provider = planned.get(identity.pluginId);
        const isCurrent = () => serves(localId);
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
            if (narrowed === null)
              return yield* new FeatureServiceError({ reason: "incompatible" });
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
    };
  };

  const start = Effect.fn("ClientServices.start")(function* (
    scoped: ScopedClientServices,
    plugin: ClientServicePlugin,
  ) {
    const settled = (required: boolean) =>
      Effect.forEach(
        plugin.services,
        (binding) =>
          binding.required === required && binding.provider
            ? awaitProvider(scoped, binding.provider.pluginId)
            : Effect.void,
        { discard: true },
      );
    if (scoped.blocked.has(plugin.pluginId)) {
      yield* settled(true);
      // Closing an owner settles its providers too. Nothing may start or publish after that.
      if (!isRetained(scoped)) return;
      // A missing required dependency is transitive. Optional bindings stay absent.
      const missing = plugin.services.some(
        ({ required, provider }) =>
          required &&
          (!provider || !scoped.activations.get(provider.pluginId)?.has(provider.localId)),
      );
      if (missing) scoped.withheld = new Set([...scoped.withheld, plugin.pluginId]);
      else scoped.blocked = without(scoped.blocked, plugin.pluginId);
      publish();
      if (missing) return;
    }
    if (plugin.implementations.length === 0) return;
    yield* settled(false);
    if (!isRetained(scoped)) return;
    const resources = Scope.makeUnsafe();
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
    ).pipe(Scope.provide(resources));
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // On record before the factory runs, because the factory itself can end its owner.
        const begun = Deferred.makeUnsafe<Fiber.Fiber<void, FeatureServiceError>>();
        scoped.cleanups.set(
          plugin.pluginId,
          Deferred.await(begun).pipe(
            Effect.flatMap((fiber) => Effect.andThen(Fiber.interrupt(fiber), Fiber.await(fiber))),
            // Its owner ended first, so even a factory that finished never counted as started.
            Effect.flatMap((exit) =>
              Scope.close(resources, Exit.isSuccess(exit) ? Exit.interrupt() : exit),
            ),
            reportCrash(plugin.pluginId),
          ),
        );
        // Detached, so an acquisition that ignores interruption cannot hold up its dependents.
        const fiber = yield* Effect.forkDetach(activate, { startImmediately: true });
        yield* Deferred.succeed(begun, fiber);
        const acquired = yield* restore(
          Fiber.await(fiber).pipe(Effect.timeoutOption(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS)),
        );
        // Publish a plugin's handlers together. A failed factory rolls back just that plugin.
        if (Option.isSome(acquired) && Exit.isSuccess(acquired.value)) {
          scoped.activations.set(plugin.pluginId, services);
          scoped.cleanups.set(
            plugin.pluginId,
            Scope.close(resources, Exit.void).pipe(reportCrash(plugin.pluginId)),
          );
          return;
        }
        if (Option.isNone(acquired))
          yield* Effect.logWarning("Client service provider did not start in time", {
            pluginId: plugin.pluginId,
            timeoutMs: FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
          });
        // On record first here too, because a finalizer can end the owner as well.
        const rolledBack = Deferred.makeUnsafe<void>();
        scoped.cleanups.set(plugin.pluginId, Deferred.await(rolledBack));
        // A late acquisition may never end, so its scope closes now and finalizes what still arrives.
        yield* Effect.forkDetach(
          (Option.isSome(acquired)
            ? Scope.close(resources, acquired.value)
            : Effect.all(
                [Fiber.interrupt(fiber), Scope.close(resources, Exit.fail(unavailable()))],
                { concurrency: "unbounded", discard: true },
              )
          ).pipe(
            reportCrash(plugin.pluginId),
            Effect.ensuring(Deferred.succeed(rolledBack, undefined)),
          ),
          { startImmediately: true },
        );
      }),
    );
  });

  /** Starts every provider at once. Each waits only for the providers it declares. */
  const open = (owner: ClientServiceOwner, key: string) => {
    const controller = new AbortController();
    const settled = new Map(
      plugins.map(({ pluginId }) => [pluginId, Deferred.makeUnsafe<void>()] as const),
    );
    const scoped: ScopedClientServices = {
      owner,
      settled,
      activations: new Map(),
      cleanups: new Map(),
      blocked: consumers,
      withheld: new Set(),
    };
    const startAll = Effect.forEach(
      plugins,
      (plugin) =>
        start(scoped, plugin).pipe(
          Effect.ensuring(Deferred.succeed(settled.get(plugin.pluginId)!, undefined)),
        ),
      { concurrency: "unbounded", discard: true },
    );
    const retained: RetainedOwner = {
      scoped,
      controller,
      acquired: Promise.resolve(),
      leases: 0,
    };
    // Registered first, because providers can start and publish before the next line returns.
    live.set(key, retained);
    retained.acquired = Effect.runPromiseExit(startAll, { signal: controller.signal });
    return retained;
  };

  /** Stops each provider after its dependents. One that never stops holds up only its dependencies. */
  const stopAll = ({ cleanups }: ScopedClientServices) => {
    const stopped = new Map(
      plugins.map(({ pluginId }) => [pluginId, Deferred.makeUnsafe<void>()] as const),
    );
    return Effect.forEach(
      [...plugins].reverse(),
      ({ pluginId }) =>
        Effect.forEach(
          dependents(pluginId),
          (dependent) => Deferred.await(stopped.get(dependent.pluginId)!),
          { discard: true },
        ).pipe(
          Effect.andThen(Effect.suspend(() => cleanups.get(pluginId) ?? Effect.void)),
          Effect.andThen(Deferred.succeed(stopped.get(pluginId)!, undefined)),
        ),
      { concurrency: "unbounded", discard: true },
    );
  };

  const close = async (key: string, { scoped, controller, acquired }: RetainedOwner) => {
    live.delete(key);
    controller.abort();
    // Views that never saw a consumer settle have nothing to update.
    if (scoped.blocked !== consumers || scoped.withheld.size > 0) publish();
    await Effect.runPromise(stopAll(scoped));
    await acquired;
  };

  return Object.freeze({
    hasServiceValidators: plugins.some(
      (plugin) =>
        plugin.hasComposerValidator && plugin.services.some((binding) => binding.required),
    ),
    withheld: (owner: ClientServiceOwner) => live.get(ownerKey(owner))?.scoped.withheld ?? null,
    blocked: (owner: ClientServiceOwner) => live.get(ownerKey(owner))?.scoped.blocked ?? null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retain: (owner: ClientServiceOwner) => {
      if (disposed) return () => {};
      const key = ownerKey(owner);
      const held = live.get(key) ?? open(owner, key);
      held.leases++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (live.get(key) !== held || --held.leases > 0) return;
        void close(key, held);
      };
    },
    whenAcquired: async (owner: ClientServiceOwner) => {
      await live.get(ownerKey(owner))?.acquired;
    },
    bind: (owner: ClientServiceOwner, pluginId: string) => {
      const scoped = live.get(ownerKey(owner))?.scoped;
      return scoped === undefined
        ? { resolve: () => Effect.fail(unavailable()), isCurrent: () => false }
        : bindScoped(scoped, pluginId);
    },
    dispose: async () => {
      disposed = true;
      await Promise.all([...live].map(([key, retained]) => close(key, retained)));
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
  // A contribution can call from a layout effect, before its host retains the owner in the same
  // commit. React runs one commit's effects synchronously, so a microtask later the owner is held.
  await Promise.resolve();
  if (signal.aborted) return { ok: false, code: "cancelled", retryable: false };
  const { environmentId, projectId, threadId } = owner;
  const scope: FeatureServiceScope =
    projectId === null
      ? { type: "environment", environmentId }
      : threadId === null
        ? { type: "project", environmentId, projectId }
        : { type: "thread", environmentId, projectId, threadId };
  const services = container.bind(owner, pluginId);
  const request = resolveFeatureService(localId, definition).pipe(
    Effect.provideService(FeatureServices, services),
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
  // Decoding the answer can take time, and its provider can be withdrawn meanwhile.
  const answered = Result.isSuccess(result) || !isFeatureServiceError(result.failure);
  if (answered && !services.isCurrent(localId))
    return { ok: false, code: "unavailable", retryable: false };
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
