import { assert, it } from "@effect/vitest";
import type { FeatureGenerationPolicy } from "@t3tools/plugin-api/feature-generation";
import { TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as GenerationPort from "./GenerationPort.ts";
import {
  claim,
  GENERATOR_ID,
  GenerationIsolationHarness,
  layer,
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
