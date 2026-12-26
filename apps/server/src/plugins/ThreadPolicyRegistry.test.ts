import { assert, describe, it } from "effect-rstest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ThreadPolicyBinding,
} from "@t3tools/contracts/threadPolicy";
import type {
  FeaturePluginRelease,
  FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

const builtin = { type: "builtin", localId: "chat", contractVersion: "1" } as const;
const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: builtin,
  continuation: builtin,
};
const release = {
  format: 29,
  pluginId: "example/thread-kinds",
  releaseId: "kinds-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  threadKinds: [declaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
} satisfies FeaturePluginRelease;
const kind = { pluginId: release.pluginId, localId: "review", contractVersion: "1" };
const binding: ThreadPolicyBinding = {
  kind,
  configVersion: 1,
  config: { label: "A" },
  revision: 2,
};

const harness = Effect.fn("ThreadPolicyRegistry.test.harness")(function* (
  selection: Partial<FeaturePluginSelection> = {},
) {
  const services = yield* Layer.build(ThreadPolicyRegistry.layer.pipe(Layer.fresh));
  const registry = Context.get(services, ThreadPolicyRegistry.ThreadPolicyRegistry);
  yield* registry.configure({ format: 2, plugins: [{ enabled: true, release }], ...selection });
  yield* registry.finish;
  return registry;
});

const install = Effect.fn("ThreadPolicyRegistry.test.install")(function* (
  registry: ThreadPolicyRegistry.ThreadPolicyRegistry["Service"],
) {
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: { declaration, config: Schema.Struct({ label: Schema.String }) },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  return scope;
});

const reasonOf = <A>(effect: Effect.Effect<A, ThreadPolicyRegistry.ThreadPolicyResolutionError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("ThreadPolicyRegistry", () => {
  it.effect("resolves built-in chat without plugins and refuses changed built-in bindings", () =>
    Effect.gen(function* () {
      const pin = yield* ThreadPolicyRegistry.resolveThreadPolicy(BUILTIN_CHAT_POLICY_BINDING);
      assert.deepEqual(pin.binding, BUILTIN_CHAT_POLICY_BINDING);
      assert.equal(
        yield* reasonOf(
          ThreadPolicyRegistry.resolveThreadPolicy({
            ...BUILTIN_CHAT_POLICY_BINDING,
            config: { label: "x" },
          }),
        ),
        "invalid-config",
      );
      // Without a registry, a plugin kind can never resolve.
      assert.equal(
        yield* reasonOf(ThreadPolicyRegistry.resolveThreadPolicy(binding)),
        "unavailable",
      );
    }),
  );

  it.effect("validates plugin configuration and follows the activation's lifetime", () =>
    Effect.gen(function* () {
      const registry = yield* harness();
      assert.equal(yield* reasonOf(registry.resolve(binding)), "unavailable");
      const scope = yield* install(registry);
      const pin = yield* registry.resolve(binding);
      assert.deepEqual(pin.binding, binding);
      assert.equal(pin.generation, "generation-1");
      assert.isTrue(pin.isCurrent());
      assert.equal(
        yield* reasonOf(registry.resolve({ ...binding, config: { label: 1 } })),
        "invalid-config",
      );
      assert.equal(
        yield* reasonOf(registry.resolve({ ...binding, configVersion: 2 })),
        "incompatible",
      );
      yield* Scope.close(scope, Exit.void);
      assert.isFalse(pin.isCurrent());
      assert.equal(yield* reasonOf(registry.resolve(binding)), "unavailable");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an undeclared or duplicate registration", () =>
    Effect.gen(function* () {
      const registry = yield* harness({ plugins: [{ enabled: false, release }] });
      const refused = yield* install(registry).pipe(Effect.flip);
      assert.equal(refused.reason, "undeclared");
      const enabled = yield* harness();
      yield* install(enabled);
      assert.equal((yield* install(enabled).pipe(Effect.flip)).reason, "duplicate");
    }).pipe(Effect.scoped),
  );

  it.effect("resolves distribution defaults through the same validation as explicit choices", () =>
    Effect.gen(function* () {
      const none = yield* harness();
      assert.equal(
        yield* reasonOf(ThreadPolicyRegistry.resolveThreadPolicyDefault("distribution", none)),
        "unavailable",
      );
      const registry = yield* harness({
        defaultThreadPolicySelection: { kind, configVersion: 1, config: { label: "D" } },
      });
      assert.equal(
        yield* reasonOf(ThreadPolicyRegistry.resolveThreadPolicyDefault("distribution", registry)),
        "unavailable",
      );
      yield* install(registry);
      const pin = yield* ThreadPolicyRegistry.resolveThreadPolicyDefault("distribution", registry);
      assert.deepEqual(pin.binding, {
        kind,
        configVersion: 1,
        config: { label: "D" },
        revision: 1,
      });
      const chat = yield* ThreadPolicyRegistry.resolveThreadPolicyDefault(null, registry);
      assert.deepEqual(chat.binding, BUILTIN_CHAT_POLICY_BINDING);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a delegation whenever its hook cannot give a valid synchronous answer", () =>
    Effect.gen(function* () {
      const delegating = { ...declaration, delegation: { type: "plugin" } } as const;
      const registry = yield* harness({
        plugins: [{ enabled: true, release: { ...release, threadKinds: [delegating] } }],
      });
      const register = (delegation?: (input: unknown) => unknown) =>
        Effect.acquireRelease(Scope.make(), (owned) => Scope.close(owned, Exit.void)).pipe(
          Effect.tap((scope) =>
            registry
              .register({
                pluginId: release.pluginId,
                releaseId: release.releaseId,
                generation: "generation-1",
                implementation: {
                  declaration: delegating,
                  config: Schema.Struct({ label: Schema.String }),
                  ...(delegation === undefined
                    ? {}
                    : { delegation: delegation as () => { type: "allow" } }),
                },
                isCurrent: () => true,
              })
              .pipe(Scope.provide(scope)),
          ),
        );
      assert.equal((yield* register().pipe(Effect.flip)).reason, "incompatible");

      const request = {
        phase: "before-delegation",
        route: "local",
        caller: { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make("caller") },
        project: { environmentId: EnvironmentId.make("here"), projectId: ProjectId.make("p") },
        requested: {},
        resolved: { providerInstanceId: ProviderInstanceId.make("codex"), model: "m", options: [] },
      } as const;
      const admit = ThreadPolicyRegistry.admitThreadPolicyDelegation(
        registry.resolve(binding),
        "example/thread-kinds/review",
        request,
      );
      for (const hook of [
        () => {
          throw new Error("policy crashed");
        },
        () => Promise.resolve({ type: "allow" }),
        () => ({ type: "allow", grant: "premium" }),
      ]) {
        const scope = yield* register(hook);
        assert.equal((yield* admit.pipe(Effect.flip)).reason, "unavailable");
        yield* Scope.close(scope, Exit.void);
      }
      yield* register(() => ({ type: "allow" }));
      yield* admit;
    }).pipe(Effect.scoped),
  );
});
