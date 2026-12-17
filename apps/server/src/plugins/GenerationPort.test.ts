import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as FileSystem from "effect/FileSystem";
import * as Registry from "../provider/ProviderInstanceRegistry.ts";
import * as FeatureProviders from "../textGeneration/FeatureProviders.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FeatureProviderDispatches from "../textGeneration/FeatureProviderDispatches.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ProjectedTurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import type { FeatureTaskClaim, FeatureTaskDeclaration } from "@t3tools/plugin-api/feature-domain";
import type { FeatureGenerationPolicy } from "@t3tools/plugin-api/feature-generation";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as GenerationPort from "./GenerationPort.ts";

const account = ProviderInstanceId.make("scoring-http");
const pluginId = "example/scoring";
const domainId = "scores";
const generation = "generation-1";
const scope = {
  environmentId: EnvironmentId.make("environment:generation"),
  projectId: ProjectId.make("project:generation"),
  threadId: ThreadId.make("thread:generation"),
};
const policy: FeatureTaskDeclaration = {
  localId: "score",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 2,
  timeoutMs: 30_000,
  retryDelayMs: 0,
};
const request = {
  modelSelection: { instanceId: account, model: "exact-score-model" },
  prompt: "Score only the checkpoint evidence supplied here.",
  output: Schema.Struct({
    score: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  }),
  policy: { tools: "none", history: "isolated", workspace: "none" } as const,
};
const projectionLayer = (overrides: Partial<ProjectionStore.ProjectionStoreV2["Service"]>) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({ ...store, ...overrides })),
  ).pipe(
    Layer.provide(ProjectionStore.layer),
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  );

const layerOutbox = EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const claimTask = Effect.fn("GenerationPort.test.claimTask")(function* (taskId = "scoring-task") {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const workerId = "scoring-worker";
  yield* outbox.enqueue([
    {
      id: taskId,
      commandId: CommandId.make(`command:${taskId}`),
      threadId: scope.threadId,
      request: {
        type: "plugin.task",
        pluginId,
        releaseId: "release-1",
        domainId,
        stateVersion: 1,
        scope,
        policy,
        task: {
          localId: policy.localId,
          version: 1,
          key: taskId,
          serializationKey: taskId,
          payload: null,
        },
      },
    },
  ]);
  const claimed = yield* outbox.claimNext({
    workerId,
    pluginTasks: [{ pluginId, domainId, stateVersion: 1, generation, policy }],
  });
  if (Option.isNone(claimed)) return yield* Effect.die("Expected a real task claim.");
  return {
    taskId,
    commandId: claimed.value.commandId,
    workerId,
    attempt: claimed.value.attemptCount,
    pluginId,
    domainId,
    generation,
    scope,
  } satisfies FeatureTaskClaim;
});

const generatorLayer = (run: TextGenerationOperations.Runner) =>
  Layer.succeed(TextGenerators.TextGenerators, {
    runner: () => Effect.succeed(run),
    listModels: () => Effect.succeed({ models: [] }),
  });

const mockLayer = (run: TextGenerationOperations.Runner) =>
  GenerationPort.layer.pipe(Layer.provideMerge(layerOutbox), Layer.provide(generatorLayer(run)));

it.effect(
  "uses the exact configured HTTP model with only supplied evidence and structured output",
  () =>
    Effect.gen(function* () {
      let inherits = false;
      const upstream = vi.fn<typeof fetch>(async (url, init) => {
        assert.equal(String(url), "https://generation.test/v1/chat/completions");
        assert.equal(init?.redirect, "error");
        assert.isNull(new Headers(init?.headers).get("authorization"));
        const body = JSON.parse(String(init?.body));
        assert.isUndefined(body.tools);
        assert.isUndefined(body.tool_choice);
        assert.equal(body.model, "exact-score-model");
        assert.equal(body.max_completion_tokens, 512);
        assert.equal(body.messages.length, 1);
        assert.equal(body.messages[0].role, "user");
        assert.match(
          body.messages[0].content,
          inherits
            ? /^User instructions for this generator:\nUse the saved scoring convention/
            : /^Score only the checkpoint evidence supplied here\./,
        );
        assert.equal(
          body.messages[0].content.includes("Use the saved scoring convention"),
          inherits,
        );
        assert.match(body.messages[0].content, /"score"/);
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: '{"score":73}' } }],
        });
      });
      const generators = Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
        Layer.provide(
          ServerSettings.layerTest({
            textGenerators: {
              [account]: {
                kind: "openaiCompatible",
                baseUrl: "https://generation.test/v1",
                featureInstructions: "Use the saved scoring convention",
                apiKey: "",
                enabled: true,
              },
            },
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }).pipe(
            Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const layer = GenerationPort.layer.pipe(
        Layer.provideMerge(layerOutbox),
        Layer.provide(generators),
      );
      yield* Effect.gen(function* () {
        const port = yield* GenerationPort.GenerationPort;
        const claim = yield* claimTask();
        const capability = yield* port.forTask({ claim, isCurrent: () => true });
        assert.deepEqual(yield* capability.capabilities(request.modelSelection), {
          tools: ["none"],
          history: ["isolated"],
          workspace: ["none"],
          userInstructions: ["none", "inherit"],
          maxOutputTokens: 16_384,
          maxTimeoutMs: 30_000,
          maxPromptBytes: 65_536,
        });
        assert.deepEqual(
          yield* capability.generate({ ...request, purpose: "evaluation", maxOutputTokens: 512 }),
          { score: 73 },
        );
        const unsupported = yield* capability
          .generate({
            ...request,
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "exact-score-model",
            },
          })
          .pipe(Effect.flip);
        assert.equal(unsupported.code, "unsupported");
        assert.equal(upstream.mock.calls.length, 1);
        inherits = true;
        yield* capability.generate({
          ...request,
          maxOutputTokens: 512,
          policy: { ...request.policy, userInstructions: "inherit" },
        });
        assert.equal(upstream.mock.calls.length, 2);
        upstream.mockResolvedValueOnce(
          Response.json({ choices: [{ message: { content: "private invalid output" } }] }),
        );
        const malformed = yield* capability.generate(request).pipe(Effect.flip);
        assert.equal(malformed.code, "invalid-output");
        assert.isFalse(JSON.stringify(malformed).includes("private invalid output"));
      }).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, upstream));
    }).pipe(Effect.scoped),
);

it.effect("rejects unsupported isolation and model options before dispatching", () => {
  let calls = 0;
  const run: TextGenerationOperations.Runner = (input) =>
    Effect.sync(() => {
      calls++;
      return { score: 1 };
    }).pipe(
      Effect.flatMap((value) =>
        TextGenerationOperations.decodeJsonReply(
          input,
          "Generation fixture",
          JSON.stringify(value),
        ),
      ),
    );
  return Effect.gen(function* () {
    const port = yield* GenerationPort.GenerationPort;
    const claim = yield* claimTask();
    const capability = yield* port.forTask({ claim, isCurrent: () => true });
    const unsupported: ReadonlyArray<FeatureGenerationPolicy> = [
      { ...request.policy, tools: "read-only" },
      { ...request.policy, history: "thread" },
      { ...request.policy, workspace: "read-only" },
      { ...request.policy, userInstructions: "inherit" },
    ];
    for (const isolation of unsupported) {
      const error = yield* capability.generate({ ...request, policy: isolation }).pipe(Effect.flip);
      assert.equal(error.code, "unsupported");
    }
    const options = yield* capability
      .generate({
        ...request,
        modelSelection: {
          ...request.modelSelection,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      })
      .pipe(Effect.flip);
    assert.equal(options.code, "unsupported");
    const invalid = yield* capability.generate({ ...request, timeoutMs: 30_001 }).pipe(Effect.flip);
    assert.equal(invalid.code, "invalid-input");
    for (const maxOutputTokens of [0, 16_385, 1.5])
      assert.equal(
        (yield* capability.generate({ ...request, maxOutputTokens }).pipe(Effect.flip)).code,
        "invalid-input",
      );
    assert.equal(
      (yield* capability.generate({ ...request, purpose: " " }).pipe(Effect.flip)).code,
      "invalid-input",
    );
    assert.equal(calls, 0);
  }).pipe(Effect.provide(mockLayer(run)), Effect.scoped);
});

it.effect("rejects a lost task claim before dispatch and after the provider returns", () => {
  let calls = 0;
  return Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<unknown>();
    const run: TextGenerationOperations.Runner = (input) =>
      Effect.sync(() => {
        calls++;
      }).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Deferred.await(finish)),
        Effect.flatMap((value) =>
          TextGenerationOperations.decodeJsonReply(
            input,
            "Generation fixture",
            JSON.stringify(value),
          ),
        ),
      );
    yield* Effect.gen(function* () {
      const port = yield* GenerationPort.GenerationPort;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const claim = yield* claimTask();
      const old = yield* port.forTask({
        claim: { ...claim, attempt: claim.attempt + 1 },
        isCurrent: () => true,
      });
      assert.equal((yield* old.generate(request).pipe(Effect.flip)).code, "stale");
      assert.equal(
        (yield* old.capabilities(request.modelSelection).pipe(Effect.flip)).code,
        "stale",
      );
      assert.equal(calls, 0);
      const capability = yield* port.forTask({ claim, isCurrent: () => true });
      const pending = yield* capability.generate(request).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      assert.isTrue(
        yield* outbox.succeedFenced({
          effectId: claim.taskId,
          workerId: claim.workerId,
          attemptCount: claim.attempt,
        }),
      );
      yield* Deferred.succeed(finish, { score: 42 });
      assert.equal((yield* Fiber.join(pending).pipe(Effect.flip)).code, "stale");
      assert.equal(calls, 1);
    }).pipe(Effect.provide(mockLayer(run)));
  }).pipe(Effect.scoped);
});

it.effect(
  "fences activation changes and closes retained and in-flight capabilities with their task",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<unknown>();
      const run: TextGenerationOperations.Runner = (input) =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          Effect.flatMap((value) =>
            TextGenerationOperations.decodeJsonReply(
              input,
              "Generation fixture",
              JSON.stringify(value),
            ),
          ),
        );
      yield* Effect.gen(function* () {
        const port = yield* GenerationPort.GenerationPort;
        const claim = yield* claimTask();
        let live = true;
        const capability = yield* port.forTask({ claim, isCurrent: () => live });
        const pending = yield* capability.generate(request).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        live = false;
        yield* Deferred.succeed(finish, { score: 42 });
        assert.equal((yield* Fiber.join(pending).pipe(Effect.flip)).code, "unavailable");

        const taskScope = yield* Scope.fork(yield* Effect.scope);
        const blocked = yield* Deferred.make<void>();
        const never: TextGenerationOperations.Runner = () =>
          Deferred.succeed(blocked, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        const boundPort = yield* GenerationPort.GenerationPort.pipe(
          Effect.provide(
            Layer.fresh(GenerationPort.layer).pipe(Layer.provide(generatorLayer(never))),
          ),
        );
        const bound = yield* boundPort
          .forTask({ claim, isCurrent: () => true })
          .pipe(Scope.provide(taskScope));
        const running = yield* bound.generate(request).pipe(Effect.forkChild);
        yield* Deferred.await(blocked);
        yield* Scope.close(taskScope, Exit.void);
        yield* Deferred.await(interrupted);
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(running)));
        assert.equal((yield* bound.generate(request).pipe(Effect.flip)).code, "unavailable");
      }).pipe(Effect.provide(mockLayer(run)));
    }).pipe(Effect.scoped),
);

it.effect("bounds provider execution and interrupts it at the declared deadline", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const run: TextGenerationOperations.Runner = () =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      );
    yield* Effect.gen(function* () {
      const port = yield* GenerationPort.GenerationPort;
      const claim = yield* claimTask();
      const capability = yield* port.forTask({ claim, isCurrent: () => true });
      const pending = yield* capability
        .generate({ ...request, timeoutMs: 20 })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("20 millis");
      assert.equal((yield* Fiber.join(pending).pipe(Effect.flip)).code, "deadline");
      yield* Deferred.await(interrupted);
    }).pipe(Effect.provide(mockLayer(run)));
  }).pipe(Effect.scoped),
);

it.effect("keeps output validation inside the deadline and hides provider failure details", () =>
  Effect.gen(function* () {
    const decoding = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const output = Schema.Struct({ score: Schema.Int }).pipe(
      Schema.decodeTo(Schema.Struct({ score: Schema.Int }), {
        decode: SchemaGetter.checkEffect(() =>
          Deferred.succeed(decoding, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
        ),
        encode: SchemaGetter.passthrough(),
      }),
    );
    const run: TextGenerationOperations.Runner = (input) =>
      TextGenerationOperations.decodeJsonReply(input, "Generation fixture", '{"score":42}');
    yield* Effect.gen(function* () {
      const port = yield* GenerationPort.GenerationPort;
      const claim = yield* claimTask();
      const capability = yield* port.forTask({ claim, isCurrent: () => true });
      const invalidOutput = yield* capability
        .generate({ ...request, output: Schema.Struct({ score: Schema.String }) })
        .pipe(Effect.flip);
      assert.equal(invalidOutput.code, "invalid-output");
      const pending = yield* capability
        .generate({ ...request, output, timeoutMs: 20 })
        .pipe(Effect.forkChild);
      yield* Deferred.await(decoding);
      yield* TestClock.adjust("20 millis");
      assert.equal((yield* Fiber.join(pending).pipe(Effect.flip)).code, "deadline");
      yield* Deferred.await(interrupted);
      const failed = yield* Effect.gen(function* () {
        const port = yield* GenerationPort.GenerationPort;
        const capability = yield* port.forTask({ claim, isCurrent: () => true });
        return yield* capability.generate(request).pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          Layer.fresh(GenerationPort.layer).pipe(
            Layer.provide(
              generatorLayer(() =>
                Effect.fail(
                  new TextGenerationError({
                    operation: "generateFeature",
                    detail: "private provider response and credential",
                  }),
                ),
              ),
            ),
          ),
        ),
      );
      assert.equal(failed.code, "provider");
      assert.isFalse(JSON.stringify(failed).includes("private provider response"));
    }).pipe(Effect.provide(mockLayer(run)));
  }).pipe(Effect.scoped),
);

it.effect("accepts a top-level JSON array of objects as structured output", () => {
  const output = Schema.Array(
    Schema.Struct({
      label: Schema.String,
      score: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    }),
  );
  const run: TextGenerationOperations.Runner = (input) =>
    TextGenerationOperations.decodeJsonReply(
      input,
      "Generation fixture",
      'Here you go:\n```json\n[{"label":"first","score":11},{"label":"second","score":22}]\n```',
    );
  return Effect.gen(function* () {
    const port = yield* GenerationPort.GenerationPort;
    const claim = yield* claimTask();
    const capability = yield* port.forTask({ claim, isCurrent: () => true });
    assert.deepEqual(yield* capability.generate({ ...request, output }), [
      { label: "first", score: 11 },
      { label: "second", score: 22 },
    ]);
  }).pipe(Effect.provide(mockLayer(run)), Effect.scoped);
});

it.effect(
  "includes only completed message text from the claimed thread in chronological order",
  () => {
    let projectId = scope.projectId;
    let moveDuringRead = false;
    let reads = 0;
    const prompts: string[] = [];
    const runner: TextGenerationOperations.Runner = (input) => {
      prompts.push(input.prompt);
      return TextGenerationOperations.decodeJsonReply(input, "fixture", '{"score":1}');
    };
    const projection = projectionLayer({
      getThreadShell: (id) => {
        assert.equal(id, scope.threadId);
        return Effect.succeed({ projectId, deletedAt: null } as OrchestrationV2ThreadShell);
      },
      getTimelinePage: (id, options) => {
        reads++;
        if (moveDuringRead) projectId = ProjectId.make("other-project");
        assert.equal(id, scope.threadId);
        assert.equal(options.view, "messages");
        assert.equal(options.limit, 24);
        const items = [
          { type: "user_message", text: "first", context: "private metadata" },
          { type: "assistant_message", text: "draft", streaming: true },
          { type: "reasoning", text: "private reasoning" },
          { type: "assistant_message", text: "last", streaming: false },
        ].map((item) => ({ item }) as OrchestrationV2ProjectedTurnItem);
        return Effect.succeed({
          items,
          totalItems: items.length,
          hasMore: false,
          hasEarlier: false,
        });
      },
    });
    return Effect.gen(function* () {
      const port = yield* GenerationPort.GenerationPort;
      const claim = yield* claimTask();
      const capability = yield* port.forTask({ claim, isCurrent: () => true });
      assert.deepEqual((yield* capability.capabilities(request.modelSelection)).history, [
        "isolated",
        "thread",
      ]);
      yield* capability.generate(request);
      assert.equal(reads, 0);
      const withHistory = { ...request, policy: { ...request.policy, history: "thread" as const } };
      yield* capability.generate(withHistory);
      assert.equal(reads, 1);
      assert.match(prompts[1]!, /"text":"first"[^]*"text":"last"/);
      assert.notMatch(prompts[1]!, /draft|private/);
      projectId = ProjectId.make("other-project");
      assert.equal((yield* capability.generate(withHistory).pipe(Effect.flip)).code, "stale");
      assert.equal(reads, 1);
      assert.equal(prompts.length, 2);
      projectId = scope.projectId;
      moveDuringRead = true;
      assert.equal((yield* capability.generate(withHistory).pipe(Effect.flip)).code, "stale");
      assert.equal(reads, 2);
      assert.equal(prompts.length, 2);
    }).pipe(Effect.provide(mockLayer(runner).pipe(Layer.provide(projection))), Effect.scoped);
  },
);

it.effect(
  "resolves the workspace from the task's project and worktree and passes only file text to the model",
  () => {
    const prompts: string[] = [];
    const budgets: Array<number | undefined> = [];
    let selectedFiles = "[0]";
    const runner: TextGenerationOperations.Runner = (input) => {
      prompts.push(input.prompt);
      budgets.push(input.maxOutputTokens);
      assert.equal(input.cwd, "");
      return TextGenerationOperations.decodeJsonReply(
        input,
        "fixture",
        input.prompt.includes("Select workspace files")
          ? '{"readWorkspaceFiles":' + selectedFiles + "}"
          : '{"score":1}',
      );
    };
    const worktree = "/claimed-worktree";
    const id = "a".repeat(40);
    const services = Layer.mergeAll(
      projectionLayer({
        getThreadShell: (id) => {
          assert.equal(id, scope.threadId);
          return Effect.succeed({
            projectId: scope.projectId,
            deletedAt: null,
            worktreePath: worktree,
          } as OrchestrationV2ThreadShell);
        },
      }),
      Layer.effect(
        ProjectStore.ProjectStoreV2,
        Effect.map(ProjectStore.ProjectStoreV2, (store) => ({
          ...store,
          get: (id) => {
            assert.equal(id, scope.projectId);
            return Effect.succeedSome({ workspaceRoot: "/project" } as ProjectStore.ProjectRow);
          },
        })),
      ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(SqlitePersistence.layerMemory)),
      Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) => {
          assert.equal(input.cwd, worktree);
          const stdout = input.args.includes("rev-parse")
            ? id
            : input.args.includes("ls-tree")
              ? "100644 blob " + id
              : "host-supplied";
          return Effect.succeed({
            stdout,
            stderr: "",
            exitCode: 0 as VcsProcess.VcsProcessOutput["exitCode"],
            stderrTruncated: false,
            stdoutTruncated: false,
          });
        },
      }),
    );
    return Effect.gen(function* () {
      const port = yield* GenerationPort.GenerationPort;
      const claim = yield* claimTask();
      const capability = yield* port.forTask({ claim, isCurrent: () => true });
      assert.deepEqual((yield* capability.capabilities(request.modelSelection)).workspace, [
        "none",
        "read-only",
      ]);
      const policy = { ...request.policy, workspace: "read-only" as const };
      const withFile = { ...request, policy, workspaceFiles: ["README.md"] };
      assert.equal(
        (yield* capability.generate({ ...withFile, policy: request.policy }).pipe(Effect.flip))
          .code,
        "invalid-input",
      );
      assert.equal(
        (yield* capability.generate({ ...request, policy }).pipe(Effect.flip)).code,
        "invalid-input",
      );
      yield* capability.generate(withFile);
      assert.equal(prompts.length, 1);
      assert.include(prompts[0]!, "host-supplied");
      assert.notInclude(prompts[0]!, worktree);
      const toolRequest = {
        ...withFile,
        policy: { ...policy, tools: "read-only" as const },
        maxOutputTokens: 64,
      };
      yield* capability.generate(toolRequest);
      assert.deepEqual(budgets.slice(-2), [32, 32]);
      assert.notInclude(prompts.at(-2)!, "host-supplied");
      assert.include(prompts.at(-1)!, "host-supplied");
      selectedFiles = "[]";
      yield* capability.generate(toolRequest);
      assert.notInclude(prompts.at(-1)!, "host-supplied");
      selectedFiles = "[3]";
      assert.equal(
        (yield* capability.generate(toolRequest).pipe(Effect.flip)).code,
        "invalid-output",
      );
      assert.equal(prompts.length, 6);
    }).pipe(Effect.provide(mockLayer(runner).pipe(Layer.provide(services))), Effect.scoped);
  },
);

it.effect(
  "routes an explicit feature call through the project provider, never a same-ID generator",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ledger = yield* FeatureProviderDispatches.make;
      const driver = ProviderDriverKind.make("fixture");
      const model = request.modelSelection.model;
      const ready: ServerProvider = {
        instanceId: account,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [{ slug: model, name: model, isCustom: true, capabilities: null }],
        slashCommands: [],
        skills: [],
      };
      let snapshot = ready;
      let nextSnapshot: ServerProvider | undefined;
      let calls = 0;
      const started = yield* Deferred.make<void>();
      let directory = "";
      let current = true;
      const instance: ProviderInstance = {
        instanceId: account,
        driverKind: driver,
        enabled: true,
        displayName: undefined,
        continuationIdentity: { driverKind: driver, continuationKey: account },
        snapshot: {
          getSnapshot: Effect.sync(() => {
            const seen = snapshot;
            if (nextSnapshot) [snapshot, nextSnapshot] = [nextSnapshot, undefined];
            return seen;
          }),
        } as ProviderInstance["snapshot"],
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {
          ...TextGenerationOperations.fromRunner("unused", () => Effect.die("Naming fallback")),
          generateFeature: (input) =>
            Effect.gen(function* () {
              calls++;
              assert.deepStrictEqual(input.modelSelection, request.modelSelection);
              assert.match(input.prompt, /"score"/);
              directory = input.cwd;
              assert.isNotEmpty(directory);
              assert.deepStrictEqual(yield* fs.readDirectory(directory).pipe(Effect.orDie), []);
              if (calls > 1) {
                const reportUsage = yield* TextGenerationOperations.ReportUsage;
                yield* reportUsage({
                  usageStatus: "complete",
                  usageScope: "main_agent",
                  hasSubagents: false,
                  inputTokens: 29,
                  cachedInputTokens: calls,
                  outputTokens: 4,
                });
              }
              if (calls === 3) {
                yield* Deferred.succeed(started, undefined);
                return yield* Effect.never;
              }
              if (calls === 4) current = false;
              return { score: calls === 2 ? 101 : 93 };
            }),
        },
      };
      let live = instance;
      const services = (enabled: boolean) =>
        GenerationPort.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.effect(
                TextGenerators.TextGenerators,
                Effect.map(TextGenerators.make, (generators) => ({
                  ...generators,
                  runner: () => Effect.die("HTTP lookup"),
                })),
              ).pipe(
                Layer.provide(ServerSettings.layerTest({})),
                Layer.provide(FetchHttpClient.layer),
                Layer.provide(
                  SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }).pipe(
                    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
                  ),
                ),
              ),
              FeatureProviders.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.effect(
                      Registry.ProviderInstanceRegistry,
                      Effect.map(Registry.ProviderInstanceRegistry, (registry) => ({
                        ...registry,
                        listInstances: Effect.sync(() => [live]),
                        getInstance: (id) => Effect.sync(() => (id === account ? live : undefined)),
                      })),
                    ).pipe(Layer.provide(Registry.layerEmpty)),
                    ServerSettings.layerTest({
                      providerInstances: { [account]: { driver, enabled: true, config: {} } },
                      projectSettingsOverrides: {
                        [scope.projectId]: { providerInstances: { [account]: { enabled } } },
                      },
                    }),
                  ),
                ),
              ),
            ),
          ),
        );
      const claim = yield* claimTask();
      const { prompt, modelSelection, output } = request;
      const bind = Effect.gen(function* () {
        const port = yield* GenerationPort.GenerationPort;
        const service = yield* port.forTask({ claim, isCurrent: () => current });
        return service.provider!;
      });
      const provider = yield* bind.pipe(Effect.provide(services(true)));
      const [choice] = yield* provider.models;
      assert.deepInclude(choice, modelSelection);
      assert.isNotEmpty(choice!.revision);
      const secondLayer = yield* bind.pipe(Effect.provide(services(true)));
      assert.deepStrictEqual(yield* secondLayer.models, [choice!]);
      const input = { prompt, modelSelection: choice!, output };
      const code = (selection: typeof choice) =>
        provider.generate({ ...input, modelSelection: selection! }).pipe(
          Effect.flip,
          Effect.map((error) => error.code),
        );
      const disabled = yield* bind.pipe(Effect.provide(services(false)));
      assert.deepStrictEqual(yield* disabled.models, []);
      assert.equal((yield* disabled.generate(input).pipe(Effect.flip)).code, "unsupported");
      for (const change of [
        { enabled: false },
        { installed: false },
        { status: "error" },
        { auth: { status: "unauthenticated" } },
        { availability: "unavailable" },
        { supportsTextGeneration: false },
        { models: [] },
        { models: ready.models.map((entry) => ({ ...entry, supportsTextGeneration: false })) },
        {
          usageLimits: {
            checkedAt: ready.checkedAt,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
          },
        },
      ] as const) {
        snapshot = { ...ready, ...change };
        assert.deepStrictEqual(yield* provider.models, []);
        assert.equal(yield* code(choice), "unsupported");
      }
      snapshot = ready;
      assert.deepStrictEqual(yield* provider.models, [choice!]);
      assert.equal(yield* code({ ...choice!, model: "other" }), "unsupported");
      assert.equal(
        (yield* provider.generate({ ...request, modelSelection: choice! }).pipe(Effect.flip)).code,
        "unsupported",
      );
      assert.equal(yield* code(modelSelection as unknown as typeof choice), "stale");
      assert.equal(yield* code({ ...choice!, revision: "forged" }), "stale");
      const withAuth = (auth: ServerProvider["auth"]) =>
        Effect.gen(function* () {
          snapshot = { ...ready, auth };
          const [listed] = yield* provider.models;
          snapshot = ready;
          return listed!;
        });
      const first = yield* withAuth({ status: "authenticated", email: "first@example.test" });
      const second = yield* withAuth({ status: "authenticated", email: "second@example.test" });
      assert.notEqual(first.revision, second.revision);
      assert.equal(yield* code(first), "stale");
      const typed = yield* withAuth({ status: "authenticated", type: "apiKey" });
      assert.notEqual(typed.revision, choice!.revision);
      snapshot = { ...ready, auth: { status: "authenticated", workspaceId: "shared" } };
      const [workspaceOnly] = yield* provider.models;
      live = { ...instance };
      assert.equal(yield* code(workspaceOnly), "stale");
      snapshot = ready;
      live = { ...instance };
      const [replaced] = yield* provider.models;
      assert.deepInclude(replaced, modelSelection);
      assert.notEqual(replaced!.revision, choice!.revision);
      assert.equal(yield* code(choice), "stale");
      live = instance;
      nextSnapshot = { ...ready, auth: { status: "authenticated", email: "late@example.test" } };
      assert.equal(yield* code(choice), "stale");
      snapshot = ready;
      assert.deepStrictEqual(yield* provider.models, [choice!]);
      assert.equal(calls, 0);
      assert.deepEqual(yield* ledger.listForTask(claim.taskId, claim.commandId), []);
      assert.deepStrictEqual(yield* provider.generate(input), { score: 93 });
      assert.isFalse(yield* fs.exists(directory));
      assert.equal((yield* provider.generate(input).pipe(Effect.flip)).code, "invalid-output");
      const slow = yield* provider
        .generate({ ...input, timeoutMs: 500 })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("1 second");
      assert.deepInclude(yield* Fiber.join(slow), { code: "deadline", retryable: false });
      assert.isFalse(yield* fs.exists(directory));
      assert.equal((yield* provider.generate(input).pipe(Effect.flip)).code, "unavailable");
      assert.equal((yield* provider.models.pipe(Effect.flip)).code, "unavailable");
      assert.equal(calls, 4);
      const recorded = yield* ledger.listForTask(claim.taskId, claim.commandId);
      assert.lengthOf(recorded, 4);
      assert.equal(new Set(recorded.map((entry) => entry.dispatch_id)).size, 4);
      assert.sameMembers(
        recorded.map((entry) => entry.usage_json?.cachedInputTokens),
        [undefined, 2, 3, 4],
      );
      const interrupted = recorded.filter(({ outcome }) => outcome === "interrupted");
      assert.lengthOf(interrupted, 1);
      assert.equal(interrupted[0]?.usage_json?.inputTokens, 29);
      assert.equal(interrupted[0]?.usage_json?.cachedInputTokens, 3);
      assert.lengthOf(
        recorded.filter(({ usage_json }) => usage_json?.inputTokens === 29),
        3,
      );
      for (const entry of recorded) {
        assert.deepInclude(entry, {
          instance_id: account,
          model,
          route_revision: choice!.revision,
          environment_id: scope.environmentId,
          project_id: scope.projectId,
          thread_id: scope.threadId,
          plugin_id: pluginId,
          domain_id: domainId,
          attempt_count: claim.attempt,
        });
        assert.notInclude(JSON.stringify(entry), request.prompt);
      }

      current = true;
      snapshot = { ...ready, auth: { status: "authenticated", email: "first@example.test" } };
      live = { ...instance };
      const restarted = yield* bind.pipe(Effect.provide(services(true)));
      assert.deepStrictEqual(yield* restarted.models, [first]);
      snapshot = ready;
      const [rebuilt] = yield* restarted.models;
      assert.deepInclude(rebuilt, modelSelection);
      assert.notEqual(rebuilt!.revision, choice!.revision);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layerOutbox,
          NodeCrypto.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-feature-providers-test-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect("reopens provider accounting from the migrated server database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-test-provider-dispatches-" });
    const db = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
    const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
      program.pipe(
        Effect.provide(
          Layer.merge(EffectOutbox.layer.pipe(Layer.provideMerge(db)), NodeCrypto.layer),
        ),
      );
    const claim = yield* run(
      Effect.gen(function* () {
        const claim = yield* claimTask("restart-scoring");
        const ledger = yield* FeatureProviderDispatches.make;
        const route = { ...request.modelSelection, revision: "original-revision" };
        const recorded = yield* Deferred.make<void>();
        const pending = yield* ledger
          .run(
            claim,
            route,
            Effect.void,
            Effect.gen(function* () {
              const reportUsage = yield* TextGenerationOperations.ReportUsage;
              yield* reportUsage({
                usageStatus: "complete",
                usageScope: "main_agent",
                hasSubagents: false,
                inputTokens: 71,
                outputTokens: 0,
              });
              yield* Deferred.succeed(recorded, undefined);
              return yield* Effect.never;
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(recorded);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        assert.isTrue(
          yield* outbox.cancelFenced({
            effectId: claim.taskId,
            workerId: claim.workerId,
            attemptCount: claim.attempt,
          }),
        );
        yield* Fiber.interrupt(pending);
        return claim;
      }),
    );
    yield* run(
      Effect.gen(function* () {
        const ledger = yield* FeatureProviderDispatches.make;
        const rows = yield* ledger.listForTask(claim.taskId, claim.commandId);
        assert.lengthOf(rows, 1);
        assert.deepInclude(rows[0], {
          outcome: "interrupted",
          route_revision: "original-revision",
          usage_json: {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 71,
            outputTokens: 0,
          },
        });
        assert.deepEqual(yield* ledger.listForTask(claim.taskId, "another-command"), []);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
