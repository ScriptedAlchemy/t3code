import { describe, expect, it } from "@effect/vitest";
import { BUILTIN_CHAT_POLICY_BINDING, type ThreadPolicyBinding } from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Scope from "effect/Scope";

import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "builtin", localId: "chat", contractVersion: "1" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
};
const release: FeaturePluginRelease = {
  format: 7,
  pluginId: "example/thread-kinds",
  releaseId: "kinds-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  threadKinds: [declaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
};
const binding: ThreadPolicyBinding = {
  kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: { label: "Review" },
  revision: 3,
};

const harness = Effect.fn("ThreadPolicyRegistry.test.harness")(function* () {
  const services = yield* Layer.build(ThreadPolicyRegistry.layer.pipe(Layer.fresh));
  const registry = Context.get(services, ThreadPolicyRegistry.ThreadPolicyRegistry);
  yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
  yield* registry.finish;
  return registry;
});

const install = Effect.fn("ThreadPolicyRegistry.test.install")(function* (
  registry: ThreadPolicyRegistry.ThreadPolicyRegistry["Service"],
  generation: string,
  config: Schema.Codec<unknown, unknown> = Schema.Struct({ label: Schema.String }),
) {
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation,
      implementation: { declaration, config },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  return scope;
});

describe("selected thread policy registrations", () => {
  it.effect(
    "keeps ordinary chat available without a plugin runtime and rejects forged defaults",
    () =>
      Effect.gen(function* () {
        const ordinary = yield* ThreadPolicyRegistry.resolveThreadPolicy(
          BUILTIN_CHAT_POLICY_BINDING,
        );
        expect(ordinary.binding).toEqual(BUILTIN_CHAT_POLICY_BINDING);
        expect(ordinary.isCurrent()).toBe(true);
        for (const invalid of [
          { ...BUILTIN_CHAT_POLICY_BINDING, config: { injected: true } },
          { ...BUILTIN_CHAT_POLICY_BINDING, config: [] },
          { ...BUILTIN_CHAT_POLICY_BINDING, configVersion: 2 },
          {
            ...BUILTIN_CHAT_POLICY_BINDING,
            kind: { ...BUILTIN_CHAT_POLICY_BINDING.kind, contractVersion: "2" },
          },
          binding,
        ])
          expect(
            Result.isFailure(
              yield* Effect.result(ThreadPolicyRegistry.resolveThreadPolicy(invalid)),
            ),
          ).toBe(true);
      }),
  );

  it.effect(
    "pins the selected kind and invalidates the old generation across unload and reload",
    () =>
      Effect.gen(function* () {
        const registry = yield* harness();
        const unavailable = yield* Effect.result(registry.resolve(binding));
        expect(Result.isFailure(unavailable) && unavailable.failure.reason).toBe("unavailable");
        const scope = yield* install(registry, "first");
        const first = yield* registry.resolve(binding);
        expect(first.binding).toEqual(binding);
        expect(first.generation).toBe("first");
        expect(Object.isFrozen(first.binding.config)).toBe(true);
        expect(first.isCurrent()).toBe(true);
        yield* Scope.close(scope, Exit.void);
        expect(first.isCurrent()).toBe(false);
        expect(Result.isFailure(yield* Effect.result(registry.resolve(binding)))).toBe(true);
        const replacement = yield* install(registry, "second");
        const second = yield* registry.resolve(binding);
        expect(second.binding).toEqual(binding);
        expect(second.generation).toBe("second");
        expect(first.isCurrent()).toBe(false);
        yield* Scope.close(replacement, Exit.void);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses incompatible configuration and duplicate registration without replacing a winner",
    () =>
      Effect.gen(function* () {
        const registry = yield* harness();
        const scope = yield* install(registry, "first");
        for (const invalid of [
          { ...binding, configVersion: 2 },
          { ...binding, kind: { ...binding.kind, contractVersion: "2" } },
          { ...binding, config: { label: 1 } },
          { ...binding, config: { label: "Review", extra: true } },
        ])
          expect(Result.isFailure(yield* Effect.result(registry.resolve(invalid)))).toBe(true);
        const duplicate = yield* Effect.result(install(registry, "duplicate"));
        expect(Result.isFailure(duplicate) && duplicate.failure.reason).toBe("duplicate");
        expect((yield* registry.resolve(binding)).generation).toBe("first");
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.scoped),
  );

  it.effect("invalidates pins when selection changes and cannot claim the builtin identity", () =>
    Effect.gen(function* () {
      const registry = yield* harness();
      const scope = yield* install(registry, "first");
      const pinned = yield* registry.resolve(binding);
      const collision = yield* Effect.result(
        registry.configure({
          format: 1,
          plugins: [
            {
              enabled: true,
              release: { ...release, pluginId: BUILTIN_CHAT_POLICY_BINDING.kind.pluginId },
            },
          ],
        }),
      );
      expect(Result.isFailure(collision) && collision.failure.reason).toBe("duplicate");
      expect(pinned.isCurrent()).toBe(true);
      yield* registry.configure({ format: 1, plugins: [{ enabled: false, release }] });
      expect(pinned.isCurrent()).toBe(false);
      expect(Result.isFailure(yield* Effect.result(registry.resolve(binding)))).toBe(true);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["decode", "encode"] as const)(
    "refuses an asynchronous configuration %s through the typed error channel",
    (phase) =>
      Effect.gen(function* () {
        const registry = yield* harness();
        const config = Schema.Unknown.pipe(
          Schema.decodeTo(
            Schema.Unknown,
            SchemaTransformation.transformEffect({
              decode: (value) => (phase === "decode" ? Effect.never : Effect.succeed(value)),
              encode: (value) => (phase === "encode" ? Effect.never : Effect.succeed(value)),
            }),
          ),
        );
        yield* install(registry, "asynchronous", config);
        const result = yield* Effect.result(registry.resolve(binding));
        expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-config");
      }).pipe(Effect.scoped),
  );
});
