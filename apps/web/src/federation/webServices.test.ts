import { expect, it } from "@effect/vitest";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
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
import * as Schema from "effect/Schema";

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

function fixture(onAcquire: Effect.Effect<void> = Effect.void) {
  const events: string[] = [];
  let instances = 0;
  const provider = implementFeatureService({
    localId: "label",
    definition: threadLabel,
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
        pluginId: consumerId,
        consumerPluginId: consumerId,
      }),
    );
  }).pipe(
    Effect.scoped,
    Effect.provideService(FeatureServices, container.bind(target, consumerId)),
  );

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
    const release = container.retain(owner("thread-a"));
    yield* Deferred.await(started);
    release();
    yield* acquired(container, owner("thread-a"));
    expect(events).toEqual(["acquire:1", "dispose:1"]);
    // Releasing the gate afterwards cannot revive the interrupted acquisition.
    yield* Deferred.succeed(gate, undefined);
    yield* Effect.yieldNow;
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
