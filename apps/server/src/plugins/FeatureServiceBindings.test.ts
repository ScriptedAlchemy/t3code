import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  defineFeatureService,
  FeatureServiceInvocation,
  FeatureServices,
  implementFeatureService,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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

const prepare = Effect.fn("test.prepareService")(function* () {
  const scope = yield* Scope.fork(yield* Effect.scope);
  const activations = new Map<string, ServiceProvider>();
  let admitted = true;
  const callerId = yield* Effect.fiberId;
  let revokeAtJoin = false;
  const implementation = implementFeatureService({
    localId: "lookup",
    definition: defineFeatureService({
      ...token,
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
              principal,
              pluginId: provider,
              consumerPluginId: consumer,
            });
            if (key.startsWith("join")) revokeAtJoin = true;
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
        requiredServices: [{ localId: "read", providers: [provider], token }],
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
      isCurrent: () => admitted && !(revokeAtJoin && Fiber.getCurrent()?.id === callerId),
      bindings: plan.plugins.find((entry) => entry.pluginId === pluginId)!.services,
    });
  const services = bind(consumer);
  expect((yield* Effect.flip(services.resolve("read", token))).reason).toBe("unavailable");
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
  const handle = yield* services.resolve("read", token);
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
  it.effect.each(["revoke", "revoke-error", "join", "join-error"])(
    "withholds %s after access is revoked",
    (key) =>
      Effect.gen(function* () {
        const { refusal } = yield* prepare();
        const rejected = yield* refusal(key);
        expect(rejected.reason).toBe("unavailable");
        expect(rejected.encodedError).toBeUndefined();
      }).pipe(Effect.scoped),
  );
});
