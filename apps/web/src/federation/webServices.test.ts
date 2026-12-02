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
import * as Schema from "effect/Schema";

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
  input: Schema.String,
  output: Schema.Struct({ label: Schema.String, threadId: ThreadId }),
  error: Schema.Struct({ reason: Schema.Literal("empty") }),
});
const token = {
  id: threadLabel.id,
  version: threadLabel.version,
  scope: threadLabel.scope,
  target: threadLabel.target,
};

function fixture() {
  const events: string[] = [];
  const provider = implementFeatureService({
    localId: "label",
    definition: threadLabel,
    acquire: Effect.gen(function* () {
      events.push("acquire");
      yield* Effect.addFinalizer(() => Effect.sync(() => events.push("dispose")));
      return (text: string) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureServiceInvocation;
          if (invocation.scope.type !== "thread")
            return yield* new FeatureServiceError({ reason: "incompatible" });
          events.push("call");
          return { label: "Thread: " + text, threadId: invocation.scope.threadId };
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
const invokeAs = (scoped: ScopedWebServices) =>
  Effect.gen(function* () {
    const binding = yield* resolveFeatureService("label", threadLabel);
    if (binding.status !== "bound") return binding.status;
    return yield* binding.invoke("hello").pipe(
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
      expect(result).toEqual({ label: "Thread: hello", threadId: "thread-a" });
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
      expect(result).toEqual({ label: "Thread: hello", threadId: "thread-b" });
      expect(events).toEqual(["acquire", "call", "dispose", "acquire", "call"]);
    }),
);

it.effect("is idempotent: acquiring the same owner twice shares one provider instance", () =>
  Effect.gen(function* () {
    const { events, container } = fixture();
    const first = yield* container.acquire(owner("thread-a"));
    const second = yield* container.acquire(owner("thread-a"));
    expect(second).toBe(first);
    expect(events).toEqual(["acquire"]);
    yield* Effect.promise(() => container.release(first));
    yield* Effect.promise(() => container.release(second));
    expect(events).toEqual(["acquire", "dispose"]);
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
