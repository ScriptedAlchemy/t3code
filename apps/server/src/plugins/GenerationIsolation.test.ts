import { assert, it } from "@effect/vitest";
import {
  FeatureGenerationError,
  type FeatureGenerationPolicy,
} from "@t3tools/plugin-api/feature-generation";
import { TextGenerationError } from "@t3tools/contracts";
import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as FeatureProviders from "../textGeneration/FeatureProviders.ts";
import * as GenerationPort from "./GenerationPort.ts";
import {
  claim,
  GENERATOR_ID,
  GenerationIsolationHarness,
  layer,
  layerTransport,
  PROVIDER_CHOICE,
} from "./testing/GenerationIsolation.fixture.ts";

const output = Schema.Struct({ answer: Schema.String });
const prompt = "Summarize only the text in this prompt.";
const policy = { tools: "none", history: "isolated", workspace: "none" } as const;
const request = {
  modelSelection: { instanceId: GENERATOR_ID, model: "local-model" },
  prompt,
  output,
  policy,
};
const providerRequest = { modelSelection: PROVIDER_CHOICE, prompt, output };

const withGeneration = <A, E>(
  use: (
    generation: Effect.Success<ReturnType<GenerationPort.GenerationPort["Service"]["forTask"]>>,
  ) => Effect.Effect<A, E, GenerationIsolationHarness | GenerationPort.GenerationPort>,
  options: Parameters<typeof layer>[0] = {},
  admit: (harness: GenerationIsolationHarness["Service"]) => Effect.Effect<boolean> = () =>
    Effect.succeed(true),
) =>
  Effect.gen(function* () {
    const port = yield* GenerationPort.GenerationPort;
    const harness = yield* GenerationIsolationHarness;
    const generation = yield* port.forTask({
      claim,
      isCurrent: () => true,
      admitted: admit(harness),
    });
    return yield* use(generation);
  }).pipe(Effect.scoped, Effect.provide(layer(options)));

const expectNothingReached = Effect.gen(function* () {
  const harness = yield* GenerationIsolationHarness;
  assert.deepStrictEqual(yield* harness.generatorRuns, []);
  assert.deepStrictEqual(yield* harness.providerRuns, []);
  assert.strictEqual(yield* harness.dispatchCount, 0);
});

it.effect("advertises only isolated generation without tools, workspace or instructions", () =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const capabilities = yield* generation.capabilities(request.modelSelection);
      assert.deepStrictEqual(capabilities.tools, ["none"]);
      assert.deepStrictEqual(capabilities.history, ["isolated"]);
      assert.deepStrictEqual(capabilities.workspace, ["none"]);
      assert.deepStrictEqual(capabilities.userInstructions, ["none"]);
      yield* expectNothingReached;
    }),
  ),
);

it.effect.each<{ readonly name: string; readonly policy: FeatureGenerationPolicy }>([
  { name: "read-only tools", policy: { ...policy, tools: "read-only", workspace: "read-only" } },
  { name: "thread history", policy: { ...policy, history: "thread" } },
  { name: "read-only workspace", policy: { ...policy, workspace: "read-only" } },
  { name: "inherited user instructions", policy: { ...policy, userInstructions: "inherit" } },
])("refuses $name before dispatch", ({ policy }) =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(generation.generate({ ...request, policy }));
      assert.strictEqual(error.code, "unsupported");
      yield* expectNothingReached;
    }),
  ),
);

it.effect("refuses model options in capabilities and generation", () =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const modelSelection = {
        ...request.modelSelection,
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const probed = yield* Effect.flip(generation.capabilities(modelSelection));
      assert.strictEqual(probed.code, "unsupported");
      const generated = yield* Effect.flip(generation.generate({ ...request, modelSelection }));
      assert.strictEqual(generated.code, "unsupported");
      yield* expectNothingReached;
    }),
  ),
);

it.effect.each<{ readonly name: string; readonly extra: Record<string, unknown> }>([
  { name: "workspace files", extra: { workspaceFiles: ["package.json"] } },
  { name: "a working directory", extra: { cwd: "/repository" } },
  { name: "thread messages", extra: { history: [{ role: "user", content: "earlier turn" }] } },
  { name: "tool grants", extra: { tools: ["shell"] } },
  { name: "attachments", extra: { attachments: [{ type: "image", name: "shot.png" }] } },
])("rejects $name smuggled into a generation request", ({ extra }) =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const smuggled = { ...request, ...extra };
      const error = yield* Effect.flip(generation.generate(smuggled));
      assert.strictEqual(error.code, "invalid-input");
      yield* expectNothingReached;
    }),
  ),
);

it.effect("sends the generator only the prompt, model and output budget", () =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const result = yield* generation.generate(request);
      assert.deepStrictEqual(result, { answer: "ok" });

      const harness = yield* GenerationIsolationHarness;
      const runs = yield* harness.generatorRuns;
      assert.strictEqual(runs.length, 1);
      const run = runs[0]!;
      assert.deepStrictEqual(Object.keys(run).toSorted(), [
        "cwd",
        "maxOutputTokens",
        "modelSelection",
        "operation",
        "outputSchema",
        "prompt",
      ]);
      assert.strictEqual(run.cwd, "");
      assert.deepStrictEqual(run.modelSelection, request.modelSelection);
      assert.isTrue(run.prompt.startsWith(`${prompt}\n\nReturn only JSON matching this schema:\n`));
      assert.strictEqual(yield* harness.dispatchCount, 1);
      assert.deepStrictEqual(yield* harness.providerRuns, []);
    }),
  ),
);

it.effect.each<{ readonly name: string; readonly smuggled: Record<string, unknown> }>([
  {
    name: "model options",
    smuggled: {
      ...providerRequest,
      modelSelection: { ...PROVIDER_CHOICE, options: [{ id: "reasoningEffort", value: "high" }] },
    },
  },
  { name: "a generation policy", smuggled: { ...providerRequest, policy } },
  { name: "workspace files", smuggled: { ...providerRequest, workspaceFiles: ["package.json"] } },
  { name: "an output budget", smuggled: { ...providerRequest, maxOutputTokens: 512 } },
])("rejects $name smuggled into a provider request", ({ smuggled }) =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        generation.provider!.generate(smuggled as typeof providerRequest),
      );
      assert.strictEqual(error.code, "invalid-input");
      yield* expectNothingReached;
    }),
  ),
);

it.effect("sends the provider only the claim, model, revision and prompt", () =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const result = yield* generation.provider!.generate(providerRequest);
      assert.deepStrictEqual(result, { answer: "ok" });

      const harness = yield* GenerationIsolationHarness;
      const runs = yield* harness.providerRuns;
      assert.strictEqual(runs.length, 1);
      const run = runs[0]!;
      assert.deepStrictEqual(Object.keys(run).toSorted(), [
        "assertCurrent",
        "beforeDispatch",
        "claim",
        "modelSelection",
        "outputSchema",
        "prompt",
        "revision",
      ]);
      assert.deepStrictEqual(run.modelSelection, {
        instanceId: PROVIDER_CHOICE.instanceId,
        model: PROVIDER_CHOICE.model,
      });
      assert.strictEqual(run.revision, PROVIDER_CHOICE.revision);
      assert.strictEqual(run.claim, claim);
      assert.isTrue(run.prompt.startsWith(`${prompt}\n\nReturn only JSON matching this schema:\n`));
      assert.deepStrictEqual(yield* harness.generatorRuns, []);
    }),
  ),
);

it.effect("a native provider failure never dispatches to a configured HTTP generator", () =>
  withGeneration(
    (generation) =>
      Effect.gen(function* () {
        const harness = yield* GenerationIsolationHarness;
        const error = yield* Effect.flip(generation.provider!.generate(providerRequest));
        assert.strictEqual(error.code, "provider");
        assert.lengthOf(yield* harness.providerRuns, 1);
        assert.deepEqual(yield* harness.generatorRuns, []);
      }),
    {
      providerError: new TextGenerationError({
        operation: "generateFeature",
        detail: "Fake provider unavailable",
      }),
    },
  ),
);

it.effect("revocation after the durable claim blocks HTTP dispatch and retry", () =>
  withGeneration(
    (generation) =>
      Effect.gen(function* () {
        const harness = yield* GenerationIsolationHarness;
        const refused = yield* Effect.flip(generation.generate(request));
        assert.strictEqual(refused.code, "stale");
        assert.strictEqual(yield* harness.dispatchCount, 1);
        assert.deepEqual(yield* harness.generatorRuns, []);
        const port = yield* GenerationPort.GenerationPort;
        const reclaimed = yield* port.forTask({
          claim: { ...claim, attempt: 2 },
          isCurrent: () => true,
          admitted: Effect.succeed(true),
        });
        const replay = yield* Effect.flip(reclaimed.generate(request));
        assert.strictEqual(replay.code, "dispatch-already-claimed");
        assert.deepEqual(yield* harness.generatorRuns, []);
      }).pipe(Effect.scoped),
    {},
    ({ dispatchCount }) => Effect.map(dispatchCount, (count) => count === 0),
  ),
);

it.effect("does not release a late response after consent is revoked", () =>
  Effect.gen(function* () {
    const allowed = yield* Ref.make(true);
    yield* withGeneration(
      (generation) =>
        Effect.gen(function* () {
          const harness = yield* GenerationIsolationHarness;
          const refused = yield* Effect.flip(generation.generate(request));
          assert.strictEqual(refused.code, "stale");
          assert.lengthOf(yield* harness.generatorRuns, 1);
          assert.strictEqual(yield* harness.dispatchCount, 1);
        }),
      { onGenerator: Ref.set(allowed, false) },
      () => Ref.get(allowed),
    );
  }),
);

const bindTransport = Effect.fn("test.bindTransport")(function* (
  sourcesCurrent = Effect.succeed(true),
) {
  const port = yield* GenerationPort.GenerationPort;
  const providers = yield* FeatureProviders.FeatureProviders;
  const generation = yield* port.forTask({
    claim,
    isCurrent: () => true,
    admitted: Effect.succeed(true),
    sourcesCurrent: () => sourcesCurrent,
  });
  return { generation, rows: providers.listDispatches(claim.taskId, claim.commandId) };
});

it.effect.each(["native", "configured"] as const)(
  "%s rechecks evidence only after reservation and transport setup, without exposing host services",
  (route) => {
    const events: string[] = [];
    const transport = layerTransport({
      native: ({ beforeDispatch }) =>
        Effect.gen(function* () {
          events.push("setup");
          yield* beforeDispatch;
          events.push("sent");
          return { answer: "unexpected" };
        }),
      http: Effect.sync(() => {
        events.push("sent");
        return Response.json({});
      }),
    });
    return Effect.gen(function* () {
      const { generation, rows } = yield* bindTransport();
      const { withDispatchAdmission } = generation;
      const originalReporter = yield* ReportUsage;
      const stale = new FeatureGenerationError({ code: "stale", retryable: false });
      const check = Effect.gen(function* () {
        assert.strictEqual((yield* rows)[0]?.outcome, "unknown");
        assert.isTrue(Option.isNone(yield* Effect.serviceOption(HttpClient.HttpClient)));
        assert.strictEqual(yield* ReportUsage, originalReporter);
        events.push("checked");
        return yield* stale;
      });
      const outcome = yield* withDispatchAdmission(
        check,
        Effect.gen(function* () {
          const [modelSelection] = yield* generation.provider!.models;
          yield* generation.capabilities(request.modelSelection);
          assert.isEmpty(events);
          if (route === "configured") return yield* generation.generate(request);
          assert.isDefined(modelSelection);
          return yield* generation.provider!.generate({ ...providerRequest, modelSelection });
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(outcome.code, "stale");
      assert.isFalse(outcome.retryable);
      assert.deepEqual(events, route === "native" ? ["setup", "checked"] : ["checked"]);
      assert.strictEqual((yield* rows)[0]?.usage_json, null);
      assert.strictEqual(
        (yield* Effect.flip(generation.generate(request))).code,
        "dispatch-already-claimed",
      );
    }).pipe(Effect.scoped, Effect.provide(transport));
  },
);

it.effect.each(["account", "domain"] as const)(
  "blocks a native send when the %s changes during evidence revalidation",
  (changed) => {
    let current = true;
    const transport = layerTransport({
      account: Effect.sync(() =>
        changed === "account" && !current ? "new@example.invalid" : "old@example.invalid",
      ),
      native: ({ beforeDispatch }) =>
        beforeDispatch.pipe(Effect.andThen(Effect.die("Unexpected send"))),
    });
    return Effect.gen(function* () {
      const { generation } = yield* bindTransport(
        Effect.sync(() => changed !== "domain" || current),
      );
      const [modelSelection] = yield* generation.provider!.models;
      assert.isDefined(modelSelection);
      const failure = yield* generation
        .withDispatchAdmission(
          Effect.sync(() => {
            current = false;
          }),
          generation.provider!.generate({ ...providerRequest, modelSelection }),
        )
        .pipe(Effect.flip);
      assert.strictEqual(failure.code, "stale");
      assert.isFalse(current);
    }).pipe(Effect.scoped, Effect.provide(transport));
  },
);

it.effect("an interrupted native send retains partial usage and blocks a configured retry", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const usage = {
      usageScope: "main_agent",
      usageStatus: "partial",
      inputTokens: 11,
      hasSubagents: false,
    } as const;
    const transport = layerTransport({
      native: ({ beforeDispatch }) =>
        Effect.gen(function* () {
          yield* beforeDispatch;
          const report = yield* ReportUsage;
          yield* report(usage);
          yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
    });
    yield* Effect.gen(function* () {
      const { generation, rows } = yield* bindTransport();
      const [modelSelection] = yield* generation.provider!.models;
      assert.isDefined(modelSelection);
      const pending = yield* Effect.forkChild(
        generation.withDispatchAdmission(
          Effect.void,
          generation.provider!.generate({ ...providerRequest, modelSelection }),
        ),
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(pending);
      const [row] = yield* rows;
      assert.strictEqual(row?.outcome, "interrupted");
      assert.deepEqual(row?.usage_json, usage);
      assert.strictEqual(
        (yield* Effect.flip(generation.generate(request))).code,
        "dispatch-already-claimed",
      );
    }).pipe(Effect.scoped, Effect.provide(transport));
  }),
);

it.effect(
  "a deadline interrupts pending evidence checks without sending or releasing the claim",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const { generation, rows } = yield* bindTransport();
      const pending = yield* Effect.forkChild(
        generation
          .withDispatchAdmission(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            generation.generate({ ...request, timeoutMs: 100 }),
          )
          .pipe(Effect.flip),
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust(100);
      assert.strictEqual((yield* Fiber.join(pending)).code, "deadline");
      assert.strictEqual((yield* rows)[0]?.outcome, "interrupted");
      assert.strictEqual(
        (yield* Effect.flip(generation.generate(request))).code,
        "dispatch-already-claimed",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTransport({}))),
);

it.effect.each([
  {
    kind: "openaiCompatible",
    body: {
      usage: {
        prompt_tokens: 15,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 4 },
      },
      choices: [{ message: { content: '{"answer":"ok"}' } }],
    },
    counts: { usageStatus: "complete", inputTokens: 15, outputTokens: 5, cachedInputTokens: 4 },
  },
  {
    kind: "anthropic",
    body: {
      usage: { input_tokens: 11, cache_read_input_tokens: 4 },
      content: [{ type: "text", text: '{"answer":"ok"}' }],
    },
    counts: { usageStatus: "partial", inputTokens: 15, cachedInputTokens: 4 },
  },
] as const)(
  "records reported $kind usage on the selected configured route",
  ({ kind, body, counts }) =>
    Effect.gen(function* () {
      const { generation, rows } = yield* bindTransport();
      const answer = yield* generation.withDispatchAdmission(
        Effect.void,
        generation.generate(request),
      );
      assert.deepEqual(answer, { answer: "ok" });
      const [row] = yield* rows;
      assert.strictEqual(row?.outcome, "returned");
      assert.strictEqual(row?.route_revision, "configured-http");
      assert.deepEqual(row?.usage_json, {
        usageScope: "main_agent",
        hasSubagents: false,
        ...counts,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(layerTransport({ kind, http: Effect.sync(() => Response.json(body)) })),
    ),
);

it.effect("does not classify a lost HTTP response as model output or allow replay", () =>
  Effect.gen(function* () {
    const { generation, rows } = yield* bindTransport();
    const error = yield* generation
      .withDispatchAdmission(Effect.void, generation.generate(request))
      .pipe(Effect.flip);
    assert.strictEqual(error.code, "provider");
    assert.isFalse(error.retryable);
    assert.strictEqual((yield* rows)[0]?.usage_json, null);
    assert.strictEqual(
      (yield* Effect.flip(generation.generate(request))).code,
      "dispatch-already-claimed",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(layerTransport({ http: Effect.sync(() => new Response('{"choices":[')) })),
  ),
);

it.effect("withholds a paid reply after domain opt-out and keeps its reported usage", () => {
  let current = true;
  const transport = layerTransport({
    http: Effect.sync(() => {
      current = false;
      return Response.json({
        choices: [{ message: { content: '{"answer":"late"}' } }],
        usage: { prompt_tokens: 9, completion_tokens: 3 },
      });
    }),
  });
  return Effect.gen(function* () {
    const { generation, rows } = yield* bindTransport(Effect.sync(() => current));
    const error = yield* generation
      .withDispatchAdmission(Effect.void, generation.generate(request))
      .pipe(Effect.flip);
    assert.strictEqual(error.code, "stale");
    const [row] = yield* rows;
    assert.strictEqual(row?.outcome, "returned");
    assert.strictEqual(row?.usage_json?.outputTokens, 3);
  }).pipe(Effect.scoped, Effect.provide(transport));
});

it.effect("refuses a configured endpoint changed while checking citations", () =>
  Effect.gen(function* () {
    const { generation, rows } = yield* bindTransport();
    const settings = yield* ServerSettings.ServerSettingsService;
    const change = settings
      .updateSettings({
        textGenerators: {
          [GENERATOR_ID]: {
            kind: "openaiCompatible",
            baseUrl: "https://changed.invalid/v1",
            enabled: true,
            apiKey: "",
          },
        },
      })
      .pipe(Effect.orDie, Effect.asVoid);
    const failure = yield* generation
      .withDispatchAdmission(change, generation.generate(request))
      .pipe(Effect.flip);
    assert.isFalse(failure.retryable);
    assert.strictEqual((yield* rows)[0]?.outcome, "failed");
  }).pipe(Effect.scoped, Effect.provide(layerTransport({}))),
);
