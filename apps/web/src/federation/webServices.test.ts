import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
  defineFeatureService,
  implementFeatureService,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  createWebServiceContainer,
  type ScopedWebServices,
  type WebServiceOwner,
} from "./webServices";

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

function fixture(onAcquire: Effect.Effect<void, never, Scope.Scope> = Effect.void) {
  const events: string[] = [];
  const provider = implementFeatureService({
    localId: "label",
    definition: threadLabel,
    acquire: Effect.gen(function* () {
      events.push("acquire");
      yield* Effect.addFinalizer(() => Effect.sync(() => events.push("dispose")));
      yield* onAcquire;
      return (value: number) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureServiceInvocation;
          if (invocation.scope.type !== "thread")
            return yield* new FeatureServiceError({ reason: "incompatible" });
          events.push("call");
          if (value === 0) return yield* Effect.fail(42);
          return { next: value + 1, threadId: invocation.scope.threadId };
        });
    }),
  });
  const container = createWebServiceContainer({
    definitions: [
      { pluginId: "example/provider", providedServices: [{ localId: "label", token }] },
      {
        pluginId: "example/consumer",
        requiredServices: [{ localId: "label", token, providers: ["example/provider"] }],
      },
    ],
    loaded: new Set(["example/provider", "example/consumer"]),
    implementations: new Map([["example/provider", [provider]]]),
    releaseIds: new Map([["example/provider", "provider-v1"]]),
  });
  return { events, container };
}

const owner = (threadId: string): WebServiceOwner => ({
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make(threadId),
});

// A consumer resolves through the public SDK and invokes inside a scope, exactly as a mounted contribution does.
const invokeAs = (scoped: ScopedWebServices, value = 41) =>
  Effect.gen(function* () {
    const binding = yield* resolveFeatureService("label", threadLabel);
    if (binding.status !== "bound") return binding.status;
    return yield* binding.invoke(value).pipe(
      Effect.provideService(FeatureServiceInvocation, {
        scope: {
          type: "thread",
          environmentId: scoped.owner.environmentId,
          projectId: scoped.owner.projectId!,
          threadId: scoped.owner.threadId!,
        },
        principal: { sessionId: "session" },
        pluginId: "example/consumer",
        consumerPluginId: "example/consumer",
      }),
    );
  }).pipe(Effect.scoped);

const consumer = (scoped: ScopedWebServices, container: ReturnType<typeof fixture>["container"]) =>
  Effect.provideService(FeatureServices, container.bind(scoped, "example/consumer"));

it.effect(
  "resolves a consumer's web dependency through the provider and finalizes on release",
  () =>
    Effect.gen(function* () {
      const { events, container } = fixture();
      const scoped = yield* container.acquire(owner("thread-a"));
      const result = yield* invokeAs(scoped).pipe(consumer(scoped, container));
      expect(result).toEqual({ next: 42, threadId: "thread-a" });
      expect(events).toEqual(["acquire", "call"]);
      yield* Effect.promise(() => container.release(scoped));
      expect(events).toEqual(["acquire", "call", "dispose"]);
    }),
);

it.effect(
  "re-acquires a thread-scoped service on thread switch and closes the previous thread",
  () =>
    Effect.gen(function* () {
      const { events, container } = fixture();
      const first = yield* container.acquire(owner("thread-a"));
      yield* invokeAs(first).pipe(consumer(first, container));
      yield* Effect.promise(() => container.release(first));
      const second = yield* container.acquire(owner("thread-b"));
      const result = yield* invokeAs(second).pipe(consumer(second, container));
      expect(result).toEqual({ next: 42, threadId: "thread-b" });
      expect(events).toEqual(["acquire", "call", "dispose", "acquire", "call"]);
    }),
);

it.effect("returns encoded provider errors through the consumer codec", () =>
  Effect.gen(function* () {
    const { container } = fixture();
    const scoped = yield* container.acquire(owner("thread-a"));
    expect(yield* invokeAs(scoped, 0).pipe(consumer(scoped, container), Effect.flip)).toBe(42);
    yield* Effect.promise(() => container.release(scoped));
  }),
);

it.effect(
  "does not widen a nested caller's scope or borrow another thread from its mounted owner",
  () =>
    Effect.gen(function* () {
      const { events, container } = fixture();
      const scoped = yield* container.acquire(owner("thread-a"));
      const binding = yield* resolveFeatureService("label", threadLabel).pipe(
        consumer(scoped, container),
      );
      if (binding.status !== "bound") return yield* Effect.die("The declared provider must bind.");
      for (const scope of [
        { type: "environment" as const, environmentId: scoped.owner.environmentId },
        {
          type: "thread" as const,
          environmentId: scoped.owner.environmentId,
          projectId: scoped.owner.projectId!,
          threadId: ThreadId.make("thread-b"),
        },
      ]) {
        const refused = yield* binding.invoke(1).pipe(
          Effect.provideService(FeatureServiceInvocation, {
            scope,
            principal: { sessionId: "session" },
            pluginId: "example/consumer",
            consumerPluginId: "example/consumer",
          }),
          Effect.scoped,
          Effect.flip,
        );
        expect(refused).toBeInstanceOf(FeatureServiceError);
        expect((refused as FeatureServiceError).reason).toBe("incompatible");
      }
      expect(events).toEqual(["acquire"]);
      yield* Effect.promise(() => container.release(scoped));
    }),
);

it.effect("interrupts the factory only when its last mounted owner leaves", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const finalized = yield* Deferred.make<void>();
    const { container } = fixture(
      Effect.addFinalizer(() => Deferred.succeed(finalized, undefined)).pipe(
        Effect.andThen(Deferred.succeed(entered, undefined)),
        Effect.andThen(Effect.never),
      ),
    );
    const first = container.retain(owner("thread-a"));
    const second = container.retain(owner("thread-a"));
    yield* Deferred.await(entered);
    first();
    expect(yield* Deferred.isDone(finalized)).toBe(false);
    second();
    yield* Deferred.await(finalized);
    expect(container.acquired()).toEqual([]);
  }),
);

it.effect("leases one provider instance across concurrent views until the last view leaves", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const { events, container } = fixture(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume))),
    );
    const acquisitions = yield* Effect.forkChild(
      Effect.all([container.acquire(owner("thread-a")), container.acquire(owner("thread-a"))], {
        concurrency: "unbounded",
      }),
    );
    yield* Deferred.await(started);
    yield* Deferred.succeed(resume, undefined);
    const [first, second] = yield* Fiber.join(acquisitions);
    expect(second).not.toBe(first);
    expect(second.activations).toBe(first.activations);
    expect(events).toEqual(["acquire"]);
    yield* Effect.promise(() => container.release(first));
    const refused = yield* invokeAs(first).pipe(consumer(first, container), Effect.flip);
    expect(refused).toBeInstanceOf(FeatureServiceError);
    expect(yield* invokeAs(second).pipe(consumer(second, container))).toMatchObject({
      threadId: "thread-a",
    });
    yield* Effect.promise(() => container.release(first));
    expect(events).toEqual(["acquire", "call"]);
    yield* Effect.promise(() => container.release(second));
    expect(events).toEqual(["acquire", "call", "dispose"]);
  }),
);

it.effect("refuses calls after release and reports a missing provider as unavailable", () =>
  Effect.gen(function* () {
    const { container } = fixture();
    const scoped = yield* container.acquire(owner("thread-a"));
    const bound = container.bind(scoped, "example/consumer");
    yield* Effect.promise(() => container.release(scoped));
    const refused = yield* invokeAs(scoped).pipe(
      Effect.provideService(FeatureServices, bound),
      Effect.flip,
    );
    expect(refused).toBeInstanceOf(FeatureServiceError);
    expect((refused as FeatureServiceError).reason).toBe("unavailable");

    const missing = createWebServiceContainer({
      definitions: [
        {
          pluginId: "example/consumer",
          requiredServices: [{ localId: "label", token, providers: ["example/absent"] }],
        },
      ],
      loaded: new Set(["example/consumer"]),
      implementations: new Map(),
      releaseIds: new Map(),
    });
    expect(missing.plan.plugins.get("example/consumer")?.unavailable).toBe("missing-service:label");
  }),
);
