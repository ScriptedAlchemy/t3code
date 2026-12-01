import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
  defineFeatureService,
  implementFeatureService,
  resolveFeatureService,
  type FeatureServiceBinding,
} from "@t3tools/plugin-api/feature-services";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";
import { FeatureRuntime, layerFromSelectionWithDomains } from "./FeatureRuntime.ts";

const environmentId = EnvironmentId.make("service-environment");
const textService = defineFeatureService({
  id: "example/text",
  version: "1",
  scope: "thread",
  target: "node",
  input: Schema.String,
  output: Schema.String,
  error: FeatureServiceError,
});
const codecService = defineFeatureService({
  ...textService,
  output: Schema.Struct({ text: Schema.String }),
  error: Schema.Struct({ reason: Schema.Literal("empty") }),
});
const token = ({ id, version, scope, target }: typeof textService) => ({
  id,
  version,
  scope,
  target,
});
const declaration = { localId: "text", token: token(textService) };
const dependency = { ...declaration, providers: ["z/provider"] as const };
const release = (
  pluginId: string,
  extra: Partial<FeaturePluginRelease> = {},
): FeaturePluginRelease => ({
  format: 17,
  pluginId,
  releaseId: pluginId + "-v1",
  ...featureHostCompatibility,
  operations: [],
  contributions: [],
  artifacts: {
    node: {
      entry: "https://plugins.example.test/" + pluginId + "/mf-manifest.json",
      expose: "./feature",
    },
  },
  ...extra,
});
const plugin = (
  release: FeaturePluginRelease,
  extra: Partial<ServerFeaturePlugin> = {},
): ServerFeaturePlugin => ({
  pluginId: release.pluginId,
  releaseId: release.releaseId,
  hostApiVersion: release.hostApiVersion,
  target: "node",
  activate: Effect.succeed([]),
  ...extra,
});
const invocation = (
  pluginId: string,
  selectedEnvironment = environmentId,
): FeatureServiceInvocation["Service"] => ({
  pluginId,
  consumerPluginId: pluginId,
  principal: { sessionId: "reader" },
  scope: {
    type: "thread",
    environmentId: selectedEnvironment,
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("thread"),
  },
});
const invoke = (
  binding: FeatureServiceBinding<string, string, FeatureServiceError> | undefined,
  pluginId: string,
  selectedEnvironment = environmentId,
) => {
  if (binding?.status !== "bound") return Effect.die("The declared service was not bound.");
  return binding
    .invoke("input")
    .pipe(
      Effect.provideService(FeatureServiceInvocation, invocation(pluginId, selectedEnvironment)),
      Effect.scoped,
    );
};

function fixture(
  definitions: ReadonlyArray<{
    readonly release: FeaturePluginRelease;
    readonly plugin: ServerFeaturePlugin;
  }>,
  options: {
    readonly events?: string[];
    readonly finish?: Effect.Effect<void>;
    readonly policyFinish?: Effect.Effect<void>;
  } = {},
) {
  return layerFromSelectionWithDomains(
    { format: 1, plugins: definitions.map(({ release }) => ({ enabled: true, release })) },
    async (release) => {
      options.events?.push("load:" + release.pluginId);
      return {
        featurePlugin: definitions.find((entry) => entry.release.pluginId === release.pluginId)!
          .plugin,
      };
    },
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        SecureRandom.layerWebCrypto,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        Layer.mock(FeatureStateStore.FeatureStateStore)({ reserve: () => Effect.void }),
        Layer.mock(ProjectStore.ProjectStoreV2)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(DomainRegistry.DomainRegistry)({ get: () => undefined, entries: () => [] }),
        Layer.mock(DomainStore.DomainStore)({}),
        Layer.mock(TaskRegistry.TaskRegistry)({
          available: () => [],
          get: () => undefined,
          notifyAvailable: Effect.sync(() => {
            options.events?.push("workers-ready");
          }),
        }),
        Layer.mock(ContextRegistry.ContextRegistry)({
          declarations: () => [],
          get: () => undefined,
          configure: () => Effect.void,
          finish: options.finish ?? Effect.void,
        }),
        Layer.mock(ThreadPolicyRegistry.ThreadPolicyRegistry)({
          configure: () => Effect.void,
          finish: options.policyFinish ?? Effect.void,
        }),
      ),
    ),
  );
}
const build = (layer: ReturnType<typeof fixture>) =>
  Layer.build(layer).pipe(Effect.map((context) => Context.get(context, FeatureRuntime)));

it.effect("resolves explicit optional absence without creating a callable service", () =>
  Effect.gen(function* () {
    const binding = yield* resolveFeatureService("optional", codecService).pipe(
      Effect.provideService(FeatureServices, {
        resolve: () => Effect.succeed({ status: "absent" }),
      }),
    );
    expect(binding).toEqual({ status: "absent" });
  }),
);

it.effect("validates consumer codecs and preserves declared provider errors", () =>
  Effect.gen(function* () {
    const make = (call: (input: unknown) => Effect.Effect<unknown, FeatureServiceError>) =>
      resolveFeatureService("text", codecService).pipe(
        Effect.provideService(FeatureServices, {
          resolve: () =>
            Effect.succeed({
              status: "bound",
              provider: { pluginId: "provider", releaseId: "v1" },
              invoke: call,
            }),
        }),
      );
    const call = (
      binding: FeatureServiceBinding<
        string,
        { readonly text: string },
        { readonly reason: "empty" }
      >,
    ) => {
      if (binding.status === "absent") return Effect.die("The service should be bound.");
      return binding
        .invoke("input")
        .pipe(
          Effect.provideService(FeatureServiceInvocation, invocation("consumer")),
          Effect.scoped,
        );
    };
    const good = yield* make(() => Effect.succeed({ text: "ready" }));
    expect(yield* call(good)).toEqual({ text: "ready" });
    const invalid = yield* make(() => Effect.succeed({ text: 3 }));
    expect(yield* call(invalid).pipe(Effect.flip)).toMatchObject({ reason: "invalid-output" });
    const failed = yield* make(() =>
      Effect.fail(
        new FeatureServiceError({ reason: "provider-error", encodedError: { reason: "empty" } }),
      ),
    );
    expect(yield* call(failed).pipe(Effect.flip)).toEqual({ reason: "empty" });
  }),
);

it.effect(
  "loads definitions first, blocks activation dispatch, and closes dependents before providers in either selection order",
  () =>
    Effect.gen(function* () {
      for (const reverse of [false, true]) {
        const events: string[] = [];
        let binding: FeatureServiceBinding<string, string, FeatureServiceError> | undefined;
        const provided = release("z/provider", { providedServices: [declaration] });
        const consumer = release("a/consumer", { requiredServices: [dependency] });
        const definitions = [
          {
            release: consumer,
            plugin: plugin(consumer, {
              activate: Effect.gen(function* () {
                events.push("activate:consumer");
                binding = yield* resolveFeatureService("text", textService);
                expect(yield* invoke(binding, consumer.pluginId).pipe(Effect.flip)).toMatchObject({
                  reason: "unavailable",
                });
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    events.push("dispose:consumer");
                  }),
                );
                return [];
              }),
            }),
          },
          {
            release: provided,
            plugin: plugin(provided, {
              providedServices: [
                implementFeatureService({
                  localId: "text",
                  definition: textService,
                  acquire: Effect.gen(function* () {
                    events.push("activate:provider");
                    yield* Effect.addFinalizer(() =>
                      Effect.sync(() => {
                        events.push("dispose:provider");
                      }),
                    );
                    return (input: string) =>
                      Effect.gen(function* () {
                        const context = yield* FeatureServiceInvocation;
                        events.push("call:provider");
                        return context.scope.type + ":" + context.scope.environmentId + ":" + input;
                      });
                  }),
                }),
              ],
            }),
          },
        ];
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        const runtime = yield* build(
          fixture(reverse ? definitions.reverse() : definitions, { events }),
        ).pipe(Scope.provide(host));
        expect(events.slice(0, 2).every((event) => event.startsWith("load:"))).toBe(true);
        expect(events.slice(2)).toEqual([
          "activate:provider",
          "activate:consumer",
          "workers-ready",
        ]);
        expect(runtime.catalog.every((entry) => entry.available)).toBe(true);
        expect(yield* invoke(binding, consumer.pluginId)).toBe("thread:service-environment:input");
        expect(
          yield* invoke(binding, consumer.pluginId, EnvironmentId.make("other")).pipe(Effect.flip),
        ).toMatchObject({ reason: "unavailable" });
        yield* Scope.close(host, Exit.void);
        expect(events.slice(-2)).toEqual(["dispose:consumer", "dispose:provider"]);
        expect(yield* invoke(binding, consumer.pluginId).pipe(Effect.flip)).toMatchObject({
          reason: "unavailable",
        });
      }
    }).pipe(Effect.scoped),
);

it.effect.each(["context", "policy"] as const)(
  "keeps service calls and workers parked until %s registry finalization finishes",
  (registry) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const events: string[] = [];
      let binding: FeatureServiceBinding<string, string, FeatureServiceError> | undefined;
      const provided = release("z/provider", { providedServices: [declaration] });
      const consumer = release("a/consumer", { requiredServices: [dependency] });
      const layer = fixture(
        [
          {
            release: provided,
            plugin: plugin(provided, {
              providedServices: [
                implementFeatureService({
                  localId: "text",
                  definition: textService,
                  acquire: Effect.succeed((input: string) => Effect.succeed(input)),
                }),
              ],
            }),
          },
          {
            release: consumer,
            plugin: plugin(consumer, {
              activate: resolveFeatureService("text", textService).pipe(
                Effect.tap((value) =>
                  Effect.sync(() => {
                    binding = value;
                  }),
                ),
                Effect.as([]),
              ),
            }),
          },
        ],
        {
          events,
          [registry === "context" ? "finish" : "policyFinish"]: Deferred.succeed(
            entered,
            undefined,
          ).pipe(Effect.andThen(Deferred.await(finish))),
        },
      );
      const building = yield* Effect.forkChild(build(layer));
      yield* Deferred.await(entered);
      expect(events).not.toContain("workers-ready");
      expect(yield* invoke(binding, consumer.pluginId).pipe(Effect.flip)).toMatchObject({
        reason: "unavailable",
      });
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(building);
      expect(events.at(-1)).toBe("workers-ready");
      expect(yield* invoke(binding, consumer.pluginId)).toBe("input");
    }).pipe(Effect.scoped),
);

it.effect(
  "isolates provider acquisition failure, transitively skips required consumers, and supplies optional absence",
  () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const provided = release("z/provider", { providedServices: [declaration] });
      const middle = release("m/middle", {
        providedServices: [declaration],
        requiredServices: [dependency],
      });
      const throughMiddle = { ...dependency, providers: [middle.pluginId] as const };
      const required = release("a/required", { requiredServices: [throughMiddle] });
      const optional = release("b/optional", { optionalServices: [throughMiddle] });
      const runtime = yield* build(
        fixture([
          {
            release: required,
            plugin: plugin(required, {
              activate: Effect.sync(() => {
                events.push("required");
                return [];
              }),
            }),
          },
          {
            release: middle,
            plugin: plugin(middle, {
              providedServices: [
                implementFeatureService({
                  localId: "text",
                  definition: textService,
                  acquire: Effect.sync(() => {
                    events.push("middle");
                    return (input: string) => Effect.succeed(input);
                  }),
                }),
              ],
            }),
          },
          {
            release: optional,
            plugin: plugin(optional, {
              activate: Effect.gen(function* () {
                expect(yield* resolveFeatureService("text", textService)).toEqual({
                  status: "absent",
                });
                events.push("optional");
                return [];
              }),
            }),
          },
          {
            release: provided,
            plugin: plugin(provided, {
              providedServices: [
                implementFeatureService({
                  localId: "text",
                  definition: textService,
                  acquire: Effect.addFinalizer(() =>
                    Effect.sync(() => {
                      events.push("cleanup");
                    }),
                  ).pipe(Effect.andThen(Effect.fail("acquisition failed"))),
                }),
              ],
            }),
          },
        ]),
      );
      expect(runtime.catalog.map(({ pluginId, available }) => ({ pluginId, available }))).toEqual([
        { pluginId: required.pluginId, available: false },
        { pluginId: middle.pluginId, available: false },
        { pluginId: optional.pluginId, available: true },
        { pluginId: provided.pluginId, available: false },
      ]);
      expect(events).toEqual(["cleanup", "optional"]);
    }).pipe(Effect.scoped),
);

it.effect(
  "composes typed service factories and refuses a nested call that widens the narrowed scope",
  () =>
    Effect.gen(function* () {
      for (const widening of [false, true]) {
        const base = defineFeatureService({
          ...textService,
          scope: widening ? "thread" : "environment",
        });
        const proxy = defineFeatureService({
          ...textService,
          id: "example/proxy",
          scope: "environment",
        });
        const provided = release("z/provider", {
          providedServices: [{ localId: "text", token: token(base) }],
        });
        const middle = release("m/proxy", {
          providedServices: [{ localId: "proxy", token: token(proxy) }],
          requiredServices: [
            { localId: "text", token: token(base), providers: [provided.pluginId] },
          ],
        });
        const consumer = release("a/consumer", {
          requiredServices: [
            { localId: "proxy", token: token(proxy), providers: [middle.pluginId] },
          ],
        });
        let binding: FeatureServiceBinding<string, string, FeatureServiceError> | undefined;
        yield* build(
          fixture([
            {
              release: consumer,
              plugin: plugin(consumer, {
                activate: resolveFeatureService("proxy", proxy).pipe(
                  Effect.tap((value) =>
                    Effect.sync(() => {
                      binding = value;
                    }),
                  ),
                  Effect.as([]),
                ),
              }),
            },
            {
              release: middle,
              plugin: plugin(middle, {
                providedServices: [
                  implementFeatureService({
                    localId: "proxy",
                    definition: proxy,
                    acquire: Effect.gen(function* () {
                      const dependency = yield* resolveFeatureService("text", base);
                      if (dependency.status === "absent")
                        return yield* new FeatureServiceError({ reason: "unavailable" });
                      return (input: string) => dependency.invoke(input);
                    }),
                  }),
                ],
              }),
            },
            {
              release: provided,
              plugin: plugin(provided, {
                providedServices: [
                  implementFeatureService({
                    localId: "text",
                    definition: base,
                    acquire: Effect.succeed((input: string) =>
                      Effect.gen(function* () {
                        const context = yield* FeatureServiceInvocation;
                        expect(context.scope).toEqual({ type: "environment", environmentId });
                        return input;
                      }),
                    ),
                  }),
                ],
              }),
            },
          ]),
        );
        if (widening)
          expect(yield* invoke(binding, consumer.pluginId).pipe(Effect.flip)).toMatchObject({
            reason: "incompatible",
          });
        else expect(yield* invoke(binding, consumer.pluginId)).toBe("input");
      }
    }).pipe(Effect.scoped),
);

it.effect.each(["caller", "host"] as const)(
  "interrupts an in-flight service call on %s closure before releasing provider resources",
  (close) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finalized = yield* Deferred.make<void>();
      const events: string[] = [];
      let binding: FeatureServiceBinding<string, string, FeatureServiceError> | undefined;
      const provided = release("z/provider", { providedServices: [declaration] });
      const consumer = release("a/consumer", { requiredServices: [dependency] });
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      yield* build(
        fixture([
          {
            release: consumer,
            plugin: plugin(consumer, {
              activate: resolveFeatureService("text", textService).pipe(
                Effect.tap((value) =>
                  Effect.sync(() => {
                    binding = value;
                  }),
                ),
                Effect.as([]),
              ),
            }),
          },
          {
            release: provided,
            plugin: plugin(provided, {
              providedServices: [
                implementFeatureService({
                  localId: "text",
                  definition: textService,
                  acquire: Effect.addFinalizer(() =>
                    Effect.sync(() => {
                      events.push("dispose:provider");
                    }),
                  ).pipe(
                    Effect.as(() =>
                      Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          events.push("stop:call");
                        }).pipe(Effect.andThen(Deferred.succeed(finalized, undefined))),
                      ).pipe(
                        Effect.andThen(Deferred.succeed(entered, undefined)),
                        Effect.andThen(Effect.never),
                      ),
                    ),
                  ),
                }),
              ],
            }),
          },
        ]),
      ).pipe(Scope.provide(host));
      const calling = yield* Effect.forkChild(invoke(binding, consumer.pluginId));
      yield* Deferred.await(entered);
      if (close === "caller") yield* Fiber.interrupt(calling);
      else yield* Scope.close(host, Exit.void);
      yield* Deferred.await(finalized);
      expect(Exit.isFailure(yield* Fiber.await(calling))).toBe(true);
      if (close === "caller") expect(events).toEqual(["stop:call"]);
      yield* Scope.close(host, Exit.void);
      expect(events).toEqual(["stop:call", "dispose:provider"]);
      expect(yield* invoke(binding, consumer.pluginId).pipe(Effect.flip)).toMatchObject({
        reason: "unavailable",
      });
    }).pipe(Effect.scoped),
);
