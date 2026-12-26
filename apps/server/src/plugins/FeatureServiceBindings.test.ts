import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  defineFeatureService,
  FeatureServiceInvocation,
  FeatureServices,
  implementFeatureService,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as FeaturePlanners from "./FeaturePlanners.ts";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  ProjectStorageObservation,
  unavailableProjectStorage,
} from "./FeatureProjectStorageStore.ts";
import {
  acquireFeatureServices,
  bindFeatureServices,
  type ServiceProvider,
} from "./FeatureServiceBindings.ts";

const environmentId = EnvironmentId.make("env:service");
const projectId = ProjectId.make("project:service");
const provider = "example/provider";
const consumer = "example/consumer";
const token = { id: "example/lookup", version: "1", target: "node", scope: "project" } as const;
const principal = { sessionId: "reader" };
const privateCaller = Context.Service<string>("test/private-caller");
const invokeAsConsumer = Effect.provideService(FeatureServiceInvocation, {
  pluginId: consumer,
  consumerPluginId: consumer,
  principal,
  scope: { type: "thread", threadId: ThreadId.make("thread:service"), environmentId, projectId },
});

const prepare = Effect.fn("test.prepareService")(function* (planner = false) {
  const serviceToken = planner ? { ...token, id: "t3/conversation-summary-retrieval" } : token;
  const scope = yield* Scope.fork(yield* Effect.scope);
  const activations = new Map<string, ServiceProvider>();
  let admitted = true;
  const implementation = implementFeatureService({
    localId: "lookup",
    definition: defineFeatureService({
      ...serviceToken,
      input: Schema.String,
      output: Schema.String,
      error: Schema.String,
    }),
    acquire: Effect.serviceOption(privateCaller).pipe(
      Effect.map(
        (ambient) => (key: string) =>
          Effect.gen(function* () {
            if (key === "isolation") {
              const caller = yield* Effect.serviceOption(privateCaller);
              const observer = yield* Effect.serviceOption(ProjectStorageObservation);
              return [ambient._tag, caller._tag, observer._tag].join("/");
            }
            const invocation = yield* FeatureServiceInvocation;
            expect(invocation).toEqual({
              scope: { type: "project", environmentId, projectId },
              principal: planner ? { sessionId: "t3/host-planning" } : principal,
              pluginId: provider,
              consumerPluginId: planner ? "t3/host-planning" : consumer,
            });
            if (key.startsWith("revoke")) {
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  admitted = false;
                }),
              );
            }
            if (key.endsWith("error")) return yield* Effect.fail("private failure");
            return "private result";
          }),
      ),
    ),
  });
  const plan = planFeatureDependencies(
    [
      {
        pluginId: consumer,
        requiredServices: [{ localId: "read", providers: [provider], token: serviceToken }],
      },
      { pluginId: provider, providedServices: [implementation] },
    ],
    new Set([consumer, provider]),
  );
  expect(plan.order).toEqual([provider, consumer]);
  const bind = (pluginId: string) =>
    bindFeatureServices({
      pluginId,
      environmentId,
      activations,
      isCurrent: () => admitted,
      bindings: plan.plugins.find((entry) => entry.pluginId === pluginId)!.services,
    });
  const services = bind(consumer);
  expect((yield* Effect.flip(services.resolve("read", serviceToken))).reason).toBe("unavailable");
  const acquired = yield* acquireFeatureServices({
    plugin: {
      pluginId: provider,
      releaseId: "v1",
      hostApiVersion: "1",
      target: "node",
      providedServices: [implementation],
      activate: Effect.succeed([]),
    },
    state: {
      get snapshot(): never {
        throw new Error("stateless");
      },
    },
    scope,
    bindings: bind(provider),
    projectStorage: unavailableProjectStorage,
  });
  activations.set(provider, { releaseId: "v1", scope, ...acquired });
  const handle = yield* services.resolve("read", serviceToken);
  if (handle.status !== "bound") return yield* Effect.die("Missing declared service");
  const invoke = (key: string) => handle.invoke(key).pipe(invokeAsConsumer);
  return {
    scope,
    activations,
    services,
    invoke,
    refusal: (key: string) => invoke(key).pipe(Effect.asVoid, Effect.flip),
  };
});

describe("Node feature services", () => {
  it.effect("forwards storage observation without leaking the caller to a provider", () =>
    Effect.gen(function* () {
      const { invoke } = yield* prepare();
      expect(yield* invoke("isolation")).toBe("None/None/Some");
    }).pipe(
      Effect.provideService(privateCaller, "private"),
      Effect.provideService(ProjectStorageObservation, { record: () => undefined }),
      Effect.scoped,
    ),
  );
  it.effect("narrows the caller to the declared scope and refuses old handles after close", () =>
    Effect.gen(function* () {
      const { scope, invoke, refusal } = yield* prepare();
      expect(yield* invoke("read")).toBe("private result");
      const reported = yield* refusal("error");
      expect(reported).toMatchObject({ reason: "provider-error", encodedError: "private failure" });
      yield* Scope.close(scope, Exit.void);
      expect((yield* refusal("read")).reason).toBe("unavailable");
    }).pipe(Effect.scoped),
  );
  it.effect("refuses provider output that the consumer's own codec cannot decode", () =>
    Effect.gen(function* () {
      const { services } = yield* prepare();
      const read = Effect.fn("test.readAs")(function* <Output>(
        output: Schema.Codec<Output, unknown>,
      ) {
        const binding = yield* resolveFeatureService(
          "read",
          defineFeatureService({ ...token, input: Schema.String, output, error: Schema.String }),
        ).pipe(Effect.provideService(FeatureServices, services));
        if (binding.status !== "bound") return yield* Effect.die("Missing declared service");
        return yield* binding.invoke("read").pipe(invokeAsConsumer);
      });
      expect(yield* read(Schema.String)).toBe("private result");
      expect(yield* Effect.flip(read(Schema.Struct({ text: Schema.String })))).toMatchObject({
        reason: "invalid-output",
      });
    }).pipe(Effect.scoped),
  );
  it.effect.each(["revoke", "revoke-error"])("withholds %s after cleanup revokes access", (key) =>
    Effect.gen(function* () {
      const { refusal } = yield* prepare();
      const rejected = yield* refusal(key);
      expect(rejected.reason).toBe("unavailable");
      expect(rejected.encodedError).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});

it.effect(
  "resolves a late planner and rejects failures, revoked providers and withdrawn publications",
  () =>
    Effect.gen(function* () {
      const planners = yield* FeaturePlanners.FeaturePlanners;
      const selected = yield* FeaturePlanners.selected(provider);
      const invoke = (input: string) =>
        selected!({ id: "t3/conversation-summary-retrieval", projectId, input });
      const refusal = (input: string) => invoke(input).pipe(Effect.asVoid, Effect.flip);
      expect((yield* refusal("read")).reason).toBe("unavailable");
      const { scope, activations } = yield* prepare(true);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* planners.publish({ environmentId, activations });
          expect(yield* invoke("read")).toBe("private result");
          expect((yield* refusal("error")).reason).toBe("provider-error");
          const target = {
            id: "t3/conversation-summary-plan",
            projectId,
            threadId: ThreadId.make("thread:planner"),
          } as const;
          const bind = (yield* FeaturePlanners.selectedBinding(provider))!;
          expect(yield* bind(target)).toBeUndefined();
          const active = activations.get(provider)!;
          const { definition, handle } = active.services.get("lookup")!;
          activations.set("example/newer", {
            ...active,
            services: new Map([
              ["search", { definition: { ...definition, id: target.id, version: "2" }, handle }],
            ]),
          });
          const newer = (yield* FeaturePlanners.selectedBinding("example/newer"))!;
          expect((yield* Effect.flip(newer(target))).reason).toBe("incompatible");
        }),
      );
      expect((yield* refusal("read")).reason).toBe("unavailable");
      yield* planners.publish({ environmentId, activations });
      yield* Scope.close(scope, Exit.void);
      expect((yield* refusal("read")).reason).toBe("unavailable");
    }).pipe(Effect.provide(FeaturePlanners.layer), Effect.scoped),
);
