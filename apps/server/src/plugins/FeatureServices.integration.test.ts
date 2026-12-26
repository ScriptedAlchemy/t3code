import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "effect-rstest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { FEATURE_PLUGIN_STARTUP_TIMEOUT_MS } from "@t3tools/contracts/plugins";
import {
  defineFeatureDomainCommand,
  defineFeatureTask,
  FeatureTaskContext,
  validateFeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import {
  defineFeatureService,
  FeatureServiceInvocation,
  implementFeatureService,
  resolveFeatureService,
  type FeatureServiceBinding,
} from "@t3tools/plugin-api/feature-services";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ContextRegistry, layer as layerContextRegistry } from "./ContextRegistry.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import { FeatureProjectWorkers } from "./FeatureProjectWorkers.ts";
import { FeatureRuntime, FeatureSelectionCheck, layerFromSelection } from "./FeatureRuntime.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import {
  ThreadPolicyRegistry,
  layer as layerThreadPolicyRegistry,
} from "./ThreadPolicyRegistry.ts";

const environmentId = EnvironmentId.make("environment:feature-services");
const projectId = ProjectId.make("project:feature-services");
const threadId = ThreadId.make("thread:feature-services");
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const operator = { sessionId: "session:operate", scopes: [AuthOrchestrationOperateScope] };

const counter = defineFeatureService({
  id: "test/counter",
  version: "1",
  scope: "project",
  target: "node",
  input: Schema.String,
  output: Schema.String,
  error: Schema.Never,
});
const missing = defineFeatureService({ ...counter, id: "test/missing" });
const token = ({ id, version, scope, target }: typeof counter) => ({ id, version, scope, target });

const providerId = "example/service-provider";
const consumerId = "example/service-consumer";
const release = (pluginId: string) =>
  ({
    format: 29,
    pluginId,
    releaseId: `${pluginId}-v1`,
    hostApiVersion: FEATURE_PLUGIN_API_VERSION,
    effectVersion: effectPackageJson.version,
    reactVersion: "19.2.4",
    operations: [],
    contributions: [],
    artifacts: {
      node: { entry: `https://plugins.example.test/${pluginId}/mf-manifest.json`, expose: "./f" },
    },
  }) satisfies FeaturePluginRelease;

const task = {
  localId: "call",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 1,
  timeoutMs: 30_000,
  retryDelayMs: 0,
} as const;
const declaration = {
  localId: "work",
  stateVersion: 1,
  commands: [{ localId: "start", version: "1" }],
  events: [{ localId: "served", version: 1 }],
  tasks: [task],
};
const providerRelease = {
  ...release(providerId),
  providedServices: [{ localId: "counter", token: token(counter) }],
} satisfies FeaturePluginRelease;
const consumerRelease = {
  ...release(consumerId),
  domains: [declaration],
  requiredServices: [{ localId: "counter", token: token(counter), providers: [providerId] }],
  optionalServices: [{ localId: "extra", token: token(missing), providers: [providerId] }],
} satisfies FeaturePluginRelease;

type Invocation = Pick<
  FeatureServiceInvocation["Service"],
  "scope" | "principal" | "pluginId" | "consumerPluginId"
>;

/** One provider/consumer pair. Every observable side effect is recorded in order. */
function fixture(options: { readonly handler?: (text: string) => Effect.Effect<string> } = {}) {
  const events: string[] = [];
  const calls: Invocation[] = [];
  let captured: FeatureServiceBinding<string, string, never> | undefined;
  const provider = {
    pluginId: providerId,
    releaseId: providerRelease.releaseId,
    hostApiVersion: providerRelease.hostApiVersion,
    target: "node",
    activate: Effect.succeed([]),
    providedServices: [
      implementFeatureService({
        localId: "counter",
        definition: counter,
        acquire: Effect.gen(function* () {
          events.push("provider:acquired");
          yield* Effect.addFinalizer(() => Effect.sync(() => events.push("provider:closed")));
          return (text: string) =>
            Effect.gen(function* () {
              const { scope, principal, pluginId, consumerPluginId } =
                yield* FeatureServiceInvocation;
              calls.push({ scope, principal, pluginId, consumerPluginId });
              return yield* options.handler?.(text) ?? Effect.succeed(`${text}:served`);
            });
        }),
      }),
    ],
  };
  const domain = validateFeatureDomainImplementation(
    {
      declaration,
      initialState: "",
      state: Schema.String,
      events: [{ localId: "served", version: 1, payload: Schema.String }],
      commands: [
        defineFeatureDomainCommand({
          localId: "start",
          version: "1",
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.Null,
          error: Schema.Never,
          decide: ({ command }) =>
            Result.succeed({
              state: "",
              events: [],
              intents: [],
              jobs: [
                {
                  localId: task.localId,
                  version: task.version,
                  key: command.text,
                  serializationKey: "work",
                  payload: { text: command.text },
                },
              ],
              result: null,
            }),
        }),
      ],
      tasks: [
        defineFeatureTask({
          ...task,
          payload: Schema.Struct({ text: Schema.String }),
          error: Schema.Never,
          run: ({ text }) =>
            Effect.gen(function* () {
              const optional = yield* resolveFeatureService("extra", missing).pipe(Effect.orDie);
              const binding = yield* resolveFeatureService("counter", counter).pipe(Effect.orDie);
              if (binding.status === "absent") return yield* Effect.die("Required service absent");
              const served = yield* binding.invoke(text).pipe(Effect.orDie);
              const result = `${served}|extra:${optional.status}`;
              const { snapshot } = yield* FeatureTaskContext;
              return {
                state: result,
                events: [{ localId: "served", version: 1, payload: result }],
                intents: [],
                jobs: [],
                result: snapshot.revision,
              };
            }),
        }),
      ],
    },
    declaration,
  );
  const consumer = {
    pluginId: consumerId,
    releaseId: consumerRelease.releaseId,
    hostApiVersion: consumerRelease.hostApiVersion,
    target: "node",
    domains: [domain],
    activate: Effect.gen(function* () {
      events.push("consumer:activated");
      captured = yield* resolveFeatureService("counter", counter).pipe(Effect.orDie);
      yield* Effect.addFinalizer(() => Effect.sync(() => events.push("consumer:closed")));
      return [];
    }),
  };
  const load = (pluginId: string) => {
    events.push(`load:${pluginId}`);
    return Promise.resolve({ featurePlugin: pluginId === providerId ? provider : consumer });
  };
  return {
    events,
    calls,
    load,
    captured: () => {
      if (captured?.status !== "bound") throw new Error("Expected a captured bound service");
      return captured;
    },
  };
}

const stores = Layer.mergeAll(
  DomainStore.layer,
  FeatureStateStore.layer,
  OrchestrationEventStore.layer,
  EffectOutbox.layer,
  CommandReceiptStore.layer,
  EventStore.layer,
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ThreadViewers.layer,
  TurnItemPositionStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

type Held = "contexts" | "threadPolicies";
interface Gate {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}
type Gates = Record<Held, Gate>;

const makeGates = Effect.fn("test.makeGates")(function* (open: ReadonlyArray<Held>) {
  const gate = Effect.fnUntraced(function* (held: Held) {
    const release = yield* Deferred.make<void>();
    if (open.includes(held)) yield* Deferred.succeed(release, undefined);
    return { entered: yield* Deferred.make<void>(), release };
  });
  return { contexts: yield* gate("contexts"), threadPolicies: yield* gate("threadPolicies") };
});

const held = (gate: Gate, finish: Effect.Effect<void>) =>
  Deferred.succeed(gate.entered, undefined).pipe(
    Effect.andThen(Deferred.await(gate.release)),
    Effect.andThen(finish),
  );

/** Contexts and thread policies hold `finish` on a gate so the publication point is observable. */
const gatedRegistries = (gates: Gates) =>
  Layer.merge(
    Layer.effect(
      ContextRegistry,
      Effect.gen(function* () {
        const registry = yield* ContextRegistry;
        return ContextRegistry.of({ ...registry, finish: held(gates.contexts, registry.finish) });
      }),
    ).pipe(Layer.provide(layerContextRegistry)),
    Layer.effect(
      ThreadPolicyRegistry,
      Effect.gen(function* () {
        const registry = yield* ThreadPolicyRegistry;
        return ThreadPolicyRegistry.of({
          ...registry,
          finish: held(gates.threadPolicies, registry.finish),
        });
      }),
    ).pipe(Layer.provide(layerThreadPolicyRegistry)),
  );

const openRegistries = Layer.unwrap(
  Effect.map(makeGates(["contexts", "threadPolicies"]), gatedRegistries),
);

const host = (registries: Layer.Layer<ContextRegistry | ThreadPolicyRegistry>) =>
  EffectWorker.layerWithTasksAndOptions().pipe(
    Layer.provide(
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: () => Effect.die("Unexpected core effect"),
      }),
    ),
    Layer.provideMerge(DomainCommit.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        EventSink.layerFromStoresWithDomains.pipe(Layer.provideMerge(stores)),
        DomainRegistry.layer,
        TaskRegistry.layer,
        registries,
        SecureRandom.layerWebCrypto,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );

const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("create:feature-services");
  const at = DateTime.formatIso(now);
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("created:project:feature-services"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: at,
      type: "project.created",
      payload: {
        projectId,
        title: "Feature services",
        workspaceRoot: "/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    },
  });
  yield* sink.write({
    events: [
      threadCreatedEvent(
        "created:thread:feature-services",
        makeThread(threadId, now, { projectId }),
      ),
    ],
  });
});

const selection = (order: "provider-first" | "consumer-first") => ({
  format: 1,
  plugins: (order === "provider-first"
    ? [providerRelease, consumerRelease]
    : [consumerRelease, providerRelease]
  ).map((entry) => ({ enabled: true, release: entry })),
});

const generationOf = Effect.fn("test.generationOf")(function* (pluginId: string) {
  const registration = (yield* DomainRegistry.DomainRegistry).get(pluginId, declaration.localId);
  if (registration === undefined) throw new Error("Expected a published domain registration");
  return registration.generation;
});

/** Queue one durable task through the real command path and return its outbox id. */
const enqueue = Effect.fn("test.enqueue")(function* (text: string) {
  const commandId = CommandId.make(`command:${text}`);
  yield* (yield* DomainCommit.DomainCommit).execute(
    {
      pluginId: consumerId,
      releaseId: consumerRelease.releaseId,
      generation: yield* generationOf(consumerId),
      domainId: declaration.localId,
      commandName: "start",
      commandVersion: "1",
      requestId: `request:${text}`,
      commandId,
      scope: { environmentId, projectId, threadId },
      input: { text },
    },
    operator,
  );
  const [queued] = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(commandId);
  if (queued === undefined) throw new Error("Expected a queued durable task");
  return { taskId: queued.id, commandId };
});

const statusOf = Effect.fn("test.statusOf")(function* (taskId: string) {
  return Option.getOrThrow(yield* (yield* EffectOutbox.EffectOutboxV2).get(taskId)).status;
});

const asSession = Effect.provideService(FeatureServiceInvocation, {
  scope: { type: "thread", environmentId, projectId, threadId },
  principal: { sessionId: "session:operate" },
  pluginId: consumerId,
  consumerPluginId: consumerId,
});

const activate = (
  scope: Scope.Scope,
  load: (pluginId: string) => Promise<unknown>,
  order: "provider-first" | "consumer-first",
) =>
  Layer.buildWithScope(
    layerFromSelection(selection(order), (entry) => load(entry.pluginId)),
    scope,
  ).pipe(Effect.map((context) => Context.get(context, FeatureRuntime)));

describe("declared feature services through the real runtime, worker and SQLite", () => {
  it.effect.each(["provider-first", "consumer-first"] as const)(
    "a durable task calls its admitted required service under the task's own identity (%s)",
    (order) =>
      Effect.gen(function* () {
        yield* seed;
        const { events, calls, load } = fixture();
        const scope = yield* Scope.fork(yield* Effect.scope);
        const runtime = yield* activate(scope, load, order);
        expect(runtime.catalog.map(({ pluginId, available }) => [pluginId, available])).toEqual(
          selection(order).plugins.map(({ release: { pluginId } }) => [pluginId, true]),
        );
        const { taskId, commandId } = yield* enqueue("first");
        expect(yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).runOnce()).toBe(true);
        expect(yield* statusOf(taskId)).toBe("succeeded");
        const snapshot = yield* (yield* DomainCommit.DomainCommit).snapshot({
          pluginId: consumerId,
          domainId: declaration.localId,
          scope: { environmentId, projectId, threadId },
        });
        expect(snapshot.state).toBe("first:served|extra:absent");
        // The host narrows the thread-scoped task to the provider's project scope and passes
        // the durable task principal. The plugin never manufactures a session for itself.
        expect(calls).toEqual([
          {
            scope: { type: "project", environmentId, projectId },
            principal: { taskId, commandId },
            pluginId: providerId,
            consumerPluginId: consumerId,
          },
        ]);

        // Every definition loads first. Providers then acquire before their consumers activate.
        expect(events).toEqual([
          ...selection(order).plugins.map(({ release: { pluginId } }) => `load:${pluginId}`),
          "provider:acquired",
          "consumer:activated",
        ]);

        yield* Scope.close(scope, Exit.void);
        expect(events.slice(-2)).toEqual(["consumer:closed", "provider:closed"]);
      }).pipe(Effect.provide(host(openRegistries)), Effect.scoped),
  );

  it.effect("starts a consumer once, after its slow provider finally starts", () =>
    Effect.gen(function* () {
      yield* seed;
      const { events, load } = fixture();
      const held = Promise.withResolvers<void>();
      const loading = yield* Deferred.make<void>();
      const slowProvider = (pluginId: string) => {
        if (pluginId !== providerId) return load(pluginId);
        Deferred.doneUnsafe(loading, Effect.void);
        return held.promise.then(() => load(pluginId));
      };
      const scope = yield* Scope.fork(yield* Effect.scope);
      const fiber = yield* Effect.forkChild(activate(scope, slowProvider, "provider-first"));
      yield* Deferred.await(loading);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = yield* Fiber.join(fiber);
      expect(runtime.catalog.map(({ startup }) => startup?.status)).toEqual([
        "starting",
        "waiting",
      ]);
      held.resolve();
      yield* runtime.catalogChanges.pipe(
        Stream.filter((catalog) => catalog.every(({ available }) => available)),
        Stream.runHead,
      );
      const { taskId } = yield* enqueue("late");
      expect(yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).runOnce()).toBe(true);
      expect(yield* statusOf(taskId)).toBe("succeeded");
      expect(events.filter((event) => !event.startsWith("load:"))).toEqual([
        "provider:acquired",
        "consumer:activated",
      ]);
    }).pipe(Effect.provide(host(openRegistries)), Effect.scoped),
  );

  it.effect("holds back a consumer whose provider was disabled before the server is up", () =>
    Effect.gen(function* () {
      yield* seed;
      const { events, load } = fixture();
      const runtime = Context.get(
        yield* Layer.build(
          layerFromSelection(selection("provider-first"), ({ pluginId }) => load(pluginId)),
        ).pipe(
          Effect.provideService(FeatureSelectionCheck, (pluginId) =>
            Effect.sync(() => pluginId !== providerId || !events.includes("consumer:activated")),
          ),
        ),
        FeatureRuntime,
      );
      expect(runtime.catalog.map(({ startup }) => startup?.status)).toEqual(["changed", "waiting"]);
      expect(events.filter((event) => event.endsWith(":closed")).toSorted()).toEqual([
        "consumer:closed",
        "provider:closed",
      ]);
    }).pipe(Effect.provide(host(openRegistries)), Effect.scoped),
  );

  it.effect("holds back a slow consumer whose provider was disabled while it activated", () =>
    Effect.gen(function* () {
      yield* seed;
      const { events, load } = fixture();
      const activating = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let saved = true;
      const loadHeld = async (pluginId: string) => {
        const { featurePlugin } = await load(pluginId);
        if (pluginId === providerId) return { featurePlugin };
        const activate = Deferred.succeed(activating, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.andThen(Effect.addFinalizer(() => Effect.sync(() => events.push("late:closed")))),
          Effect.as([]),
        );
        return { featurePlugin: { ...featurePlugin, activate } };
      };
      const fiber = yield* Effect.forkChild(
        Layer.build(
          layerFromSelection(selection("provider-first"), ({ pluginId }) => loadHeld(pluginId)),
        ).pipe(
          Effect.provideService(FeatureSelectionCheck, (pluginId) =>
            Effect.sync(() => pluginId !== providerId || saved),
          ),
        ),
      );
      yield* Deferred.await(activating);
      saved = false;
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = Context.get(yield* Fiber.join(fiber), FeatureRuntime);
      const statuses = () => runtime.catalog.map(({ startup }) => startup?.status);
      expect(statuses()).toEqual(["changed", "starting"]);
      yield* Deferred.succeed(resume, undefined);
      yield* runtime.catalogChanges.pipe(
        Stream.filter((catalog) => catalog[1]?.startup?.status !== "starting"),
        Stream.runHead,
      );
      yield* TestClock.adjust("1 second");
      expect(statuses()).toEqual(["changed", "waiting"]);
      expect(events).toContain("late:closed");
    }).pipe(Effect.provide(host(openRegistries)), Effect.scoped),
  );

  it.effect("binds an optional service once its slow provider starts", () =>
    Effect.gen(function* () {
      yield* seed;
      const { load } = fixture();
      const held = Promise.withResolvers<void>();
      const loading = yield* Deferred.make<void>();
      const { requiredServices, ...optionalConsumer } = consumerRelease;
      const selected = {
        format: 1,
        plugins: [
          providerRelease,
          {
            ...optionalConsumer,
            optionalServices: [...requiredServices, ...consumerRelease.optionalServices],
          },
        ].map((entry) => ({ enabled: true, release: entry })),
      };
      const fiber = yield* Effect.forkChild(
        Layer.build(
          layerFromSelection(selected, ({ pluginId }) => {
            if (pluginId !== providerId) return load(pluginId);
            Deferred.doneUnsafe(loading, Effect.void);
            return held.promise.then(() => load(pluginId));
          }),
        ),
      );
      yield* Deferred.await(loading);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = Context.get(yield* Fiber.join(fiber), FeatureRuntime);
      expect(runtime.catalog.map(({ available }) => available)).toEqual([false, true]);
      held.resolve();
      yield* runtime.catalogChanges.pipe(
        Stream.filter((catalog) => catalog.every(({ available }) => available)),
        Stream.runHead,
      );
      const { taskId } = yield* enqueue("late");
      expect(yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).runOnce()).toBe(true);
      expect(yield* statusOf(taskId)).toBe("succeeded");
    }).pipe(Effect.provide(host(openRegistries)), Effect.scoped),
  );

  it.effect.each(["contexts", "threadPolicies"] as const)(
    "withholds service calls and durable tasks until %s finish publishing",
    (held) =>
      Effect.gen(function* () {
        const gates = yield* makeGates([held === "contexts" ? "threadPolicies" : "contexts"]);
        return yield* Effect.gen(function* () {
          yield* seed;
          const { calls, load, captured } = fixture();
          const scope = yield* Scope.fork(yield* Effect.scope);
          // A failed assertion must not leave activation parked on the held registry.
          yield* Effect.addFinalizer(() => Deferred.succeed(gates[held].release, undefined));
          const starting = yield* activate(scope, load, "consumer-first").pipe(Effect.forkChild);
          // Every plugin is admitted once activation reaches the held registry.
          yield* Deferred.await(gates[held].entered);
          const tasks = yield* TaskRegistry.TaskRegistry;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          // A domain command needs thread policies, so it can only queue while contexts are held.
          const early = held === "contexts" ? yield* enqueue("early") : undefined;

          expect(tasks.available()).toEqual([]);
          if (early !== undefined) {
            expect(yield* worker.runOnce()).toBe(false);
            expect(yield* statusOf(early.taskId)).toBe("pending");
          }
          const call = yield* captured()
            .invoke("captured")
            .pipe(asSession, Effect.scoped, Effect.forkChild);
          yield* Effect.yieldNow;
          expect(call.pollUnsafe()).toBeUndefined();
          expect(calls).toEqual([]);

          yield* Deferred.succeed(gates[held].release, undefined);
          const runtime = yield* Fiber.join(starting);
          expect(runtime.catalog.every(({ available }) => available)).toBe(true);
          expect(yield* Fiber.join(call)).toBe("captured:served");
          expect(tasks.available()).toHaveLength(1);
          const { taskId, commandId } = early ?? (yield* enqueue("early"));
          expect(yield* worker.runOnce()).toBe(true);
          expect(yield* statusOf(taskId)).toBe("succeeded");
          expect(calls.map(({ principal }) => principal)).toEqual([
            { sessionId: "session:operate" },
            { taskId, commandId },
          ]);
        }).pipe(Effect.provide(host(gatedRegistries(gates))));
      }).pipe(Effect.scoped),
  );

  it.effect.each(["contexts", "threadPolicies"] as const)(
    "starts a consumer's project workers only after %s finish publishing",
    (held) =>
      Effect.gen(function* () {
        const gates = yield* makeGates([held === "contexts" ? "threadPolicies" : "contexts"]);
        const admitted = yield* Deferred.make<void>();
        const workerId = "example/service-worker";
        const workerRelease = {
          ...release(workerId),
          projectWorkers: [{ localId: "index", version: 1 }],
          requiredServices: [
            { localId: "counter", token: token(counter), providers: [providerId] },
          ],
        } satisfies FeaturePluginRelease;
        const { load } = fixture();
        const workerModule = {
          featurePlugin: {
            pluginId: workerId,
            releaseId: workerRelease.releaseId,
            hostApiVersion: workerRelease.hostApiVersion,
            target: "node",
            activate: Effect.succeed([]),
            projectWorkers: [{ declaration: workerRelease.projectWorkers[0], run: Effect.void }],
          },
        };
        // The real supervisor starts every worker run, and so every service call, after awaitReady.
        const workers = Layer.succeed(FeatureProjectWorkers, {
          register: (input) =>
            (input.awaitReady ?? Effect.void).pipe(
              Effect.andThen(Deferred.succeed(admitted, undefined)),
              Effect.forkScoped,
              Effect.as(() => Effect.die("Unexpected worker query")),
            ),
          statuses: () => [],
        });
        yield* Effect.gen(function* () {
          const scope = yield* Scope.fork(yield* Effect.scope);
          yield* Effect.addFinalizer(() => Deferred.succeed(gates[held].release, undefined));
          const starting = yield* Layer.buildWithScope(
            layerFromSelection(
              {
                format: 1,
                plugins: [workerRelease, providerRelease].map((entry) => ({
                  enabled: true,
                  release: entry,
                })),
              },
              (entry) =>
                entry.pluginId === workerId ? Promise.resolve(workerModule) : load(entry.pluginId),
            ),
            scope,
          ).pipe(Effect.forkChild);
          yield* Deferred.await(gates[held].entered);
          yield* Effect.yieldNow;
          expect(yield* Deferred.isDone(admitted)).toBe(false);
          yield* Deferred.succeed(gates[held].release, undefined);
          const runtime = Context.get(yield* Fiber.join(starting), FeatureRuntime);
          expect(runtime.catalog.every(({ available }) => available)).toBe(true);
          yield* Deferred.await(admitted);
        }).pipe(Effect.provide(Layer.merge(host(gatedRegistries(gates)), workers)), Effect.scoped);
      }),
  );

  it.effect.each(["provider-first", "consumer-first"] as const)(
    "a provider acquisition failure parks its loaded consumer before activation (%s)",
    (order) =>
      Effect.gen(function* () {
        yield* seed;
        const consumer = fixture();
        const { events } = consumer;
        const failing = {
          pluginId: providerId,
          releaseId: providerRelease.releaseId,
          hostApiVersion: providerRelease.hostApiVersion,
          target: "node",
          activate: Effect.succeed([]),
          providedServices: [
            implementFeatureService({
              localId: "counter",
              definition: counter,
              acquire: Effect.gen(function* () {
                yield* Effect.addFinalizer(() => Effect.sync(() => events.push("provider:closed")));
                return yield* Effect.fail("acquisition failed");
              }),
            }),
          ],
        };
        const runtime = yield* activate(
          yield* Effect.scope,
          (pluginId) => {
            if (pluginId !== providerId) return consumer.load(pluginId);
            events.push(`load:${pluginId}`);
            return Promise.resolve({ featurePlugin: failing });
          },
          order,
        );
        expect(runtime.catalog.every(({ available }) => !available)).toBe(true);
        expect(events).toEqual([
          ...selection(order).plugins.map(({ release: { pluginId } }) => `load:${pluginId}`),
          "provider:closed",
        ]);
        expect((yield* DomainRegistry.DomainRegistry).get(consumerId, declaration.localId)).toBe(
          undefined,
        );
        expect((yield* TaskRegistry.TaskRegistry).available()).toEqual([]);
      }).pipe(Effect.provide(host(openRegistries)), Effect.scoped),
  );

  it.effect("interrupting a durable task interrupts its in-flight provider call", () =>
    Effect.gen(function* () {
      yield* seed;
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const { calls, load, captured } = fixture({
        handler: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
      });
      const scope = yield* Scope.fork(yield* Effect.scope);
      yield* activate(scope, load, "provider-first");
      yield* enqueue("blocked");
      const running = yield* (yield* EffectWorker.OrchestrationEffectWorkerV2)
        .runOnce()
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      expect(calls).toHaveLength(1);
      yield* Fiber.interrupt(running);
      yield* Deferred.await(interrupted);

      // After teardown a captured handle refuses rather than reaching a closed provider.
      yield* Scope.close(scope, Exit.void);
      const refused = yield* captured().invoke("late").pipe(asSession, Effect.scoped, Effect.flip);
      expect(refused).toMatchObject({ reason: "unavailable" });
      expect(calls).toHaveLength(1);
    }).pipe(Effect.provide(host(openRegistries)), Effect.scoped),
  );

  describe("plans dependencies only from definitions that loaded and match their release", () => {
    const first = "example/provider-a";
    const second = "example/provider-b";
    const consumer = "example/pinned-consumer";
    type Candidate = "valid" | "load-fails" | "wrong-plugin" | "disabled" | "version-2";
    const providerOf = (pluginId: string, candidate: Candidate) => ({
      enabled: candidate !== "disabled",
      release: {
        ...release(pluginId),
        providedServices: [
          {
            localId: "counter",
            token: { ...token(counter), version: candidate === "version-2" ? "2" : "1" },
          },
        ],
      } satisfies FeaturePluginRelease,
    });
    const moduleOf = (pluginId: string, version: string) => ({
      featurePlugin: {
        pluginId,
        releaseId: `${pluginId}-v1`,
        hostApiVersion: FEATURE_PLUGIN_API_VERSION,
        target: "node",
        activate: Effect.succeed([]),
        providedServices: [
          implementFeatureService({
            localId: "counter",
            definition: { ...counter, version },
            acquire: Effect.succeed((text: string) => Effect.succeed(`${text}:${pluginId}`)),
          }),
        ],
      },
    });

    it.effect.each([
      ["one usable provider when the other fails to load", "load-fails", [first, second], second],
      [
        "one usable provider when the other exports another plugin",
        "wrong-plugin",
        [first, second],
        second,
      ],
      ["one usable provider when the other is disabled", "disabled", [first, second], second],
      ["the pinned provider beside another valid candidate", "valid", [second], second],
      ["no provider when two valid candidates are permitted", "valid", [first, second], undefined],
      ["no provider when the other candidate has another version", "version-2", [first], undefined],
    ] as const)("binds %s", ([, candidate, permitted, expected]) =>
      Effect.gen(function* () {
        const loads: string[] = [];
        let activated = false;
        const seen: { binding?: FeatureServiceBinding<string, string, never> } = {};
        // Activation assigns the binding inside the runtime, out of sight of narrowing.
        const bound = () => seen.binding;
        const consumerRelease = {
          ...release(consumer),
          requiredServices: [
            { localId: "counter", token: token(counter), providers: [...permitted] },
          ],
        } satisfies FeaturePluginRelease;
        const consumerModule = {
          featurePlugin: {
            pluginId: consumer,
            releaseId: consumerRelease.releaseId,
            hostApiVersion: consumerRelease.hostApiVersion,
            target: "node",
            activate: Effect.gen(function* () {
              activated = true;
              seen.binding = yield* resolveFeatureService("counter", counter).pipe(Effect.orDie);
              return [];
            }),
          },
        };
        for (const order of [
          [consumer, first, second],
          [second, first, consumer],
        ]) {
          loads.length = 0;
          activated = false;
          delete seen.binding;
          const entries = new Map<string, { enabled: boolean; release: FeaturePluginRelease }>([
            [consumer, { enabled: true, release: consumerRelease }],
            [first, providerOf(first, candidate)],
            [second, providerOf(second, "valid")],
          ]);
          const scope = yield* Scope.fork(yield* Effect.scope);
          const built = yield* Layer.buildWithScope(
            layerFromSelection(
              { format: 1, plugins: order.map((pluginId) => entries.get(pluginId)!) },
              (entry) => {
                loads.push(entry.pluginId);
                if (entry.pluginId === consumer) return Promise.resolve(consumerModule);
                if (entry.pluginId === first && candidate === "load-fails")
                  return Promise.reject(new Error("Remote container unavailable"));
                if (entry.pluginId === first && candidate === "wrong-plugin")
                  return Promise.resolve(moduleOf(second, "1"));
                return Promise.resolve(
                  moduleOf(
                    entry.pluginId,
                    entry.pluginId === first && candidate === "version-2" ? "2" : "1",
                  ),
                );
              },
            ),
            scope,
          );
          const runtime = Context.get(built, FeatureRuntime);
          expect(runtime.catalog.find(({ pluginId }) => pluginId === consumer)?.available).toBe(
            expected !== undefined,
          );
          expect(activated).toBe(expected !== undefined);
          if (expected !== undefined) {
            const binding = bound();
            if (binding?.status !== "bound") throw new Error("Expected a bound service");
            expect(binding.provider.pluginId).toBe(expected);
            expect(
              yield* binding.invoke("hello").pipe(
                Effect.provideService(FeatureServiceInvocation, {
                  scope: { type: "thread", environmentId, projectId, threadId },
                  principal: { sessionId: "session:operate" },
                  pluginId: consumer,
                  consumerPluginId: consumer,
                }),
                Effect.scoped,
              ),
            ).toBe(`hello:${expected}`);
          }
          // Every enabled definition loads before any activation can depend on it.
          expect(loads.toSorted()).toEqual(
            [consumer, first, second]
              .filter((id) => id !== first || candidate !== "disabled")
              .toSorted(),
          );
          yield* Scope.close(scope, Exit.void);
        }
      }).pipe(Effect.provide(host(openRegistries)), Effect.scoped),
    );
  });
});
