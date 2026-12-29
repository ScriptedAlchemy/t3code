import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FEATURE_PLUGIN_START_LIMIT_MS,
  FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
} from "@t3tools/contracts/plugins";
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

/** How far one plugin's start has come for one owner. */
interface PluginStart {
  /** The host waits no longer: the plugin started, never will, or takes too long. */
  readonly settled: Deferred.Deferred<void>;
  /** The attempt is over, which can be after it settled. Only then is it certain whether it started. */
  readonly over: Deferred.Deferred<void>;
  readonly withdrawn: Deferred.Deferred<void>;
  /** Stops the plugin, and finishes once everything it opened is closed. */
  cleanup: Effect.Effect<void>;
}

interface ScopedClientServices {
  readonly owner: ClientServiceOwner;
  readonly starts: ReadonlyMap<string, PluginStart>;
  readonly activations: Map<string, ReadonlyMap<string, ActivatedService>>;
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
  running: Promise<unknown>;
  leases: number;
}

export interface ClientServiceContainer<Owner extends ClientServiceOwner = ClientServiceOwner> {
  readonly hasServiceValidators: boolean;
  /** Holds the owner's providers until the returned release. The last release closes them. */
  readonly retain: (owner: Owner) => () => void;
  /** Settles once the host waits for none of a retained owner's providers. Slow ones may still start. */
  readonly whenAcquired: (owner: Owner) => Promise<void>;
  /** Null unless the owner is retained. Only required consumers of unavailable providers are withheld. */
  readonly withheld: (owner: Owner) => ReadonlySet<string> | null;
  /** Consumers that cannot run yet: withheld ones, and those whose required providers still start. */
  readonly blocked: (owner: Owner) => ReadonlySet<string> | null;
  readonly subscribe: (listener: () => void) => () => void;
  /** Resolves a consumer's declared services. A resolution waits only for the provider it names. */
  readonly bind: (owner: Owner, pluginId: string) => BoundClientServices;
  /** Withdraws inactive providers and their required consumers, including unfinished starts. */
  readonly stopWithdrawn: () => void;
  /** Closes every owner, and settles once they are closed. Unloading the composition calls this. */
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

/** Built-in errors a crash may be logged as. A plugin can put anything in an error's own name. */
const crashTypes = [TypeError, RangeError, ReferenceError, SyntaxError, Error];
const crashType = (error: unknown) =>
  crashTypes.find((type) => error instanceof type)?.name ?? typeof error;

/** A crash while a plugin stops must not keep others from closing, or fail whoever closed them. */
const reportCrash =
  (pluginId: string) =>
  <A, E>(cleanup: Effect.Effect<A, E>): Effect.Effect<void> =>
    cleanup.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) => {
        return Effect.logWarning("Client service provider did not close cleanly", {
          pluginId,
          errorType: crashType(Cause.squash(cause)),
        });
      }),
    );

/** A start the host stopped fails as expected. One that crashed while it stopped did not. */
const reportStopped = <A, E>(pluginId: string, start: Exit.Exit<A, E>) =>
  Exit.hasDies(start) ? reportCrash(pluginId)(start) : Effect.void;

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
      scan: undeclaredStorage,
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
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        // It must not keep other listeners from hearing, or the caller from closing its view.
        Effect.runSync(
          Effect.logWarning("Client service listener failed", { errorType: crashType(error) }),
        );
      }
    }
  };
  let disposed = false;
  const isRetained = (scoped: ScopedClientServices) =>
    live.get(ownerKey(scoped.owner))?.scoped === scoped;
  const isActive = (pluginId: string) => planned.get(pluginId)?.isActive?.() !== false;
  const settleWithdrawn = (scoped: ScopedClientServices) => {
    const missing = new Set<string>();
    // Activation order puts each provider before its consumers, so one pass reaches the whole chain.
    for (const { pluginId, services } of plugins) {
      const own = scoped.starts.get(pluginId)!;
      if (Deferred.isDoneUnsafe(own.withdrawn)) continue;
      const lostRequirement = services.some(({ required, provider }) => {
        const start = required && provider ? scoped.starts.get(provider.pluginId) : undefined;
        return start !== undefined && Deferred.isDoneUnsafe(start.withdrawn);
      });
      if (!lostRequirement && isActive(pluginId)) continue;
      if (lostRequirement) missing.add(pluginId);
      scoped.activations.delete(pluginId);
      Effect.runSync(
        Effect.andThen(
          Deferred.succeed(own.withdrawn, undefined),
          Deferred.succeed(own.settled, undefined),
        ),
      );
    }
    if (missing.size > 0) {
      scoped.blocked = new Set([...scoped.blocked, ...missing]);
      scoped.withheld = new Set([...scoped.withheld, ...missing]);
      if (isRetained(scoped)) publish();
    }
  };
  const awaitProvider = (scoped: ScopedClientServices, pluginId: string) => {
    const provider = scoped.starts.get(pluginId);
    return provider === undefined ? Effect.void : Deferred.await(provider.settled);
  };

  const bindingOf = (pluginId: string, localId: string) =>
    planned.get(pluginId)?.services.find((entry) => entry.localId === localId);

  const bindScoped = (current: ScopedClientServices, pluginId: string): BoundClientServices => {
    const serves = (localId: string) => {
      const provider = bindingOf(pluginId, localId)?.provider;
      return (
        !disposed &&
        isRetained(current) &&
        !current.withheld.has(pluginId) &&
        provider !== undefined &&
        isActive(provider.pluginId) &&
        current.activations.get(provider.pluginId)?.has(provider.localId) === true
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
        if (current.withheld.has(pluginId)) return yield* unavailable();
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
          isCurrent,
          provider: Object.freeze({
            pluginId: identity.pluginId,
            releaseId: provider?.releaseId ?? "",
          }),
          invoke: Effect.fn("ClientServices.invoke")(function* (value: unknown) {
            // Decoding the input runs the provider's code, so a withdrawn one is refused before that.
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
    const { pluginId } = plugin;
    const own = scoped.starts.get(pluginId)!;
    const awaitProviders = (
      required: boolean,
      wait: (start: PluginStart) => Effect.Effect<unknown>,
    ) =>
      Effect.forEach(
        plugin.services,
        (binding) => {
          const provider = binding.provider && scoped.starts.get(binding.provider.pluginId);
          return binding.required === required && provider ? wait(provider) : Effect.void;
        },
        { discard: true },
      );
    // Closing an owner settles its providers too. Nothing may start or publish after that.
    const isWanted = () =>
      isRetained(scoped) && isActive(pluginId) && !Deferred.isDoneUnsafe(own.withdrawn);
    // Missing a required provider is transitive. One that was withdrawn after it started is missing
    // too. Optional bindings stay absent.
    const isMissingProvider = () =>
      plugin.services.some(
        ({ required, provider }) =>
          required &&
          (!provider ||
            !isActive(provider.pluginId) ||
            !scoped.activations.get(provider.pluginId)?.has(provider.localId)),
      );
    if (scoped.blocked.has(pluginId)) {
      yield* awaitProviders(true, ({ settled }) => Deferred.await(settled));
      if (!isRetained(scoped)) return;
      if (!isWanted() || isMissingProvider()) {
        scoped.withheld = new Set([...scoped.withheld, pluginId]);
        publish();
        yield* Deferred.succeed(own.settled, undefined);
        // A provider can still start in the background. This plugin then follows it.
        yield* awaitProviders(true, ({ over }) => Deferred.await(over));
        if (!isWanted() || isMissingProvider()) return;
        scoped.withheld = without(scoped.withheld, pluginId);
      }
      scoped.blocked = without(scoped.blocked, pluginId);
      publish();
    }
    if (plugin.implementations.length === 0) return;
    yield* awaitProviders(false, ({ settled }) => Deferred.await(settled));
    // Checked again after the last wait, during which a required provider can be withdrawn.
    if (!isWanted() || isMissingProvider()) return;
    const resources = Scope.makeUnsafe();
    const services = new Map<string, ActivatedService>();
    const activate = Effect.forEach(
      plugin.implementations,
      (implementation) =>
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Remote acquisition errors stay inside the owner.
        implementation.acquire.pipe(
          Effect.provideService(FeatureServices, bindScoped(scoped, pluginId)),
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
        own.cleanup = Deferred.await(begun).pipe(
          Effect.flatMap((fiber) => Effect.andThen(Fiber.interrupt(fiber), Fiber.await(fiber))),
          // Its owner ended first, so even a factory that finished never counted as started.
          Effect.flatMap((exit) =>
            Effect.andThen(
              reportStopped(pluginId, exit),
              Scope.close(resources, Exit.isSuccess(exit) ? Exit.interrupt() : exit),
            ),
          ),
          reportCrash(pluginId),
        );
        // Detached, so an acquisition that ignores interruption cannot hold up its dependents.
        const fiber = yield* Effect.forkDetach(activate, { startImmediately: true });
        yield* Deferred.succeed(begun, fiber);
        const failed = Exit.fail(unavailable());
        const outcome = Effect.raceFirst(
          Fiber.await(fiber),
          Effect.as(Deferred.await(own.withdrawn), failed),
        );
        let ended = yield* restore(
          outcome.pipe(Effect.timeoutOption(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS)),
        );
        if (Option.isNone(ended)) {
          yield* Effect.logWarning("Client service provider is still starting", {
            pluginId,
            elapsedMs: FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
          });
          yield* Deferred.succeed(own.settled, undefined);
          ended = yield* restore(
            outcome.pipe(
              Effect.timeoutOption(
                FEATURE_PLUGIN_START_LIMIT_MS - FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
              ),
            ),
          );
          if (Option.isNone(ended))
            yield* Effect.logWarning("Client service provider did not start in time", {
              pluginId,
              timeoutMs: FEATURE_PLUGIN_START_LIMIT_MS,
            });
        }
        const exit = Option.getOrElse(ended, () => failed);
        // Publish a plugin's handlers together. A failed factory rolls back just that plugin.
        if (Exit.isSuccess(exit) && isWanted() && !isMissingProvider()) {
          scoped.activations.set(pluginId, services);
          own.cleanup = Scope.close(resources, Exit.void).pipe(reportCrash(pluginId));
          return;
        }
        // On record first here too, because a finalizer can end the owner as well.
        const rolledBack = Deferred.makeUnsafe<void>();
        own.cleanup = Deferred.await(rolledBack);
        // A late acquisition may never end, so its scope closes now and finalizes what still arrives.
        yield* Effect.forkDetach(
          Effect.all(
            [
              Effect.andThen(Fiber.interrupt(fiber), Fiber.await(fiber)).pipe(
                // One that ended by itself was not stopped, so its failure is not a crash to report.
                Effect.flatMap((end) =>
                  exit === failed ? reportStopped(pluginId, end) : Effect.void,
                ),
              ),
              Scope.close(resources, Exit.isSuccess(exit) ? failed : exit).pipe(
                reportCrash(pluginId),
              ),
            ],
            { concurrency: "unbounded", discard: true },
          ).pipe(Effect.ensuring(Deferred.succeed(rolledBack, undefined))),
          { startImmediately: true },
        );
      }),
    );
  });

  /** Starts every provider at once. Each waits only for the providers it declares. */
  const open = (owner: ClientServiceOwner, key: string) => {
    const controller = new AbortController();
    const starts = new Map(
      plugins.map(({ pluginId }): [string, PluginStart] => [
        pluginId,
        {
          settled: Deferred.makeUnsafe(),
          over: Deferred.makeUnsafe(),
          withdrawn: Deferred.makeUnsafe(),
          cleanup: Effect.void,
        },
      ]),
    );
    const scoped: ScopedClientServices = {
      owner,
      starts,
      activations: new Map(),
      blocked: consumers,
      withheld: new Set(),
    };
    const startAll = Effect.forEach(
      plugins,
      (plugin) => {
        const { settled, over } = starts.get(plugin.pluginId)!;
        return start(scoped, plugin).pipe(
          Effect.ensuring(
            Effect.andThen(Deferred.succeed(settled, undefined), Deferred.succeed(over, undefined)),
          ),
        );
      },
      { concurrency: "unbounded", discard: true },
    );
    const retained: RetainedOwner = {
      scoped,
      controller,
      running: Promise.resolve(),
      leases: 0,
    };
    settleWithdrawn(scoped);
    // Registered first, because providers can start and publish before the next line returns.
    live.set(key, retained);
    retained.running = Effect.runPromiseExit(startAll, { signal: controller.signal });
    return retained;
  };

  /** Stops each provider after its dependents. One that never stops holds up only its dependencies. */
  const stopAll = ({ starts }: ScopedClientServices) => {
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
          Effect.andThen(Effect.suspend(() => starts.get(pluginId)!.cleanup)),
          Effect.andThen(Deferred.succeed(stopped.get(pluginId)!, undefined)),
        ),
      { concurrency: "unbounded", discard: true },
    );
  };

  const closing = new Set<Deferred.Deferred<void>>();
  /** A finalizer can end another view, so this skips an owner that is already closing. */
  const close = (key: string, retained: RetainedOwner) => {
    if (live.get(key) !== retained) return;
    live.delete(key);
    const { scoped, controller } = retained;
    // On record before anything else runs, because a listener or finalizer can call `dispose`.
    const closed = Deferred.makeUnsafe<void>();
    closing.add(closed);
    controller.abort();
    void Effect.runPromise(
      Effect.suspend(() => {
        // Views that never saw a consumer settle have nothing to update.
        if (scoped.blocked !== consumers || scoped.withheld.size > 0) publish();
        return stopAll(scoped);
      }).pipe(
        Effect.andThen(Effect.promise(() => retained.running)),
        Effect.ensuring(
          Effect.suspend(() => {
            closing.delete(closed);
            return Deferred.succeed(closed, undefined);
          }),
        ),
      ),
    );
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
        if (--held.leases > 0) return;
        close(key, held);
      };
    },
    whenAcquired: async (owner: ClientServiceOwner) => {
      const starts = live.get(ownerKey(owner))?.scoped.starts.values() ?? [];
      await Effect.runPromise(
        Effect.forEach(starts, ({ settled }) => Deferred.await(settled), { discard: true }),
      );
    },
    bind: (owner: ClientServiceOwner, pluginId: string) => {
      const scoped = live.get(ownerKey(owner))?.scoped;
      return scoped === undefined
        ? { resolve: () => Effect.fail(unavailable()), isCurrent: () => false }
        : bindScoped(scoped, pluginId);
    },
    stopWithdrawn: () => {
      for (const { scoped } of live.values()) settleWithdrawn(scoped);
    },
    dispose: async () => {
      disposed = true;
      for (const [key, retained] of live) close(key, retained);
      await Effect.runPromise(
        Effect.forEach([...closing], (closed) => Deferred.await(closed), { discard: true }),
      );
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
  // The plugin API checks after decoding, but the provider can still be withdrawn before this runs.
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
