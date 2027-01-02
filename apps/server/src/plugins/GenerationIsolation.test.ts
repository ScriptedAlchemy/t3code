import { assert, it } from "effect-rstest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  FeatureGeneration,
  FeatureGenerationError,
  type FeatureGenerationPolicy,
} from "@t3tools/plugin-api/feature-generation";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { CursorDriver } from "@t3tools/provider-cursor/server";
import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import * as CursorSdk from "@t3tools/provider-cursor/server/CursorSdk";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import {
  makeRun,
  makeThread,
  runEvent,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FeatureProviders from "../textGeneration/FeatureProviders.ts";
import { usageToday } from "../textGeneration/FeatureProviderDispatches.ts";
import { makeScratchLedgerDatabase } from "../textGeneration/testing/FeatureDispatchLedger.fixture.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import { FeatureProjectRepositoryError } from "./FeatureProjectRepositories.ts";
import * as GenerationPort from "./GenerationPort.ts";
import { readGenerationModels } from "./FeatureGenerationModels.ts";
import {
  claim,
  GENERATOR_ID,
  GenerationIsolationHarness,
  layer,
  layerTransport,
  PROVIDER_CHOICE,
  sourceThread,
} from "./testing/GenerationIsolation.fixture.ts";

const output = Schema.Struct({ answer: Schema.String });
const prompt = "Summarize only the text in this prompt.";
const policy: FeatureGenerationPolicy = { tools: "none", history: "isolated", workspace: "none" };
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

it.effect("advertises host-supplied context, and saved instructions only where they exist", () =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const capabilities = yield* generation.capabilities(request.modelSelection);
      assert.deepStrictEqual(capabilities.tools, ["none", "read-only"]);
      assert.deepStrictEqual(capabilities.history, ["isolated", "thread"]);
      assert.deepStrictEqual(capabilities.workspace, ["none", "read-only"]);
      assert.deepStrictEqual(capabilities.userInstructions, ["none"]);
      yield* expectNothingReached;
    }),
  ),
);

it.effect("lets a request wait as long as its task may run, and no longer", () =>
  Effect.gen(function* () {
    const port = yield* GenerationPort.GenerationPort;
    const bind = (task?: NonNullable<Parameters<typeof port.forTask>[0]["task"]>) =>
      port.forTask({
        claim,
        isCurrent: () => true,
        admitted: Effect.succeed(true),
        ...(task && { task }),
      });
    const refused = (generation: Effect.Success<ReturnType<typeof bind>>, timeoutMs: number) =>
      Effect.all([
        Effect.flip(generation.generate({ ...request, timeoutMs })),
        Effect.flip(generation.provider!.generate({ ...providerRequest, timeoutMs })),
      ]).pipe(Effect.map((errors) => errors.map((error) => error.code)));
    const both = ["invalid-input", "invalid-input"];

    // A task that says nothing of its timing, and one of 30 seconds or less, is as it always was.
    for (const task of [
      undefined,
      { lane: "maintenance", timeoutMs: 10_000 } as const,
      { resourceClass: "generation", lane: "maintenance", timeoutMs: 30_000 } as const,
      // A turn task holds its thread, so it gets no longer whatever it declares.
      { resourceClass: "generation", lane: "turn", timeoutMs: 600_000 } as const,
    ]) {
      const generation = yield* bind(task);
      const capabilities = yield* generation.capabilities(request.modelSelection);
      assert.strictEqual(capabilities.maxTimeoutMs, 30_000);
      assert.deepStrictEqual(yield* refused(generation, 30_001), both);
    }

    const long = yield* bind({
      resourceClass: "generation",
      lane: "maintenance",
      timeoutMs: 600_000,
    });
    // A configured generator's driver answers within two minutes; a provider may take the task's ten.
    assert.strictEqual((yield* long.capabilities(request.modelSelection)).maxTimeoutMs, 120_000);
    assert.strictEqual(
      (yield* Effect.flip(long.generate({ ...request, timeoutMs: 120_001 }))).code,
      "invalid-input",
    );
    assert.deepStrictEqual(yield* refused(long, 600_001), both);
    const minute = yield* bind({
      resourceClass: "generation",
      lane: "maintenance",
      timeoutMs: 60_000,
    });
    assert.strictEqual((yield* minute.capabilities(request.modelSelection)).maxTimeoutMs, 60_000);
    assert.deepStrictEqual(yield* refused(minute, 60_001), both);
    yield* expectNothingReached;
  }).pipe(Effect.scoped, Effect.provide(layer({}))),
);

it.effect.each<{
  readonly name: string;
  readonly change: Partial<typeof request> & Record<string, unknown>;
  readonly code: FeatureGenerationError["code"];
}>([
  {
    name: "read-only tools without workspace access",
    change: { policy: { ...policy, tools: "read-only" } },
    code: "unsupported",
  },
  {
    name: "inherited instructions when none are saved",
    change: { policy: { ...policy, userInstructions: "inherit" } },
    code: "unsupported",
  },
  {
    name: "workspace access without files",
    change: { policy: { ...policy, workspace: "read-only" } },
    code: "invalid-input",
  },
  {
    name: "more than four workspace files",
    change: {
      policy: { ...policy, workspace: "read-only" },
      workspaceFiles: ["a", "b", "c", "d", "e"],
    },
    code: "invalid-input",
  },
])("refuses $name before dispatch", ({ change, code }) =>
  withGeneration((generation) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(generation.generate({ ...request, ...change }));
      assert.strictEqual(error.code, code);
      yield* expectNothingReached;
    }),
  ),
);

const threadMessages = [
  { type: "user_message", text: "first question", context: { private: true } },
  { type: "assistant_message", text: "draft", streaming: true },
  { type: "reasoning", text: "private reasoning", streaming: false },
  { type: "user_message", text: "deduplicated body", textOmitted: true },
  { type: "assistant_message", text: "final answer", streaming: false },
] as const;
const withHistory = { ...request, policy: { ...policy, history: "thread" as const } };

it.effect("sends only completed message text from the claimed thread, oldest first", () =>
  withGeneration(
    (generation) =>
      Effect.gen(function* () {
        yield* generation.generate(withHistory);
        const harness = yield* GenerationIsolationHarness;
        const [run] = yield* harness.generatorRuns;
        assert.match(
          run!.prompt,
          /\{"role":"user","text":"first question"\}\n\{"role":"assistant","text":"final answer"\}$/,
        );
        assert.notMatch(run!.prompt, /draft|private|deduplicated/);
      }),
    { source: { messages: () => threadMessages } },
  ),
);

it.effect("leaves a prompt cut by a restart out of a plugin's generation", () =>
  withGeneration(
    (generation) =>
      Effect.gen(function* () {
        yield* generation.generate(withHistory);
        const [run] = yield* (yield* GenerationIsolationHarness).generatorRuns;
        assert.include(run!.prompt, "kept answer");
        assert.notInclude(run!.prompt, "PUBLISH_EXACTLY_ONCE");
      }),
    {
      source: {
        messages: () => [
          { type: "user_message", text: "PUBLISH_EXACTLY_ONCE", restartCut: true } as const,
          { type: "assistant_message", text: "kept answer", streaming: false } as const,
        ],
      },
    },
  ),
);

it.effect("refuses thread history once the thread leaves the claimed project", () =>
  withGeneration(
    (generation) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(generation.generate(withHistory));
        assert.strictEqual(error.code, "stale");
        yield* expectNothingReached;
      }),
    {
      source: {
        thread: () => ({ ...sourceThread, projectId: ProjectId.make("another-project") }),
      },
    },
  ),
);

it.effect("withholds thread history that changed after it was read", () => {
  let updatedAt = sourceThread.updatedAt;
  return withGeneration(
    (generation) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(generation.generate(withHistory));
        assert.strictEqual(error.code, "stale");
        const harness = yield* GenerationIsolationHarness;
        assert.deepStrictEqual(yield* harness.generatorRuns, []);
      }),
    {
      source: {
        thread: () => ({ ...sourceThread, updatedAt }),
        messages: () => {
          updatedAt = DateTime.makeUnsafe(1);
          return threadMessages;
        },
      },
    },
  );
});

const objectId = "a".repeat(40);
const workspace = { ...policy, workspace: "read-only" as const };
const readsWorkspace = (cwds: string[]) => ({
  thread: () => ({ ...sourceThread, worktreePath: "/claimed-worktree" }),
  git: (input: { readonly cwd: string; readonly args: ReadonlyArray<string> }) => {
    cwds.push(input.cwd);
    const stdout = input.args.includes("rev-parse")
      ? objectId
      : input.args.includes("ls-tree")
        ? `100644 blob ${objectId}\t${input.args.at(-1)}`
        : "committed text";
    return Effect.succeed({
      stdout,
      stderr: "",
      exitCode: 0 as VcsProcess.VcsProcessOutput["exitCode"],
      stdoutTruncated: false,
      stderrTruncated: false,
    });
  },
});

it.effect("reads declared files from the task's worktree and sends only their text", () => {
  const cwds: string[] = [];
  return withGeneration(
    (generation) =>
      Effect.gen(function* () {
        yield* generation.generate({ ...request, policy: workspace, workspaceFiles: ["a.md"] });
        const harness = yield* GenerationIsolationHarness;
        const [run] = yield* harness.generatorRuns;
        assert.include(run!.prompt, '{"path":"a.md","text":"committed text"}');
        assert.notInclude(run!.prompt, "/claimed-worktree");
        assert.strictEqual(run!.cwd, "");
        assert.isNotEmpty(cwds);
        assert.isTrue(cwds.every((cwd) => cwd === "/claimed-worktree"));
      }),
    { source: readsWorkspace(cwds) },
  );
});

it.effect("lets read-only tools pick a subset of declared files within one token budget", () => {
  const cwds: string[] = [];
  return withGeneration(
    (generation) =>
      Effect.gen(function* () {
        yield* generation.generate({
          ...request,
          policy: { ...workspace, tools: "read-only" },
          workspaceFiles: ["a.md", "b.md"],
          maxOutputTokens: 1_000,
        });
        const harness = yield* GenerationIsolationHarness;
        const [selection, answer] = yield* harness.generatorRuns;
        assert.include(selection!.prompt, '["a.md","b.md"]');
        assert.notInclude(selection!.prompt, "committed text");
        assert.strictEqual(selection!.maxOutputTokens! + answer!.maxOutputTokens!, 1_000);
        assert.include(answer!.prompt, '{"path":"b.md"');
        assert.notInclude(answer!.prompt, '{"path":"a.md"');
        assert.strictEqual(yield* harness.dispatchCount, 2);
      }),
    {
      source: readsWorkspace(cwds),
      reply: ({ prompt }) =>
        prompt.includes("readWorkspaceFiles") ? { readWorkspaceFiles: [1] } : { answer: "ok" },
    },
  );
});

it.effect("refuses a tool selection outside the declared files without reading any", () => {
  const cwds: string[] = [];
  return withGeneration(
    (generation) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          generation.generate({
            ...request,
            policy: { ...workspace, tools: "read-only" },
            workspaceFiles: ["a.md"],
          }),
        );
        assert.strictEqual(error.code, "invalid-output");
        assert.deepStrictEqual(cwds, []);
      }),
    { source: readsWorkspace(cwds), reply: () => ({ readWorkspaceFiles: [2] }) },
  );
});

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
        "isDispatchCurrent",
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
        "isCurrent",
        "modelSelection",
        "outputSchema",
        "prompt",
        "revision",
        "stillAllowed",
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

it.effect.each(["admission", "files", "dispatch", "delivery"] as const)(
  "stops workspace generation on a stale grant at %s",
  (phase) => {
    const cwds: string[] = [];
    return Effect.gen(function* () {
      const harness = yield* GenerationIsolationHarness;
      const port = yield* GenerationPort.GenerationPort;
      let captured = false;
      const stale = () => Effect.fail(new FeatureProjectRepositoryError({ reason: "unavailable" }));
      const generation = yield* port.forTask({
        claim,
        isCurrent: () => true,
        admitted: Effect.succeed(true),
        workspaceAccess: (id, folder) =>
          Effect.gen(function* () {
            assert.deepEqual([id, folder], [claim.scope.projectId, "/claimed-worktree"]);
            assert.isEmpty(cwds);
            captured = true;
            if (phase === "admission") return yield* stale();
            return {
              checkout: { root: "/claimed-worktree", gitDirectory: "/claimed-worktree/.git" },
              verify: Effect.gen(function* () {
                const sent = (yield* harness.generatorRuns).length;
                const reserved = yield* harness.dispatchCount;
                if (
                  (phase === "files" && cwds.length > 0 && !reserved) ||
                  (phase === "dispatch" && reserved && !sent) ||
                  (phase === "delivery" && sent)
                )
                  return yield* stale();
              }),
            };
          }),
      });
      const result = yield* generation
        .generate({ ...request, policy: workspace, workspaceFiles: ["a.md"] })
        .pipe(Effect.result);
      assert.isTrue(captured);
      assert.strictEqual(cwds.length > 0, phase !== "admission");
      assert.strictEqual(
        yield* harness.dispatchCount,
        phase === "admission" || phase === "files" ? 0 : 1,
      );
      assert.lengthOf(yield* harness.generatorRuns, phase === "delivery" ? 1 : 0);
      assert(result._tag === "Failure");
      assert.strictEqual(result.failure.code, "stale");
    }).pipe(Effect.scoped, Effect.provide(layer({ source: readsWorkspace(cwds) })));
  },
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
  sourcesChanged?: Deferred.Deferred<void>,
) {
  const port = yield* GenerationPort.GenerationPort;
  const providers = yield* FeatureProviders.FeatureProviders;
  const generation = yield* port.forTask({
    claim,
    isCurrent: () => true,
    admitted: Effect.succeed(true),
    sourcesCurrent: () => sourcesCurrent,
    ...(sourcesChanged && { sourcesChanged }),
  });
  return { generation, rows: providers.listDispatches(claim.taskId, claim.commandId) };
});

it.effect.each([
  { stop: "source change", phase: "native discovery" },
  { stop: "source change", phase: "native admission" },
  { stop: "source change", phase: "configured admission" },
  { stop: "scope closure", phase: "native discovery" },
] as const)("$stop interrupts suspended $phase", ({ stop, phase }) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const changed = yield* Deferred.make<void>();
    const cleaned = yield* Deferred.make<void>();
    const block = Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.ensuring(Deferred.succeed(cleaned, undefined)),
    );
    yield* Effect.gen(function* () {
      const port = yield* GenerationPort.GenerationPort;
      const scope = yield* Scope.fork(yield* Effect.scope);
      const generation = yield* port
        .forTask({
          claim,
          isCurrent: () => true,
          admitted: phase === "native discovery" ? Effect.succeed(true) : block,
          sourcesChanged: changed,
        })
        .pipe(Scope.provide(scope));
      const lookup =
        phase === "configured admission"
          ? Effect.asVoid(generation.capabilities(request.modelSelection))
          : Effect.asVoid(generation.provider!.models);
      const pending = yield* Effect.forkChild(Effect.flip(lookup));
      yield* Deferred.await(entered);
      if (stop === "scope closure") yield* Scope.close(scope, Exit.void);
      else yield* Deferred.succeed(changed, undefined);
      assert.include(yield* Fiber.join(pending), { code: "stale", retryable: false });
      assert.isTrue(Deferred.isDoneUnsafe(cleaned));
    }).pipe(Effect.scoped, Effect.provide(layerTransport({ account: block })));
  }),
);

it.effect.each(["native", "configured"] as const)(
  "%s withholds a lookup replaced during the task check",
  (route) => {
    let changed = false;
    return Effect.gen(function* () {
      const port = yield* GenerationPort.GenerationPort;
      let checks = 0;
      const generation = yield* port.forTask({
        claim,
        isCurrent: () => true,
        admitted: Effect.sync(() => {
          if (++checks === 2) changed = true;
          return true;
        }),
      });
      const failure =
        route === "native"
          ? yield* Effect.flip(generation.provider!.models)
          : yield* Effect.flip(generation.capabilities(request.modelSelection));
      assert.strictEqual(failure.code, "stale");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerTransport({
          account: Effect.sync(() => (changed ? "other@example.invalid" : "first@example.invalid")),
          onSettingsRead: (snapshot) => (changed ? { ...snapshot, textGenerators: {} } : snapshot),
        }),
      ),
    );
  },
);

it.effect.each([
  { route: "native", change: "replacement" },
  { route: "native", change: "account" },
  { route: "configured", change: "replacement" },
  { route: "native", change: "withdrawal" },
  { route: "configured", change: "withdrawal" },
] as const)("$route withholds a lookup on $change during final validation", ({ route, change }) => {
  let validated = false;
  let replaced = false;
  let reads = 0;
  return Effect.gen(function* () {
    const port = yield* GenerationPort.GenerationPort;
    const generation = yield* port.forTask({
      claim,
      isCurrent: () => {
        if (validated && change !== "withdrawal") replaced = true;
        return true;
      },
      admitted: Effect.sync(() => !validated || change !== "withdrawal"),
    });
    const failure =
      route === "native"
        ? yield* Effect.flip(generation.provider!.models)
        : yield* Effect.flip(generation.capabilities(request.modelSelection));
    assert.isTrue(validated);
    assert.strictEqual(replaced, change !== "withdrawal");
    assert.strictEqual(failure.code, "stale");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerTransport({
        replaced: () => replaced && change === "replacement",
        account: () =>
          replaced && change === "account" ? "other@example.invalid" : "first@example.invalid",
        onSettingsRead: (snapshot) => {
          // Each native discovery reads settings before and after probing the instance.
          if (++reads === (route === "native" ? 4 : 2)) validated = true;
          return replaced ? { ...snapshot, textGenerators: {} } : snapshot;
        },
      }),
    ),
  );
});

it.effect.each(["local", "inherited", "side-chat parent", "unrelated"] as const)(
  "checks %s history at HTTP dispatch when a message changes within one millisecond",
  (source) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId, projectId } = claim.scope;
      const sourceId = source === "local" ? threadId : ThreadId.make("generation-source-thread");
      const sideChat = source === "side-chat parent";
      const now = DateTime.makeUnsafe(3_000);
      const runId = RunId.make("generation-run");
      const run = makeRun(sourceId, runId, now, { status: "completed" });
      const item = {
        id: TurnItemId.make("generation-answer"),
        type: "assistant_message",
        threadId: sourceId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        messageId: MessageId.make("generation-answer"),
        text: "draft reply",
        streaming: true,
      } as const;
      yield* sink.write({
        events: [
          threadCreatedEvent("generation-source-created", makeThread(sourceId, now, { projectId })),
          runEvent("generation-run-created", "run.created", run, now),
          turnItemUpdatedEvent("generation-draft", item),
        ],
      });
      if (source !== "local") {
        yield* sink.write({
          events: [
            threadCreatedEvent(
              "generation-thread-created",
              makeThread(threadId, now, {
                projectId,
                ...(source !== "unrelated" && {
                  forkedFrom: { type: "run", threadId: sourceId, runId },
                  lineage: {
                    parentThreadId: sourceId,
                    rootThreadId: sourceId,
                    relationshipToParent: "fork",
                    ...(sideChat && { sideChat: true }),
                  },
                }),
              }),
            ),
          ],
        });
      }
      const before = yield* projection.getThreadShell(threadId);
      assert.isNotNull(before);
      const bodies: string[] = [];
      const transport = layerTransport({
        projection,
        http: Effect.sync(() =>
          Response.json({ choices: [{ message: { content: '{"answer":"ok"}' } }] }),
        ),
        onHttpBody: (body) => bodies.push(body),
      });
      yield* Effect.gen(function* () {
        const { generation } = yield* bindTransport();
        const complete = sink.write({
          events: [
            turnItemUpdatedEvent("generation-answer-completed", {
              ...item,
              status: "completed",
              completedAt: now,
              text: "finished reply",
              streaming: false,
            }),
          ],
        });
        const outcome = yield* generation
          .withDispatchAdmission(complete.pipe(Effect.orDie), generation.generate(withHistory))
          .pipe(Effect.result);
        const after = yield* projection.getThreadShell(threadId);
        assert.strictEqual(after?.visibleItemCount, before?.visibleItemCount);
        assert.deepStrictEqual(after?.updatedAt, before?.updatedAt);
        if (source === "local" || source === "inherited") {
          assert.isEmpty(bodies);
          assert(outcome._tag === "Failure");
          assert.strictEqual(outcome.failure.code, "stale");
        } else {
          assert.lengthOf(bodies, 1);
          assert.notMatch(bodies[0]!, /draft reply|finished reply/);
          assert(outcome._tag === "Success");
          assert.deepStrictEqual(outcome.success, { answer: "ok" });
        }
      }).pipe(Effect.scoped, Effect.provide(transport));
    }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
);

// A file database gives the read snapshot its own reader while the move commits on the writer.
const fileStores = (filename: string) =>
  EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ),
    ),
    Layer.provideMerge(
      SqlitePersistence.layerFromPath(filename).pipe(Layer.provide(NodeServices.layer)),
    ),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );

it.effect("refuses workspace files once the idle thread moves during dispatch admission", () =>
  Effect.gen(function* () {
    const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const filename = (yield* Path.Path).join(root, "generation.sqlite");
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const { threadId, projectId } = claim.scope;
      const thread = makeThread(threadId, DateTime.makeUnsafe(1_000), {
        projectId,
        worktreePath: "/checkout-a",
      });
      yield* sink.write({ events: [threadCreatedEvent("generation-thread-created", thread)] });
      const lookup = yield* Deferred.make<void>();
      const moved = yield* Deferred.make<void>();
      let projectReads = 0;
      const bodies: string[] = [];
      const transport = layerTransport({
        projection: yield* ProjectionStore.ProjectionStoreV2,
        sql: yield* SqlClient.SqlClient,
        source: {
          git: readsWorkspace([]).git,
          beforeProjectRead: Effect.suspend(() =>
            ++projectReads === 2
              ? Deferred.succeed(lookup, undefined).pipe(Effect.andThen(Deferred.await(moved)))
              : Effect.void,
          ),
        },
        http: Effect.sync(() =>
          Response.json({ choices: [{ message: { content: '{"answer":"ok"}' } }] }),
        ),
        onHttpBody: (body) => bodies.push(body),
      });
      yield* Effect.gen(function* () {
        const { generation } = yield* bindTransport();
        const pending = yield* Effect.forkChild(
          generation.generate({ ...request, policy: workspace, workspaceFiles: ["a.md"] }),
        );
        yield* Deferred.await(lookup);
        const movedAt = DateTime.makeUnsafe(2_000);
        yield* sink.write({
          events: [
            {
              id: EventId.make("generation-thread-moved"),
              type: "thread.metadata-updated",
              threadId,
              providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
              occurredAt: movedAt,
              payload: { ...thread, worktreePath: "/checkout-b", updatedAt: movedAt },
            },
          ],
        });
        yield* Deferred.succeed(moved, undefined);
        const outcome = yield* Fiber.join(pending).pipe(Effect.result);
        assert.isEmpty(bodies);
        assert(outcome._tag === "Failure");
        assert.strictEqual(outcome.failure.code, "stale");
      }).pipe(Effect.scoped, Effect.provide(transport));
    }).pipe(Effect.provide(fileStores(filename)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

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

it.effect.each(["native", "configured", "account"] as const)(
  "%s refuses replacement between successful admission and transport handoff",
  (route) => {
    let replaced = false;
    let sent = false;
    const transport = layerTransport({
      replaced: () => replaced && route === "native",
      account: () =>
        replaced && route === "account" ? "other@example.invalid" : "first@example.invalid",
      onSettingsRead: (snapshot) =>
        replaced && route === "configured" ? { ...snapshot, textGenerators: {} } : snapshot,
      native: ({ beforeDispatch, isDispatchCurrent }) =>
        Effect.gen(function* () {
          yield* beforeDispatch;
          assert.isTrue(isDispatchCurrent?.());
          replaced = true;
          if (isDispatchCurrent?.() === false)
            return yield* new TextGenerationError({
              operation: "generateFeature",
              detail: "stale",
            });
          sent = true;
          return { answer: "unexpected" };
        }),
      httpClient: Layer.effect(
        HttpClient.HttpClient,
        Effect.map(
          HttpClient.HttpClient,
          HttpClient.mapRequest((request) => {
            replaced = true;
            return request;
          }),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer)),
    });
    return Effect.gen(function* () {
      const { generation, rows } = yield* bindTransport();
      const [modelSelection] = yield* generation.provider!.models;
      assert.isDefined(modelSelection);
      const attempt =
        route === "configured"
          ? generation.generate(request)
          : generation.provider!.generate({ ...providerRequest, modelSelection });
      yield* Effect.flip(attempt);
      assert.isTrue(replaced);
      assert.isFalse(sent);
      // Once approved, the ledger cannot assume the provider definitely sent nothing.
      assert.strictEqual((yield* rows)[0]?.outcome, "failed");
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, async () => {
        sent = true;
        return answers();
      }),
      Effect.scoped,
      Effect.provide(transport),
    );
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

it.effect("keeps the picker's selection usable while unrelated providers fail discovery", () => {
  const driver = ProviderDriverKind.make("fixture");
  const flaky = ProviderInstanceId.make("flaky-provider");
  const disabled = ProviderInstanceId.make("disabled-provider");
  let ready = false;
  const transport = layerTransport({
    settings: {
      pluginGeneration: { [claim.pluginId]: { enabled: true } },
      providerInstances: {
        [flaky]: { driver, enabled: true },
        [disabled]: { driver, enabled: false },
      },
    },
    otherProviders: (instance) => {
      const snapshot = () => ({
        ...instance.snapshot.currentSnapshot!(),
        instanceId: flaky,
        status: ready ? ("ready" as const) : ("error" as const),
      });
      return [
        {
          ...instance,
          instanceId: flaky,
          snapshot: {
            ...instance.snapshot,
            currentSnapshot: snapshot,
            getSnapshot: Effect.sync(snapshot),
          },
          textGeneration: {
            ...instance.textGeneration,
            featureGenerationRoutes: Effect.fail(
              new TextGenerationError({
                operation: "generateFeature",
                detail: "Fixture model listing failed",
              }),
            ),
          },
        },
        { ...instance, instanceId: disabled, enabled: false },
      ];
    },
    account: () => "fixture@example.invalid",
    native: ({ beforeDispatch }) => beforeDispatch.pipe(Effect.as({ answer: "ok" })),
  });
  return Effect.gen(function* () {
    const providers = yield* FeatureProviders.FeatureProviders;
    const choices = yield* readGenerationModels(
      claim.scope.projectId,
      providers,
      Effect.succeed(true),
    );
    assert.deepEqual(
      choices.map(({ instanceId, model }) => ({ instanceId, model })),
      [{ instanceId: PROVIDER_CHOICE.instanceId, model: PROVIDER_CHOICE.model }],
    );
    let checks = 0;
    const generation = yield* (yield* GenerationPort.GenerationPort).forTask({
      claim,
      isCurrent: () => true,
      admitted: Effect.sync(() => {
        if (++checks === 2) ready = true;
        return true;
      }),
    });
    const taskChoices = yield* generation.provider!.models;
    assert.deepEqual(taskChoices, choices);
    assert.deepEqual(
      yield* generation.provider!.generate({ ...providerRequest, modelSelection: taskChoices[0]! }),
      { answer: "ok" },
    );
  }).pipe(Effect.scoped, Effect.provide(transport));
});

it.effect("requires fresh consent for an older selection without a revision", () =>
  Effect.gen(function* () {
    const { generation, rows } = yield* bindTransport();
    const [choice] = yield* generation.provider!.models;
    assert.isDefined(choice);
    const { revision: _revision, ...legacy } = choice;
    const failure = yield* generation
      .provider!.generate({
        ...providerRequest,
        modelSelection: legacy as typeof choice,
      })
      .pipe(Effect.flip);
    assert.strictEqual(failure.code, "provider-changed");
    assert.isEmpty(yield* rows);
  }).pipe(Effect.scoped, Effect.provide(layerTransport({}))),
);

it.effect.each(["configuration", "unidentified account"] as const)(
  "refuses consent saved before the provider's %s was replaced",
  (changed) => {
    let replaced = false;
    const transport = layerTransport({
      account: Effect.succeed(changed === "configuration" ? "fixture@example.invalid" : undefined),
      replaced: () => replaced,
    });
    return Effect.gen(function* () {
      const { generation, rows } = yield* bindTransport();
      const [modelSelection] = yield* generation.provider!.models;
      assert.isDefined(modelSelection);
      replaced = true;
      if (changed === "configuration") {
        assert.deepEqual((yield* generation.provider!.models)[0], modelSelection);
        const settings = yield* ServerSettings.ServerSettingsService;
        const { providerInstances } = yield* settings.getSettings;
        const saved = providerInstances[modelSelection.instanceId]!;
        yield* settings.updateSettings({
          providerInstances: {
            ...providerInstances,
            [modelSelection.instanceId]: { ...saved, config: { homePath: "/other-account" } },
          },
        });
      }
      const failure = yield* generation
        .provider!.generate({ ...providerRequest, modelSelection })
        .pipe(Effect.flip);
      assert.strictEqual(failure.code, "provider-changed");
      assert.isEmpty(yield* rows);
    }).pipe(Effect.scoped, Effect.provide(transport));
  },
);

it.effect.each([
  { name: "sends to the consented route", during: "first", sent: ["first"] },
  { name: "refuses a route that changed during the call", during: "second", sent: [] },
  { name: "refuses a route that disappeared during the call", during: undefined, sent: [] },
])("a provider with changing model routes $name", ({ during, sent: expected }) => {
  const sent: Array<string | undefined> = [];
  let current: string | undefined = "first";
  const transport = layerTransport({
    account: Effect.undefined,
    routes: Effect.sync(
      () => new Map(current ? [[PROVIDER_CHOICE.model, Redacted.make(current)]] : []),
    ),
    native: ({ beforeDispatch, route }) =>
      Effect.suspend(() => {
        current = during;
        return beforeDispatch;
      }).pipe(
        Effect.map(() => {
          sent.push(route && Redacted.value(route));
          return { answer: "ok" };
        }),
      ),
  });
  return Effect.gen(function* () {
    const { generation } = yield* bindTransport();
    const [modelSelection] = yield* generation.provider!.models;
    assert.isDefined(modelSelection);
    yield* generation
      .provider!.generate({ ...providerRequest, modelSelection })
      .pipe(Effect.ignore);
    assert.deepEqual(sent, expected);
    assert.lengthOf(yield* generation.provider!.models, during === undefined ? 0 : 1);
  }).pipe(Effect.scoped, Effect.provide(transport));
});

it.effect("keeps consent across restart only for the same pinned route and credential", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const secretStore = ServerSecretStore.layer.pipe(
      Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
      Layer.orDie,
    );
    const route = { endpoint: "https://fixture.invalid/api", credential: "fixture-token" };
    const run = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      options: Parameters<typeof layerTransport>[0] = {},
    ) =>
      effect.pipe(
        Effect.scoped,
        Effect.provide(
          layerTransport({
            account: Effect.undefined,
            route,
            secretStore,
            ...options,
          }),
        ),
      );
    const [modelSelection] = yield* run(
      Effect.gen(function* () {
        const { generation } = yield* bindTransport();
        return yield* generation.provider!.models;
      }),
    );
    assert.isDefined(modelSelection);
    const generate = Effect.gen(function* () {
      const { generation } = yield* bindTransport();
      return yield* generation.provider!.generate({ ...providerRequest, modelSelection });
    });
    const restarted = yield* run(generate, {
      native: ({ beforeDispatch }) => beforeDispatch.pipe(Effect.as({ answer: "ok" })),
    });
    assert.deepEqual(restarted, { answer: "ok" });
    for (const options of [
      { route: { ...route, endpoint: "https://fixture.invalid/other" } },
      { route: { ...route, credential: "replacement-token" } },
      { account: Effect.succeed("new@example.invalid") },
    ]) {
      assert.include(yield* run(generate, options).pipe(Effect.flip), {
        _tag: "FeatureGenerationError",
        code: "provider-changed",
      });
    }
  }).pipe(
    Effect.provide(
      ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-feature-consent-",
      }).pipe(Layer.provide(NodeServices.layer)),
    ),
  ),
);

it.effect("keeps accountless Cursor plugin consent for the same saved key and endpoint", () =>
  Effect.gen(function* () {
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const { instanceId, model } = PROVIDER_CHOICE;
    const sends: Array<{ apiKey: string; model: string }> = [];
    const approved = yield* Deferred.make<void>();
    let switchDuringCall = false;
    const run = <A, E, R>(
      use: Effect.Effect<A, E, R>,
      apiKey = "fixture-cursor-key",
      endpoint = "https://cursor-fixture.invalid",
      email?: string,
    ) =>
      Effect.gen(function* () {
        const environment = [{ name: "CURSOR_API_KEY", value: apiKey, sensitive: true }];
        const provider = yield* CursorDriver.create({
          instanceId,
          displayName: undefined,
          enabled: true,
          environment,
          config: CursorDriver.defaultConfig(),
        }).pipe(Effect.orDie);
        const snapshot = yield* provider.snapshot.refresh;
        assert.strictEqual(snapshot.auth.type, "api-key");
        assert.strictEqual(snapshot.auth.email, email);
        const operation = use.pipe(
          Effect.provide(
            layerTransport({
              provider,
              settings: {
                pluginGeneration: { [claim.pluginId]: { enabled: true } },
                providerInstances: {
                  [instanceId]: {
                    driver: provider.driverKind,
                    environment: [
                      {
                        name: "CURSOR_API_KEY",
                        sensitive: true,
                        value: {
                          provider: SecretProviderId.make("fixture"),
                          reference: "cursor-api-key",
                        },
                      },
                    ],
                  },
                },
              },
            }).pipe(Layer.orDie),
          ),
        );
        if (!switchDuringCall) return yield* operation;
        const pending = yield* Effect.forkChild(operation);
        yield* Deferred.await(approved);
        for (const account of ["other@example.invalid", undefined]) {
          email = account;
          assert.strictEqual((yield* provider.snapshot.refresh).auth.email, account);
        }
        return yield* Fiber.join(pending);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer({ runBackgroundWork: false }),
            IdAllocator.layer,
            McpProviderSessions.layer,
            CursorSdk.layer,
          ),
        ),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { CURSOR_BACKEND_URL: endpoint } }),
        ),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, { CURSOR_BACKEND_URL: endpoint }),
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () => Effect.die("Unexpected Cursor chat"),
          textGenerate: (input) =>
            (input.beforeDispatch ?? Effect.void).pipe(
              Effect.andThen(
                switchDuringCall
                  ? Deferred.succeed(approved, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
              Effect.andThen(
                Effect.sync(() => {
                  sends.push({ apiKey: input.apiKey, model: input.model.id });
                  return {
                    id: "cursor-fixture-run",
                    status: "finished" as const,
                    model: input.model,
                    result: '{"answer":"ok"}',
                  };
                }),
              ),
            ),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const body = request.url.endsWith("/v1/me")
              ? { apiKeyName: "fixture", createdAt: "2026-01-01", userEmail: email }
              : request.url.endsWith("/v1/models")
                ? { items: [{ id: model, displayName: "Local fixture" }] }
                : undefined;
            if (request.url.endsWith("/auth/exchange_user_api_key")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 403 })),
              );
            }
            if (body === undefined) return Effect.die("Unexpected Cursor catalog request");
            return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
          }),
        ),
      );
    const [modelSelection] = yield* run(
      Effect.gen(function* () {
        const { generation } = yield* bindTransport();
        return yield* generation.provider!.models;
      }),
    );
    assert.isDefined(modelSelection);
    const generate = Effect.gen(function* () {
      const { generation } = yield* bindTransport();
      return yield* generation.provider!.generate({ ...providerRequest, modelSelection });
    });
    assert.deepEqual(yield* run(generate), { answer: "ok" });
    for (const changed of [
      ["replacement-key"],
      [undefined, "https://other-cursor-fixture.invalid"],
      [undefined, undefined, "other@example.invalid"],
    ] as const) {
      assert.strictEqual(
        (yield* run(generate, ...changed).pipe(Effect.flip)).code,
        "provider-changed",
      );
    }
    switchDuringCall = true;
    const withdrawn = yield* run(generate).pipe(Effect.flip);
    assert.strictEqual(withdrawn.code, "stale");
    assert.isUndefined(withdrawn.notSent);
    assert.deepEqual(sends, [{ apiKey: "fixture-cursor-key", model }]);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["native", "configured", "unrelated"] as const)(
  "checks a temporary change to the %s route during initial admission",
  (route) => {
    let sent = 0;
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const { generation, rows } = yield* bindTransport();
      const [modelSelection] = yield* generation.provider!.models;
      assert.isDefined(modelSelection);
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const guarded = yield* (yield* GenerationPort.GenerationPort).forTask({
        claim,
        isCurrent: () => true,
        admitted: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.as(true),
        ),
      });
      const pending = yield* Effect.forkChild(
        route === "configured"
          ? guarded.generate(request)
          : guarded.provider!.generate({ ...providerRequest, modelSelection }),
      );
      yield* Deferred.await(entered);
      const saved = (yield* settings.getSettings).textGenerators[GENERATOR_ID]!;
      for (const enabled of [false, true]) {
        yield* settings.updateSettings(
          route === "native"
            ? {
                projectSettingsOverrides: {
                  [claim.scope.projectId]: {
                    providerInstances: { [modelSelection.instanceId]: { enabled } },
                  },
                },
              }
            : { textGenerators: { [GENERATOR_ID]: { ...saved, enabled } } },
        );
      }
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Effect.result(Fiber.join(pending));
      if (route === "unrelated") {
        assert.strictEqual(result._tag, "Success");
        assert.strictEqual(sent, 1);
        return;
      }
      assert.strictEqual(sent, 0);
      assert.isEmpty(yield* rows);
      assert.strictEqual(result._tag === "Failure" && result.failure.code, "stale");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerTransport({
          native: ({ beforeDispatch }) =>
            beforeDispatch.pipe(
              Effect.andThen(Effect.sync(() => void sent++)),
              Effect.as({ answer: "late" }),
            ),
          http: Effect.sync(() => {
            sent++;
            return answers();
          }),
        }),
      ),
    );
  },
);

it.effect("does not record a settings refusal for a task withdrawn during admission", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const entered = yield* Deferred.make<void>();
    let current = true;
    let refused = false;
    const generation = yield* (yield* GenerationPort.GenerationPort).forTask({
      claim,
      isCurrent: () => current,
      admitted: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      onRefused: () => {
        refused = true;
      },
    });
    const pending = yield* Effect.forkChild(Effect.flip(generation.generate(request)));
    yield* Deferred.await(entered);
    current = false;
    yield* settings.updateSettings({ pausePluginGeneration: true });
    const failure = yield* Fiber.join(pending);
    assert.strictEqual(failure.code, "stale");
    assert.isTrue(failure.notSent);
    assert.isFalse(refused);
  }).pipe(Effect.scoped, Effect.provide(layerTransport({}))),
);

const pendingChanges = [
  "pause",
  "opt-out",
  "generator change",
  "retired",
  "superseded",
  "native source",
  "configured source",
] as const;

it.effect.each(pendingChanges)(
  "%s interrupts an outstanding model call without freeing its reservation",
  (reason) =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      const replaced = reason === "retired" || reason === "superseded";
      const source = reason === "native source" || reason === "configured source";
      const pendingReply = Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never));
      const transport = layerTransport({
        replaced: () => Deferred.isDoneUnsafe(removed),
        lifecycle: replaced ? { [reason]: Deferred.await(removed) } : {},
        native: ({ beforeDispatch }) => beforeDispatch.pipe(Effect.andThen(pendingReply)),
        http: pendingReply,
      });
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const { generation, rows } = yield* bindTransport(
          Effect.succeed(true),
          source ? removed : undefined,
        );
        const [modelSelection] = yield* generation.provider!.models;
        assert.isDefined(modelSelection);
        const call =
          reason === "pause" || replaced || reason === "native source"
            ? generation.provider!.generate({ ...providerRequest, modelSelection })
            : generation.generate(request);
        const pending = yield* Effect.forkChild(Effect.flip(call));
        yield* Deferred.await(sent);
        if (replaced || source) {
          yield* Deferred.succeed(removed, undefined);
        } else if (reason === "generator change") {
          yield* settings.updateSettings({
            textGenerators: {
              [GENERATOR_ID]: {
                kind: "openaiCompatible",
                baseUrl: "https://other.invalid/v1",
                enabled: true,
                apiKey: "",
              },
            },
          });
        } else if (reason === "pause") {
          yield* settings.updateSettings({ pausePluginGeneration: true });
          yield* settings.updateSettings({ pausePluginGeneration: false });
        } else {
          yield* settings.updateSettings({
            pluginGeneration: { [claim.pluginId]: { enabled: false } },
          });
        }
        // The provider never answers and the test clock never reaches the request deadline.
        const error = yield* Fiber.join(pending);
        assert.strictEqual(
          error.code,
          reason === "generator change" || replaced || source ? "stale" : "background-off",
        );
        assert.isUndefined(error.notSent);
        const [row] = yield* rows;
        assert.strictEqual(row?.outcome, "interrupted");
        if (reason === "pause" || replaced) {
          assert.strictEqual((yield* Effect.flip(call)).code, "dispatch-already-claimed");
        }
      }).pipe(Effect.scoped, Effect.provide(transport));
    }),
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
  "a long task's request is still waiting after 31 and 119 seconds, and its deadline leaves the claim held",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const port = yield* GenerationPort.GenerationPort;
      const generation = yield* port.forTask({
        claim,
        task: { resourceClass: "generation", lane: "maintenance", timeoutMs: 600_000 },
        isCurrent: () => true,
        admitted: Effect.succeed(true),
      });
      const pending = yield* Effect.forkChild(
        generation
          .withDispatchAdmission(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            generation.generate(request),
          )
          .pipe(Effect.flip),
      );
      yield* Deferred.await(entered);
      for (const elapsed of [31_000, 88_000, 999]) {
        yield* TestClock.adjust(elapsed);
        assert.strictEqual(pending.pollUnsafe(), undefined);
      }
      yield* TestClock.adjust(1);
      assert.strictEqual((yield* Fiber.join(pending)).code, "deadline");
      // The task's next attempt cannot send for the same command.
      assert.strictEqual(
        (yield* Effect.flip(generation.generate(request))).code,
        "dispatch-already-claimed",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTransport({}))),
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
      assert.strictEqual((yield* rows)[0]?.outcome, "unknown");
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

const deliveryChanges = [
  "domain",
  "domain during validation",
  "generator",
  "instance",
  "account",
  "pause",
] as const;

it.effect.each(deliveryChanges)(
  "withholds a paid reply after a change to the %s and keeps its charge",
  (change) => {
    let returned = false;
    let claimRead = false;
    const transport = layerTransport({
      replaced: () => returned && change === "instance",
      account: Effect.sync(() =>
        returned && change === "account" ? "other@example.invalid" : "fixture@example.invalid",
      ),
      onSettingsRead: (settings) => {
        if (claimRead && change === "generator") return { ...settings, textGenerators: {} };
        if (claimRead && change === "pause") return { ...settings, pausePluginGeneration: true };
        return settings;
      },
      native: ({ beforeDispatch }) =>
        Effect.gen(function* () {
          yield* beforeDispatch;
          returned = true;
          return { answer: "late" };
        }),
      http: Effect.sync(() => {
        returned = true;
        return Response.json({
          choices: [{ message: { content: '{"answer":"late"}' } }],
          usage: { prompt_tokens: 9, completion_tokens: 3 },
        });
      }),
    });
    return Effect.gen(function* () {
      const port = yield* GenerationPort.GenerationPort;
      const providers = yield* FeatureProviders.FeatureProviders;
      const rows = providers.listDispatches(claim.taskId, claim.commandId);
      let delivering = false;
      let delivered = false;
      const generation = yield* port.forTask({
        claim,
        isCurrent: () => true,
        sourcesCurrent: (phase) =>
          Effect.sync(() => {
            delivering = phase === "delivery";
            if (change === "domain during validation") return !claimRead;
            return !returned || change !== "domain";
          }),
        admitted: Effect.sync(() => {
          // Settings can change during the claim read after decoding and route validation.
          if (delivering) claimRead = true;
          return true;
        }),
        onDelivered: () => {
          delivered = true;
        },
      });
      const [modelSelection] = yield* generation.provider!.models;
      assert.isDefined(modelSelection);
      const native = change === "instance" || change === "account";
      const call = native
        ? generation.provider!.generate({ ...providerRequest, modelSelection })
        : generation.generate(request);
      const error = yield* generation.withDispatchAdmission(Effect.void, call).pipe(Effect.flip);
      assert.isFalse(delivered);
      assert.strictEqual(error.code, change === "pause" ? "background-off" : "stale");
      const [row] = yield* rows;
      assert.strictEqual(row?.outcome, "returned");
      if (!native) assert.strictEqual(row?.usage_json?.outputTokens, 3);
      assert.isUndefined(error.notSent);
    }).pipe(Effect.scoped, Effect.provide(transport));
  },
);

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
    assert.isTrue(failure.notSent);
    assert.strictEqual((yield* rows)[0]?.outcome, "unknown");
  }).pipe(Effect.scoped, Effect.provide(layerTransport({}))),
);

it.effect("sends the instructions saved on the configured generator only when asked", () => {
  const bodies: string[] = [];
  const transport = layerTransport({
    featureInstructions: "Use the saved scoring convention.",
    onHttpBody: (body) => bodies.push(body),
    http: Effect.sync(() =>
      Response.json({ choices: [{ message: { content: '{"answer":"ok"}' } }] }),
    ),
  });
  return Effect.gen(function* () {
    const port = yield* GenerationPort.GenerationPort;
    const bind = (commandId: string) =>
      port.forTask({
        claim: { ...claim, commandId },
        isCurrent: () => true,
        admitted: Effect.succeed(true),
      });
    const isolated = yield* bind("isolated");
    assert.deepStrictEqual(
      (yield* isolated.capabilities(request.modelSelection)).userInstructions,
      ["none", "inherit"],
    );
    yield* isolated.generate(request);
    const inheriting = yield* bind("inherit");
    yield* inheriting.generate({ ...request, policy: { ...policy, userInstructions: "inherit" } });
    assert.lengthOf(bodies, 2);
    assert.notInclude(bodies[0]!, "saved scoring convention");
    assert.include(
      bodies[1]!,
      "User instructions for this generator:\\nUse the saved scoring convention.",
    );
  }).pipe(Effect.scoped, Effect.provide(transport));
});

it.effect.each([
  { name: "never turned on", settings: {} },
  {
    name: "paused with every plugin",
    settings: {
      pausePluginGeneration: true,
      pluginGeneration: { [claim.pluginId]: { enabled: true } },
    },
  },
])("a plugin that is $name reaches no model while T3's own titles still do", ({ settings }) => {
  let sent = 0;
  const transport = layerTransport({
    settings,
    native: ({ beforeDispatch }) =>
      beforeDispatch.pipe(Effect.andThen(Effect.die("Unexpected send"))),
    http: Effect.sync(() => {
      sent += 1;
      return Response.json({ choices: [{ message: { content: '{"title":"Kept"}' } }] });
    }),
  });
  return Effect.gen(function* () {
    const { generation, rows } = yield* bindTransport();
    const [modelSelection] = yield* generation.provider!.models;
    assert.isDefined(modelSelection);
    for (const attempt of [
      generation.generate(request),
      generation.provider!.generate({ ...providerRequest, modelSelection }),
    ]) {
      const refusal = yield* Effect.flip(attempt);
      assert.strictEqual(refusal.code, "background-off");
      assert.isFalse(refusal.retryable);
    }
    assert.isEmpty(yield* rows);
    assert.strictEqual(sent, 0);

    const generators = yield* TextGenerators.TextGenerators;
    const titles = yield* generators.runner(GENERATOR_ID);
    const title = yield* titles!({
      operation: "generateThreadTitle",
      cwd: "",
      modelSelection: request.modelSelection,
      prompt: "Name this thread.",
      outputSchema: Schema.Struct({ title: Schema.String }),
    });
    assert.deepStrictEqual(title, { title: "Kept" });
    assert.strictEqual(sent, 1);
  }).pipe(Effect.scoped, Effect.provide(transport));
});

it.effect.each(["native", "configured"] as const)(
  "%s honors a switch-off after reservation without telling the plugin its call was sent",
  (route) => {
    const events: string[] = [];
    const turnOff = ServerSettings.ServerSettingsService.pipe(
      Effect.flatMap((settings) =>
        settings.updateSettings({ pluginGeneration: { [claim.pluginId]: { enabled: false } } }),
      ),
      Effect.orDie,
    );
    return Effect.gen(function* () {
      const settings = yield* Effect.context<ServerSettings.ServerSettingsService>();
      const reserved = yield* Deferred.make<void>();
      const off = yield* Deferred.make<void>();
      let checks = 0;
      const port = yield* GenerationPort.GenerationPort;
      const generation = yield* port.forTask({
        claim,
        isCurrent: () => true,
        admitted: Effect.succeed(true),
        // The dispatch-phase evidence read is the last wait before the host checks its policy.
        sourcesCurrent: (phase) =>
          phase === "dispatch" && ++checks === 1
            ? Deferred.succeed(reserved, undefined).pipe(
                Effect.andThen(Deferred.await(off)),
                Effect.as(true),
              )
            : Effect.succeed(true),
      });
      const [modelSelection] = yield* generation.provider!.models;
      assert.isDefined(modelSelection);
      const pending = yield* Effect.forkChild(
        generation
          .withDispatchAdmission(
            Effect.sync(() => void events.push("plugin admitted")),
            route === "configured"
              ? generation.generate(request)
              : generation.provider!.generate({ ...providerRequest, modelSelection }),
          )
          .pipe(Effect.flip),
      );
      yield* Deferred.await(reserved);
      yield* turnOff.pipe(Effect.provide(settings));
      yield* Deferred.succeed(off, undefined);
      assert.strictEqual((yield* Fiber.join(pending)).code, "background-off");
      assert.isEmpty(events);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerTransport({
          native: ({ beforeDispatch }) =>
            beforeDispatch.pipe(
              Effect.andThen(Effect.sync(() => void events.push("sent"))),
              Effect.as({ answer: "unexpected" }),
            ),
          http: Effect.sync(() => {
            events.push("sent");
            return Response.json({});
          }),
        }),
      ),
    );
  },
);

const limited = (dailyCallLimit: number) => ({
  pluginGeneration: { [claim.pluginId]: { enabled: true, dailyCallLimit } },
});
const taskFor = (taskId: string, sourcesCurrent?: Effect.Effect<boolean>) =>
  GenerationPort.GenerationPort.pipe(
    Effect.flatMap((port) =>
      port.forTask({
        claim: { ...claim, taskId, commandId: taskId },
        isCurrent: () => true,
        admitted: Effect.succeed(true),
        ...(sourcesCurrent && { sourcesCurrent: () => sourcesCurrent }),
      }),
    ),
  );
const answers = () => Response.json({ choices: [{ message: { content: '{"answer":"ok"}' } }] });

it.effect.each(["native", "configured"] as const)(
  "%s admits and sends only once when a plugin retries a paid task",
  (route) => {
    const events: string[] = [];
    const run = Effect.gen(function* () {
      const service = yield* FeatureGeneration;
      const [modelSelection] = yield* service.provider!.models;
      assert.isDefined(modelSelection);
      return yield* service.withDispatchAdmission(
        Effect.sync(() => void events.push("reserved")),
        route === "configured"
          ? service.generate(request)
          : service.provider!.generate({ ...providerRequest, modelSelection }),
      );
    });
    return Effect.gen(function* () {
      const { generation } = yield* bindTransport();
      const attempt = run.pipe(Effect.provideService(FeatureGeneration, generation));
      assert.deepEqual(yield* attempt, { answer: "ok" });
      assert.strictEqual((yield* Effect.flip(attempt)).code, "dispatch-already-claimed");
      assert.deepEqual(events, ["reserved", route]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerTransport({
          native: ({ beforeDispatch }) =>
            beforeDispatch.pipe(
              Effect.andThen(Effect.sync(() => void events.push("native"))),
              Effect.as({ answer: "ok" }),
            ),
          http: Effect.sync(() => {
            events.push("configured");
            return answers();
          }),
        }),
      ),
    );
  },
);

it.effect.each(["native", "configured"] as const)(
  "%s: a pause saved during the last checks sends nothing, spends nothing and says so",
  (route) =>
    Effect.gen(function* () {
      const sql = yield* (yield* makeScratchLedgerDatabase).open;
      let sent = 0;
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        let admitted = false;
        // The evidence read after the plugin's own check is the last one that can wait.
        const generation = yield* taskFor(
          "late-pause",
          Effect.suspend(() =>
            admitted
              ? settings.updateSettings({ pausePluginGeneration: true }).pipe(Effect.orDie)
              : Effect.void,
          ).pipe(Effect.as(true)),
        );
        const [modelSelection] = yield* generation.provider!.models;
        assert.isDefined(modelSelection);
        const call =
          route === "configured"
            ? generation.generate(request)
            : generation.provider!.generate({ ...providerRequest, modelSelection });
        const refusal = yield* generation
          .withDispatchAdmission(
            Effect.sync(() => {
              admitted = true;
            }),
            call,
          )
          .pipe(Effect.flip);
        assert.strictEqual(refusal.code, "background-off");
        assert.isTrue(refusal.notSent);
        assert.strictEqual(sent, 0);
        assert.isEmpty((yield* usageToday(sql)).plugins);

        admitted = false;
        yield* settings.updateSettings({ pausePluginGeneration: false });
        assert.strictEqual((yield* Effect.flip(call)).code, "dispatch-already-claimed");
        assert.strictEqual(sent, 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerTransport({
            sql,
            native: ({ beforeDispatch }) =>
              beforeDispatch.pipe(
                Effect.andThen(Effect.sync(() => void sent++)),
                Effect.as({ answer: "ok" }),
              ),
            http: Effect.sync(() => {
              sent++;
              return answers();
            }),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

/** Runs `change` as the ledger starts its final write, the last wait before a call is sent. */
const duringConfirm = (sql: SqlClient.SqlClient, change: Effect.Effect<void>) =>
  new Proxy(sql, {
    apply: (target, self, args: [TemplateStringsArray, ...unknown[]]) => {
      const statement: Effect.Effect<unknown, SqlError.SqlError> = Reflect.apply(
        target,
        self,
        args,
      );
      return Array.isArray(args[0]) && args[0].join("").includes("SET started_at = MAX")
        ? change.pipe(Effect.andThen(statement))
        : statement;
    },
  });

it.effect.each(["native", "configured"] as const)(
  "%s rejects replacement during the last plugin policy read",
  (route) =>
    Effect.gen(function* () {
      let confirmed = false;
      let rechecked = false;
      let replaced = false;
      const sql = duringConfirm(
        yield* (yield* makeScratchLedgerDatabase).open,
        Effect.sync(() => {
          confirmed = true;
        }),
      );
      yield* Effect.gen(function* () {
        const { generation } = yield* bindTransport();
        const [modelSelection] = yield* generation.provider!.models;
        assert.isDefined(modelSelection);
        const failure = yield* Effect.flip(
          route === "native"
            ? generation.provider!.generate({ ...providerRequest, modelSelection })
            : generation.generate(request),
        );
        assert.isTrue(replaced);
        assert.isTrue(failure.notSent);
        assert.strictEqual(failure.code, route === "native" ? "unavailable" : "stale");
        assert.isEmpty((yield* usageToday(sql)).plugins);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerTransport({
            sql,
            replaced: () => replaced,
            native: ({ beforeDispatch }) =>
              beforeDispatch.pipe(Effect.andThen(Effect.die("Unexpected send"))),
            onSettingsRead: (snapshot) => {
              if (!confirmed) return snapshot;
              // The route reads its configuration first, then the ledger reads plugin policy.
              if (rechecked) replaced = true;
              rechecked = true;
              return replaced ? { ...snapshot, textGenerators: {} } : snapshot;
            },
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(
  (["native", "configured"] as const).flatMap((route) =>
    (["task", "sources", "account"] as const).map((changed) => ({ route, changed })),
  ),
)("$route: a changed $changed during the ledger's final write sends nothing", (testCase) =>
  Effect.gen(function* () {
    const { route, changed } = testCase;
    let sent = 0;
    let done = false;
    let change: Effect.Effect<void> = Effect.sync(() => {
      done = true;
    });
    const sql = duringConfirm(
      yield* (yield* makeScratchLedgerDatabase).open,
      Effect.suspend(() => change),
    );
    yield* Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      if (changed === "account" && route === "configured")
        change = settings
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
      const port = yield* GenerationPort.GenerationPort;
      const generation = yield* port.forTask({
        claim,
        isCurrent: () => true,
        admitted: Effect.sync(() => changed !== "task" || !done),
        sourcesCurrent: () => Effect.sync(() => changed !== "sources" || !done),
      });
      const [modelSelection] = yield* generation.provider!.models;
      assert.isDefined(modelSelection);
      const refusal = yield* (
        route === "configured"
          ? generation.generate(request)
          : generation.provider!.generate({ ...providerRequest, modelSelection })
      ).pipe(Effect.flip);
      assert.strictEqual(sent, 0);
      assert.isTrue(refusal.notSent);
      assert.isEmpty((yield* usageToday(sql)).plugins);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerTransport({
          sql,
          account: Effect.sync(() =>
            changed === "account" && done ? "new@example.invalid" : "old@example.invalid",
          ),
          native: ({ beforeDispatch }) =>
            beforeDispatch.pipe(
              Effect.andThen(Effect.sync(() => void sent++)),
              Effect.as({ answer: "ok" }),
            ),
          http: Effect.sync(() => {
            sent++;
            return answers();
          }),
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect.each(["the plugin's check", "the last checks"] as const)(
  "a call held over midnight by %s cannot exceed the limit of the day it is sent",
  (held) => {
    let sent = 0;
    return Effect.gen(function* () {
      const now = DateTime.setZone(yield* DateTime.now, DateTime.zoneMakeLocal());
      const midnight = DateTime.startOf(DateTime.add(now, { days: 1 }), "day");
      yield* TestClock.setTime(DateTime.toEpochMillis(midnight) - 1_000);
      const late = yield* taskFor("after-midnight");
      const passMidnight = TestClock.adjust("2 seconds").pipe(
        Effect.andThen(late.generate(request)),
        Effect.orDie,
        Effect.asVoid,
      );
      let admitted = false;
      const early = yield* taskFor(
        "before-midnight",
        Effect.suspend(() => {
          if (held !== "the last checks" || !admitted) return Effect.succeed(true);
          admitted = false;
          return Effect.as(passMidnight, true);
        }),
      );
      const refusal = yield* early
        .withDispatchAdmission(
          Effect.suspend(() => {
            admitted = true;
            return held === "the plugin's check" ? passMidnight : Effect.void;
          }),
          early.generate(request),
        )
        .pipe(Effect.flip);
      assert.strictEqual(refusal.code, "daily-limit");
      assert.isTrue(refusal.notSent);
      assert.strictEqual(sent, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerTransport({
          settings: limited(1),
          http: Effect.sync(() => {
            sent++;
            return answers();
          }),
        }),
      ),
    );
  },
);

it.effect(
  "refuses a new credential between file selection and answer, keeping the first receipt",
  () => {
    let sent = 0;
    return Effect.gen(function* () {
      const { generation, rows } = yield* bindTransport();
      const result = yield* Effect.result(
        generation.generate({
          ...request,
          policy: { ...policy, workspace: "read-only", tools: "read-only" },
          workspaceFiles: ["a.md"],
        }),
      );
      assert.strictEqual(sent, 1);
      assert.strictEqual(result._tag === "Failure" && result.failure.code, "stale");
      const receipts = yield* rows;
      assert.lengthOf(receipts, 1);
      assert.strictEqual(receipts[0]?.outcome, "returned");
      yield* (yield* taskFor("new-task")).generate(request);
      assert.strictEqual(sent, 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerTransport({
          settings: {
            ...limited(2),
            textGenerators: {
              [GENERATOR_ID]: {
                apiKey: { provider: SecretProviderId.make("fixture"), reference: "generator-key" },
              },
            },
          },
          readSecrets: () => Effect.sync(() => [sent === 0 ? "first" : "second"]),
          http: Effect.sync(() =>
            ++sent === 1
              ? Response.json({ choices: [{ message: { content: '{"readWorkspaceFiles":[]}' } }] })
              : answers(),
          ),
        }),
      ),
    );
  },
);

it.effect.each([
  { selection: "[]", answered: true },
  { selection: "[9]", answered: false },
])(
  "a file selection of $selection keeps its answer's call from other tasks until the task ends",
  ({ selection, answered }) => {
    let sent = 0;
    let during: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const other = yield* taskFor("other");
      let refused: string | undefined;
      during = other.generate(request).pipe(
        Effect.flip,
        Effect.orDie,
        Effect.map(({ code }) => {
          refused = code;
        }),
      );
      const twoStep = yield* taskFor("two-step");
      const outcome = yield* Effect.result(
        twoStep.generate({
          ...request,
          policy: { ...policy, workspace: "read-only", tools: "read-only" },
          workspaceFiles: ["a.md"],
        }),
      );
      assert.strictEqual(refused, "daily-limit");
      assert.strictEqual(outcome._tag, answered ? "Success" : "Failure");
      if (outcome._tag === "Failure") {
        assert.isUndefined(outcome.failure.notSent);
        yield* (yield* taskFor("next")).generate(request);
      }
      assert.strictEqual(sent, 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerTransport({
          settings: limited(2),
          http: Effect.suspend(() =>
            ++sent === 1
              ? during.pipe(
                  Effect.as(
                    Response.json({
                      choices: [{ message: { content: `{"readWorkspaceFiles":${selection}}` } }],
                    }),
                  ),
                )
              : Effect.sync(answers),
          ),
        }),
      ),
    );
  },
);
