import {
  BUILTIN_CHAT_POLICY_BINDING,
  PluginOperationJson,
  ThreadPolicyBinding,
  type ThreadPolicyDefaultSelection,
} from "@t3tools/contracts";
import {
  validateDistributionThreadPolicy,
  type FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import {
  validateFeatureThreadKindImplementation,
  type FeatureThreadKindDeclaration,
  type FeatureThreadKindImplementation,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

/** A validated binding and the activation that validated it. */
export interface ThreadPolicyPin {
  readonly binding: ThreadPolicyBinding;
  readonly releaseId: string;
  readonly generation: string;
  readonly isCurrent: () => boolean;
}

interface ThreadKindRegistration {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly generation: string;
  readonly implementation: FeatureThreadKindImplementation;
  readonly isCurrent: () => boolean;
}

interface DeclaredThreadKind {
  readonly releaseId: string;
  readonly declaration: FeatureThreadKindDeclaration;
}

export class ThreadPolicyResolutionError extends Schema.TaggedError<
  ThreadPolicyResolutionError,
  { readonly brand: unique symbol }
>()("ThreadPolicyResolutionError", {
  reason: Schema.Literals(["unavailable", "incompatible", "invalid-config"]),
}) {}

export class ThreadPolicyRegistryError extends Schema.TaggedError<
  ThreadPolicyRegistryError,
  { readonly brand: unique symbol }
>()("ThreadPolicyRegistryError", {
  reason: Schema.Literals(["duplicate", "closed", "undeclared", "incompatible"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class ThreadPolicyRegistry extends Context.Service<
  ThreadPolicyRegistry,
  {
    readonly configure: (
      selection: FeaturePluginSelection,
    ) => Effect.Effect<void, ThreadPolicyRegistryError>;
    readonly finish: Effect.Effect<void>;
    /** Waits for feature activation, so a restart does not refuse a policy that is still loading. */
    readonly resolve: (
      binding: ThreadPolicyBinding,
    ) => Effect.Effect<ThreadPolicyPin, ThreadPolicyResolutionError>;
    readonly resolveDistributionDefault: Effect.Effect<
      ThreadPolicyPin,
      ThreadPolicyResolutionError
    >;
    readonly register: (
      input: ThreadKindRegistration,
    ) => Effect.Effect<void, ThreadPolicyRegistryError, Scope.Scope>;
  }
>()("t3/plugins/ThreadPolicyRegistry") {}

const keyOf = (pluginId: string, localId: string) => `${pluginId}\0${localId}`;
const bindingCodec = Schema.fromJsonString(ThreadPolicyBinding);
const encodeBinding = Schema.encodeSync(bindingCodec);
const decodeBinding = Schema.decodeSync(bindingCodec);
const decodeJson = Schema.decodeUnknownResult(PluginOperationJson);
const sameJson = Schema.toEquivalence(PluginOperationJson);

function freezeJson(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const nested of Object.values(value)) freezeJson(nested);
  Object.freeze(value);
}

// A caller's binding is copied so later mutation cannot change what was validated.
const copyBinding = (binding: ThreadPolicyBinding) =>
  Effect.try({
    try: () => {
      const copy = decodeBinding(encodeBinding(binding));
      freezeJson(copy);
      return copy;
    },
    catch: () => new ThreadPolicyResolutionError({ reason: "invalid-config" }),
  });

const resolveBuiltin = Effect.fn("ThreadPolicyRegistry.resolveBuiltin")(function* (
  input: ThreadPolicyBinding,
) {
  const binding = yield* copyBinding(input);
  const builtin = BUILTIN_CHAT_POLICY_BINDING;
  if (binding.kind.pluginId !== builtin.kind.pluginId)
    return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
  if (
    binding.kind.localId !== builtin.kind.localId ||
    binding.kind.contractVersion !== builtin.kind.contractVersion ||
    binding.configVersion !== builtin.configVersion
  )
    return yield* new ThreadPolicyResolutionError({ reason: "incompatible" });
  if (!sameJson(binding.config, builtin.config))
    return yield* new ThreadPolicyResolutionError({ reason: "invalid-config" });
  return Object.freeze({
    binding,
    releaseId: "builtin",
    generation: "builtin",
    isCurrent: () => true,
  });
});

const make = Effect.gen(function* () {
  const ready = yield* Deferred.make<void>();
  let configuration: {
    readonly declarations: ReadonlyMap<string, DeclaredThreadKind>;
    readonly distributionDefault: ThreadPolicyBinding | undefined;
  } = { declarations: new Map(), distributionDefault: undefined };
  const registrations = new Map<string, ThreadKindRegistration>();
  const validators = new WeakMap<
    ThreadKindRegistration,
    {
      readonly decode: (input: unknown) => Result.Result<unknown, Schema.SchemaError>;
      readonly encode: (input: unknown) => Result.Result<unknown, Schema.SchemaError>;
    }
  >();

  const resolve = Effect.fn("ThreadPolicyRegistry.resolve")(function* (input: ThreadPolicyBinding) {
    if (input.kind.pluginId === BUILTIN_CHAT_POLICY_BINDING.kind.pluginId)
      return yield* resolveBuiltin(input);
    const binding = yield* copyBinding(input);
    yield* Deferred.await(ready);
    const key = keyOf(binding.kind.pluginId, binding.kind.localId);
    const declared = configuration.declarations.get(key);
    const registration = registrations.get(key);
    if (declared === undefined || registration === undefined || !registration.isCurrent())
      return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
    if (
      declared.declaration.contractVersion !== binding.kind.contractVersion ||
      declared.declaration.configVersion !== binding.configVersion
    )
      return yield* new ThreadPolicyResolutionError({ reason: "incompatible" });
    const validation = validators.get(registration)!;
    // A configuration is valid only if the plugin's codec round-trips it unchanged.
    const normalized = yield* Effect.try({
      try: () =>
        validation
          .decode(binding.config)
          .pipe(Result.flatMap(validation.encode), Result.flatMap(decodeJson)),
      catch: () => new ThreadPolicyResolutionError({ reason: "invalid-config" }),
    }).pipe(
      Effect.flatMap(Effect.fromResult),
      Effect.tapError((error) =>
        Effect.logDebug("Thread policy configuration rejected", { errorTag: error._tag }),
      ),
      Effect.mapError(() => new ThreadPolicyResolutionError({ reason: "invalid-config" })),
    );
    if (!sameJson(normalized, binding.config))
      return yield* new ThreadPolicyResolutionError({ reason: "invalid-config" });
    if (!registration.isCurrent())
      return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
    return Object.freeze({
      binding,
      releaseId: registration.releaseId,
      generation: registration.generation,
      isCurrent: registration.isCurrent,
    });
  });

  return ThreadPolicyRegistry.of({
    configure: Effect.fn("ThreadPolicyRegistry.configure")(function* (selection) {
      yield* Effect.try({
        try: () => validateDistributionThreadPolicy(selection),
        catch: (cause) => new ThreadPolicyRegistryError({ reason: "incompatible", cause }),
      });
      const distributionDefault =
        selection.defaultThreadPolicySelection === undefined
          ? undefined
          : yield* copyBinding({ ...selection.defaultThreadPolicySelection, revision: 1 }).pipe(
              Effect.mapError(
                (cause) => new ThreadPolicyRegistryError({ reason: "incompatible", cause }),
              ),
            );
      const declarations = new Map<string, DeclaredThreadKind>();
      for (const { enabled, release } of selection.plugins) {
        if (!enabled) continue;
        for (const declaration of release.threadKinds ?? []) {
          const key = keyOf(release.pluginId, declaration.localId);
          if (
            release.pluginId === BUILTIN_CHAT_POLICY_BINDING.kind.pluginId ||
            declarations.has(key)
          )
            return yield* new ThreadPolicyRegistryError({ reason: "duplicate" });
          declarations.set(key, Object.freeze({ releaseId: release.releaseId, declaration }));
        }
      }
      configuration = { declarations, distributionDefault };
    }),
    finish: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
    resolve,
    resolveDistributionDefault: Deferred.await(ready).pipe(
      Effect.flatMap(() => {
        const { distributionDefault } = configuration;
        return distributionDefault === undefined
          ? Effect.fail(new ThreadPolicyResolutionError({ reason: "unavailable" }))
          : resolve(distributionDefault);
      }),
    ),
    register: Effect.fn("ThreadPolicyRegistry.register")(function* (input) {
      const scope = yield* Effect.scope;
      const key = keyOf(input.pluginId, input.implementation.declaration.localId);
      const declared = configuration.declarations.get(key);
      if (declared === undefined || declared.releaseId !== input.releaseId)
        return yield* new ThreadPolicyRegistryError({ reason: "undeclared" });
      yield* Effect.try({
        try: () =>
          validateFeatureThreadKindImplementation(input.implementation, declared.declaration),
        catch: (cause) => new ThreadPolicyRegistryError({ reason: "incompatible", cause }),
      });
      let live = true;
      const registration: ThreadKindRegistration = Object.freeze({
        ...input,
        isCurrent: () =>
          live &&
          input.isCurrent() &&
          configuration.declarations.get(key) === declared &&
          registrations.get(key) === registration,
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          live = false;
          if (registrations.get(key) === registration) registrations.delete(key);
        }),
      );
      if (registrations.has(key))
        return yield* new ThreadPolicyRegistryError({ reason: "duplicate" });
      validators.set(registration, {
        decode: Schema.decodeUnknownResult(input.implementation.config),
        encode: Schema.encodeResult(input.implementation.config),
      });
      registrations.set(key, registration);
    }),
  });
});

export const layer = Layer.effect(ThreadPolicyRegistry, make);

/** Without a registry (tests, CLI tools), only built-in chat resolves. */
export const resolveThreadPolicy = Effect.fn("ThreadPolicyRegistry.resolveThreadPolicy")(function* (
  binding: ThreadPolicyBinding,
  registry?: ThreadPolicyRegistry["Service"],
) {
  if (registry !== undefined) return yield* registry.resolve(binding);
  return yield* resolveBuiltin(binding);
});

/** Resolves a settings default at thread creation: `null` is built-in chat. */
export const resolveThreadPolicyDefault = Effect.fn(
  "ThreadPolicyRegistry.resolveThreadPolicyDefault",
)(function* (selection: ThreadPolicyDefaultSelection, registry?: ThreadPolicyRegistry["Service"]) {
  if (selection !== "distribution")
    return yield* resolveThreadPolicy(
      { ...(selection ?? BUILTIN_CHAT_POLICY_BINDING), revision: 1 },
      registry,
    );
  if (registry === undefined)
    return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
  return yield* registry.resolveDistributionDefault;
});

export const optionalThreadPolicyRegistry = Effect.serviceOption(ThreadPolicyRegistry).pipe(
  Effect.map(Option.getOrUndefined),
);
