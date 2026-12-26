import { expect, it } from "effect-rstest";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  defineFeatureService,
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
  implementFeatureService,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import { createWebServiceContainer, type WebServiceOwner } from "./webServices";

// Transforming codecs prove the provider's decode/encode boundary in every direction.
const threadLabel = defineFeatureService({
  id: "example/thread-label",
  version: "1",
  scope: "thread",
  target: "web",
  input: Schema.NumberFromString,
  output: Schema.Struct({ next: Schema.NumberFromString, threadId: ThreadId }),
  error: Schema.NumberFromString,
});
const token = {
  id: threadLabel.id,
  version: threadLabel.version,
  scope: threadLabel.scope,
  target: threadLabel.target,
};
const providerId = "example/provider";
const consumerId = "example/consumer";

function fixture(onAcquire: Effect.Effect<void> = Effect.void, input = threadLabel.input) {
  const events: string[] = [];
  let instances = 0;
  const provider = implementFeatureService({
    localId: "label",
    definition: { ...threadLabel, input },
    acquire: Effect.gen(function* () {
      const instance = ++instances;
      events.push(`acquire:${instance}`);
      yield* Effect.addFinalizer(() => Effect.sync(() => events.push(`dispose:${instance}`)));
      yield* onAcquire;
      return (value: number) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureServiceInvocation;
          if (invocation.scope.type !== "thread")
            return yield* new FeatureServiceError({ reason: "incompatible" });
          events.push(`call:${instance}:${typeof value}`);
          if (value === 0) return yield* Effect.fail(42);
          return { next: value + 1, threadId: invocation.scope.threadId };
        });
    }),
  });
  const plan = planFeatureDependencies(
    [
      { pluginId: providerId, providedServices: [{ localId: "label", token }] },
      {
        pluginId: consumerId,
        requiredServices: [{ localId: "label", token, providers: [providerId] }],
      },
    ],
    new Set([providerId, consumerId]),
    "web",
  );
  const services = (pluginId: string) =>
    plan.plugins.find((entry) => entry.pluginId === pluginId)!.services;
  const container = createWebServiceContainer([
    {
      pluginId: providerId,
      releaseId: "provider-v1",
      services: services(providerId),
      implementations: [provider],
    },
    {
      pluginId: consumerId,
      releaseId: "consumer-v1",
      services: services(consumerId),
      implementations: [],
    },
  ]);
  return { events, container };
}

const sessionA = {} as RpcSession;
const sessionB = {} as RpcSession;
const owner = (threadId: string, session = sessionA): WebServiceOwner => ({
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make(threadId),
  session,
});

// A consumer resolves through the public SDK and invokes in a scope, as a mounted contribution does.
const invokeAs = (
  container: ReturnType<typeof fixture>["container"],
  target: WebServiceOwner,
  value = 41,
  pluginId = consumerId,
) =>
  Effect.gen(function* () {
    const binding = yield* resolveFeatureService("label", threadLabel);
    if (binding.status !== "bound") return binding.status;
    return yield* binding.invoke(value).pipe(
      Effect.provideService(FeatureServiceInvocation, {
        scope: {
          type: "thread",
          environmentId: target.environmentId,
          projectId: target.projectId!,
          threadId: target.threadId!,
        },
        principal: { sessionId: "web-client" },
        pluginId,
        consumerPluginId: pluginId,
      }),
    );
  }).pipe(Effect.scoped, Effect.provideService(FeatureServices, container.bind(target, pluginId)));

const acquired = (container: ReturnType<typeof fixture>["container"], target: WebServiceOwner) =>
  Effect.promise(() => container.whenAcquired(target));

it.effect("decodes provider input and encodes its output and typed error at the boundary", () =>
  Effect.gen(function* () {
    const { events, container } = fixture();
    const release = container.retain(owner("thread-a"));
    yield* acquired(container, owner("thread-a"));
    // The handler receives a number, and its numeric output and error round-trip through codecs.
    expect(yield* invokeAs(container, owner("thread-a"))).toEqual({
      next: 42,
      threadId: "thread-a",
    });
    expect(yield* invokeAs(container, owner("thread-a"), 0).pipe(Effect.flip)).toBe(42);
    expect(events).toEqual(["acquire:1", "call:1:number", "call:1:number"]);
    release();
    yield* Effect.promise(() => container.dispose());
    expect(events.at(-1)).toBe("dispose:1");
  }),
);

it.effect("shares one owner across views and finalizes after the last view releases", () =>
  Effect.gen(function* () {
    const { events, container } = fixture();
    const first = container.retain(owner("thread-a"));
    const second = container.retain(owner("thread-a"));
    yield* acquired(container, owner("thread-a"));
    first();
    expect(yield* invokeAs(container, owner("thread-a"))).toMatchObject({ next: 42 });
    second();
    yield* Effect.yieldNow;
    expect(events).toEqual(["acquire:1", "call:1:number", "dispose:1"]);
    expect(yield* invokeAs(container, owner("thread-a")).pipe(Effect.flip)).toMatchObject({
      reason: "unavailable",
    });
  }),
);

it.effect("acquires a fresh provider for a replacement session and refuses the old one", () =>
  Effect.gen(function* () {
    const { events, container } = fixture();
    const before = owner("thread-a", sessionA);
    const after = owner("thread-a", sessionB);
    const releaseBefore = container.retain(before);
    yield* acquired(container, before);
    // Disconnect releases the first session's owner; the replacement session acquires its own.
    releaseBefore();
    const releaseAfter = container.retain(after);
    yield* acquired(container, after);
    expect(yield* invokeAs(container, after)).toMatchObject({ next: 42 });
    expect(yield* invokeAs(container, before).pipe(Effect.flip)).toMatchObject({
      reason: "unavailable",
    });
    expect(events).toEqual(["acquire:1", "dispose:1", "acquire:2", "call:2:number"]);
    releaseAfter();
  }),
);

it.effect("interrupts an unfinished acquisition and finalizes what it registered", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const { events, container } = fixture(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
    );
    const published: Array<ReadonlySet<string> | null> = [];
    using _listener = {
      [Symbol.dispose]: container.subscribe(() =>
        published.push(container.withheld(owner("thread-a"))),
      ),
    };
    const release = container.retain(owner("thread-a"));
    yield* Deferred.await(started);
    release();
    yield* acquired(container, owner("thread-a"));
    expect(events).toEqual(["acquire:1", "dispose:1"]);
    expect(published).toEqual([]);
    // Releasing the gate afterwards cannot revive the interrupted acquisition.
    yield* Deferred.succeed(gate, undefined);
    yield* Effect.yieldNow;
    expect(events).toEqual(["acquire:1", "dispose:1"]);
  }),
);

it.effect("never starts a handler whose provider closed while its input was decoded", () =>
  Effect.gen(function* () {
    const decoding = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const { events, container } = fixture(
      Effect.void,
      Schema.NumberFromString.pipe(
        Schema.decode({
          decode: SchemaGetter.transformEffect((value: number) =>
            Deferred.succeed(decoding, undefined).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.as(value),
            ),
          ),
          encode: SchemaGetter.passthrough(),
        }),
      ),
    );
    const release = container.retain(owner("thread-a"));
    yield* acquired(container, owner("thread-a"));
    const call = yield* invokeAs(container, owner("thread-a")).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(decoding);
    release();
    yield* Deferred.succeed(gate, undefined);
    expect(yield* Fiber.join(call)).toMatchObject({ reason: "unavailable" });
    expect(events).toEqual(["acquire:1", "dispose:1"]);
  }),
);

it.effect("refuses an undeclared alias and an incompatible token", () =>
  Effect.gen(function* () {
    const { container } = fixture();
    const release = container.retain(owner("thread-a"));
    yield* acquired(container, owner("thread-a"));
    const services = container.bind(owner("thread-a"), consumerId);
    expect(yield* services.resolve("other", token).pipe(Effect.flip)).toMatchObject({
      reason: "undeclared",
    });
    expect(
      yield* services.resolve("label", { ...token, version: "2" }).pipe(Effect.flip),
    ).toMatchObject({ reason: "incompatible" });
    release();
  }),
);

it.effect.each([
  { scopes: ["thread", "project", "project", "environment", "environment"], accepted: true },
  { scopes: ["thread", "project", "thread"], accepted: false },
  { scopes: ["project", "environment", "project"], accepted: false },
  { scopes: ["environment", "thread"], accepted: false },
] as const)(
  "keeps each nested service within its caller's scope ($scopes)",
  ({ scopes, accepted }) =>
    Effect.gen(function* () {
      const target = owner("nested");
      const principal = { sessionId: "nested-reader" };
      const received: FeatureServiceInvocation["Service"][] = [];
      const definitions = scopes.map((scope, index) =>
        defineFeatureService({
          id: "example/hop-" + index,
          version: "1",
          target: "web",
          scope,
          input: Schema.String,
          output: Schema.String,
          error: Schema.Never,
        }),
      );
      const requires = (index: number) => [
        {
          localId: "next",
          token: definitions[index]!,
          required: true,
          matches: ["hop-" + index],
          cyclic: false,
          provider: { pluginId: "hop-" + index, localId: "serve" },
        },
      ];
      const plugins = definitions.map((definition, index) => {
        const next = definitions[index + 1];
        return {
          pluginId: "hop-" + index,
          releaseId: "one",
          services: next ? requires(index + 1) : [],
          implementations: [
            implementFeatureService({
              localId: "serve",
              definition,
              acquire: Effect.gen(function* () {
                const inner = next ? yield* resolveFeatureService("next", next) : undefined;
                return (input: string) =>
                  Effect.gen(function* () {
                    received.push(yield* FeatureServiceInvocation);
                    return inner?.status === "bound" ? yield* inner.invoke(input) : input;
                  });
              }),
            }),
          ],
        };
      });
      const container = createWebServiceContainer([
        ...plugins.reverse(),
        { pluginId: consumerId, releaseId: "one", services: requires(0), implementations: [] },
      ]);
      using _lease = { [Symbol.dispose]: container.retain(target) };
      yield* acquired(container, target);
      const binding = yield* resolveFeatureService("next", definitions[0]!).pipe(
        Effect.provideService(FeatureServices, container.bind(target, consumerId)),
      );
      if (binding.status !== "bound") throw new Error("Expected the root service");
      const environment = { environmentId: target.environmentId };
      const project = { ...environment, projectId: target.projectId! };
      const thread = { ...project, threadId: target.threadId! };
      const call = binding.invoke("value").pipe(
        Effect.provideService(FeatureServiceInvocation, {
          scope: { type: "thread", ...thread },
          principal,
          pluginId: consumerId,
          consumerPluginId: consumerId,
        }),
        Effect.scoped,
      );
      if (accepted) expect(yield* call).toBe("value");
      else expect(yield* call.pipe(Effect.flip)).toMatchObject({ reason: "incompatible" });
      const identifiers = { environment, project, thread };
      expect(received).toEqual(
        scopes.slice(0, accepted ? scopes.length : -1).map((type, i) => ({
          scope: { type, ...identifiers[type] },
          principal,
          pluginId: "hop-" + i,
          consumerPluginId: i === 0 ? consumerId : "hop-" + (i - 1),
        })),
      );
    }),
);

it.effect.each(["fail", "interrupt"] as const)("isolates %s by owner", (mode) =>
  Effect.gen(function* () {
    const events: string[] = [];
    let attempts = 0;
    const dependency = (pluginId: string, required = true) => ({
      localId: "label",
      token,
      required,
      matches: [pluginId],
      cyclic: false,
      provider: { pluginId, localId: "label" },
    });
    const implementation = (name: string, localId = "label") =>
      implementFeatureService({
        localId,
        definition: threadLabel,
        acquire: Effect.gen(function* () {
          events.push("start:" + name);
          yield* Effect.addFinalizer(() => Effect.sync(() => events.push("stop:" + name)));
          if (name === "second" && ++attempts === 1)
            return yield* mode === "interrupt" ? Effect.interrupt : Effect.fail("failed");
          if (name === "optional") {
            const binding = yield* resolveFeatureService("label", threadLabel);
            events.push(binding.status);
          }
          return (value: number) =>
            Effect.gen(function* () {
              const { scope } = yield* FeatureServiceInvocation;
              if (scope.type !== "thread")
                return yield* new FeatureServiceError({ reason: "incompatible" });
              events.push("call:" + name);
              return { next: value + 1, threadId: scope.threadId };
            });
        }),
      });
    const container = createWebServiceContainer([
      {
        pluginId: "root",
        releaseId: "1",
        services: [],
        implementations: [implementation("first"), implementation("second", "second")],
      },
      {
        pluginId: "middle",
        releaseId: "1",
        services: [dependency("root")],
        implementations: [implementation("middle")],
      },
      {
        pluginId: "optional",
        releaseId: "1",
        services: [dependency("root", false)],
        implementations: [implementation("optional")],
      },
      {
        pluginId: "healthy",
        releaseId: "1",
        services: [],
        implementations: [implementation("healthy")],
      },
      {
        pluginId: consumerId,
        releaseId: "1",
        services: [dependency("middle")],
        implementations: [],
      },
      ...["healthy", "optional"].map((provider) => ({
        pluginId: provider + "-consumer",
        releaseId: "1",
        services: [dependency(provider)],
        implementations: [],
      })),
    ]);
    const a = owner("same");
    const b = owner("same", sessionB);
    const releaseA = container.retain(a);
    yield* acquired(container, a);
    // Unrelated providers start in any order, so only dependents and one plugin's own steps are ordered.
    expect(events.filter((event) => event !== "start:healthy")).toEqual([
      "start:first",
      "start:second",
      "stop:second",
      "stop:first",
      "start:optional",
      "absent",
    ]);
    expect(events).toContain("start:healthy");
    expect(container.withheld(a)).toEqual(new Set(["middle", consumerId]));
    expect(yield* invokeAs(container, a).pipe(Effect.flip)).toMatchObject({
      reason: "unavailable",
    });
    for (const plugin of ["healthy-consumer", "optional-consumer"]) {
      expect(yield* invokeAs(container, a, 41, plugin)).toEqual({ next: 42, threadId: "same" });
    }
    const releaseB = container.retain(b);
    yield* acquired(container, b);
    expect(container.withheld(b)?.size).toBe(0);
    expect(events).toContain("bound");
    expect(yield* invokeAs(container, b)).toMatchObject({ next: 42 });
    expect(yield* invokeAs(container, a).pipe(Effect.flip)).toMatchObject({
      reason: "unavailable",
    });
    releaseA();
    expect(container.withheld(a)).toBeNull();
    expect(yield* invokeAs(container, b)).toMatchObject({ next: 42 });
    const beforeRelease = events.length;
    releaseB();
    yield* Effect.promise(() => container.dispose());
    expect(events.filter((event) => event.startsWith("call"))).toEqual([
      "call:healthy",
      "call:optional",
      "call:middle",
      "call:middle",
    ]);
    const stopped = events.slice(beforeRelease).filter((event) => event.startsWith("stop"));
    expect(stopped.slice(-2)).toEqual(["stop:second", "stop:first"]);
    expect(new Set(stopped.slice(0, -2))).toEqual(
      new Set(["stop:healthy", "stop:optional", "stop:middle"]),
    );
  }),
);
