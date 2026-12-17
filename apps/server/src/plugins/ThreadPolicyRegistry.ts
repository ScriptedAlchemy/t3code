import {
  BUILTIN_CHAT_POLICY_BINDING,
  ThreadPolicyBinding,
  PluginOperationJson,
} from "@t3tools/contracts";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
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

interface ThreadKindDeclaration {
  readonly releaseId: string;
  readonly declaration: FeatureThreadKindDeclaration;
}

export class ThreadPolicyResolutionError extends Schema.TaggedError<
  ThreadPolicyResolutionError,
  { readonly brand: unique symbol }
>()("ThreadPolicyResolutionError", {
  reason: Schema.Literals(["unavailable", "incompatible", "invalid-config", "stale"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "The selected thread policy is unavailable. Restore its plugin before sending another message.";
      case "incompatible":
        return "The selected thread policy requires a compatible plugin version.";
      case "invalid-config":
        return "The selected thread policy configuration is invalid.";
      case "stale":
        return "The selected thread policy changed. Retry the message with its current selection.";
    }
  }
}

export class ThreadPolicyRegistryError extends Schema.TaggedError<
  ThreadPolicyRegistryError,
  { readonly brand: unique symbol }
>()("ThreadPolicyRegistryError", {
  reason: Schema.Literals(["duplicate", "closed", "undeclared", "incompatible"]),
}) {}

export class ThreadPolicyRegistry extends Context.Service<
  ThreadPolicyRegistry,
  {
    readonly configure: (
      selection: FeaturePluginSelection,
    ) => Effect.Effect<void, ThreadPolicyRegistryError>;
    readonly ready: Effect.Effect<void>;
    readonly finish: Effect.Effect<void>;
    readonly resolve: (
      binding: ThreadPolicyBinding,
    ) => Effect.Effect<ThreadPolicyPin, ThreadPolicyResolutionError>;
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

const copyBinding = Effect.fn("ThreadPolicyRegistry.copyBinding")((binding: ThreadPolicyBinding) =>
  Effect.try({
    try: () => {
      const copy = decodeBinding(encodeBinding(binding));
      freezeJson(copy);
      return copy;
    },
    catch: () => new ThreadPolicyResolutionError({ reason: "invalid-config" }),
  }),
);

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
  let declarations = new Map<string, ThreadKindDeclaration>();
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
    const declared = declarations.get(key);
    const registration = registrations.get(key);
    if (declared === undefined || registration === undefined || !registration.isCurrent())
      return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
    if (
      declared.declaration.contractVersion !== binding.kind.contractVersion ||
      declared.declaration.configVersion !== binding.configVersion
    )
      return yield* new ThreadPolicyResolutionError({ reason: "incompatible" });
    const validation = validators.get(registration)!;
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
      const selected = new Map<string, ThreadKindDeclaration>();
      for (const { enabled, release } of selection.plugins) {
        if (!enabled) continue;
        for (const declaration of release.threadKinds ?? []) {
          const key = keyOf(release.pluginId, declaration.localId);
          if (release.pluginId === BUILTIN_CHAT_POLICY_BINDING.kind.pluginId || selected.has(key))
            return yield* new ThreadPolicyRegistryError({ reason: "duplicate" });
          selected.set(
            key,
            Object.freeze({
              releaseId: release.releaseId,
              declaration,
            }),
          );
        }
      }
      declarations = selected;
    }),
    ready: Deferred.await(ready),
    finish: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
    resolve,
    register: Effect.fn("ThreadPolicyRegistry.register")(function* (input) {
      const scope = yield* Effect.scope;
      const key = keyOf(input.pluginId, input.implementation.declaration.localId);
      const declared = declarations.get(key);
      if (declared === undefined || declared.releaseId !== input.releaseId)
        return yield* new ThreadPolicyRegistryError({ reason: "undeclared" });
      yield* Effect.try({
        try: () =>
          validateFeatureThreadKindImplementation(input.implementation, declared.declaration),
        catch: () => new ThreadPolicyRegistryError({ reason: "incompatible" }),
      });
      let live = true;
      const registration: ThreadKindRegistration = Object.freeze({
        ...input,
        isCurrent: () =>
          live &&
          input.isCurrent() &&
          declarations.get(key) === declared &&
          registrations.get(key) === registration,
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          live = false;
          if (registrations.get(key) === registration) registrations.delete(key);
        }),
      );
      if (!live) return yield* new ThreadPolicyRegistryError({ reason: "closed" });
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

export const resolveThreadPolicy = Effect.fn("ThreadPolicyRegistry.resolveThreadPolicy")(function* (
  binding: ThreadPolicyBinding,
  registry?: ThreadPolicyRegistry["Service"],
) {
  if (registry !== undefined) return yield* registry.resolve(binding);
  const available = yield* Effect.serviceOption(ThreadPolicyRegistry);
  if (Option.isSome(available)) return yield* available.value.resolve(binding);
  return yield* resolveBuiltin(binding);
});
