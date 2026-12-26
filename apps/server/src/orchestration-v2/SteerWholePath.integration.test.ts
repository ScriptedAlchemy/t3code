import { assert, it } from "effect-rstest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as CodexError from "effect-codex-app-server/errors";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ServerConfig } from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexSampleUsage from "../usage/CodexSampleUsage.ts";
import * as ClaudeAdapter from "./Adapters/ClaudeAdapter.ts";
import { ClaudeSdkFrames as F, makeFakeClaudeQueryRunner } from "./Adapters/ClaudeQueryFake.ts";
import * as CodexAdapter from "./Adapters/CodexAdapter.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "./Adapters/CodexAdapterSupport.ts";
import { codexRpcError, makeFakeCodexClient } from "./Adapters/CodexFakeClient.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

type Adapter = ProviderAdapter.ProviderAdapter["Service"];
const STEER = "STOP-THE-QUEUE";
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

const makeClaude = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const fake = yield* makeFakeClaudeQueryRunner({
    sessionId: "11111111-1111-4111-8111-111111111111",
    manual: true,
  });
  const adapter: Adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: yield* decodeClaudeSettings({}),
    environment: {},
    attachmentsDir: yield* fileSystem.makeTempDirectoryScoped(),
    fileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    queryRunner: fake.runner,
    resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
    continuationRequests: { offer: () => Effect.void },
  });
  const selection: ModelSelection = {
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    model: "claude-sonnet-4-6",
  };
  return {
    adapter,
    selection,
    noEcho: fake.controller.emitAndWait(F.result({ result: "Built." })),
    prompts: () => fake.controller.offers().map((offer) => JSON.stringify(offer.message)),
    /** The result names no prompt, so nothing shows that Claude will still read a waiting steer. */
    endWithoutEcho: Effect.suspend(() =>
      fake.controller.emitAndWait(F.result({ result: "Built." })),
    ),
    exit: Effect.suspend(() => fake.controller.endStream),
    end: Effect.suspend(() =>
      fake.controller.emitAndWait(
        F.result({ result: "Built.", userMessageUuid: fake.controller.promptUuid(0) }),
      ),
    ),
  };
});

const makeCodex = (
  name: string,
  /** Runs before Codex answers `method`; the steer's last request before `turn/steer` is settings. */
  beforeAnswer: (method: string) => Effect.Effect<void, CodexError.CodexAppServerError> = () =>
    Effect.void,
) =>
  Effect.gen(function* () {
    let current: { readonly threadId: string; readonly turnId: string } | undefined;
    const fake = yield* makeFakeCodexClient({
      onTurnStart: (turn) =>
        Effect.sync(() => {
          current ??= turn;
        }),
      onRequest: (method, _params, _controller, fallback) =>
        beforeAnswer(method).pipe(Effect.andThen(fallback())),
    });
    const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(name).pipe(
      Effect.orDie,
    );
    const adapter: Adapter = yield* CodexAdapter.makeCodexAdapter({
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      settings: yield* decodeCodexSettings({}),
      environment: {},
      clientFactory: { open: () => Effect.succeed(fake.client) },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig,
      sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
        Effect.provide(CodexSampleUsage.layer),
        Effect.provideService(ServerConfig, serverConfig),
      ),
      continuationRequests: { offer: () => Effect.void },
      watchCommandStops: () => Effect.void,
    });
    const selection: ModelSelection = { instanceId: CODEX_DEFAULT_INSTANCE_ID, model: "gpt-5.4" };
    const complete = (status: "completed" | "failed" | "interrupted") =>
      Effect.suspend(() => fake.controller.completeTurn({ ...current!, status }));
    return {
      adapter,
      selection,
      prompts: () =>
        fake.controller
          .requests()
          .filter(({ method }) => method === "turn/start" || method === "turn/steer")
          .map(({ params }) => JSON.stringify(params)),
      starts: () =>
        fake.controller
          .requests()
          .filter(({ method }) => method === "turn/start")
          .map(({ params }) => JSON.stringify(params)),
      end: complete("completed"),
      fail: complete("failed"),
      interrupt: complete("interrupted"),
      exit: fake.controller.crash(new CodexError.CodexAppServerInputStreamEndedError()),
    };
  });

const withHost = <A, E, R>(name: string, adapter: Adapter, use: Effect.Effect<A, E, R>) =>
  use.pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { runEffectWorker: false, continuationRequests: Layer.empty },
      ),
    ),
  );

/** Starts a thread's first run and returns once its provider turn runs. */
const startRun = Effect.fn("startRun")(function* (
  name: string,
  cwd: string,
  modelSelection: ModelSelection,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project:whole-path"),
    title: "Whole path",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: cwd,
    createdBy: "user",
    creationSource: "web",
  });
  const running = yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
    ),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("first"),
    threadId,
    messageId: MessageId.make("message:first"),
    text: "Run the build.",
    attachments: [],
    modelSelection,
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(running);
  const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
  const runEnded = (status: "completed" | "failed" | "interrupted") =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === status,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
  const steer = (selection?: ModelSelection) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("steer"),
      threadId,
      messageId: MessageId.make("message:late"),
      text: STEER,
      attachments: [],
      ...(selection === undefined ? {} : { modelSelection: selection }),
      dispatchMode: { type: "steer_active", targetRunId: runId },
      createdBy: "agent",
      creationSource: "mcp",
    });
  const settleQueue = Effect.gen(function* () {
    for (let pass = 0; pass < 3; pass += 1) {
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
    }
  });
  const outcome = orchestrator.getThreadProjection(threadId).pipe(
    Effect.map(({ runs, turnItems }) => ({
      runs: runs.map((run) => run.status),
      notices: turnItems.filter(
        (item) => item.type === "system_notice" && item.title === "Steer delivery not confirmed",
      ).length,
    })),
  );
  return { orchestrator, worker, threadId, runEnded, steer, settleQueue, outcome };
});

const layerTest = Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest());

it.live.each(["claude", "codex"] as const)(
  "a steer refused by an ended %s turn runs next once",
  (kind) =>
    Effect.gen(function* () {
      const name = `whole-path-${kind}`;
      const cwd = yield* checkpointWorkspace(name);
      const provider = yield* kind === "claude" ? makeClaude : makeCodex(name);
      // Hold the turn's end back from the host: the adapter has ended, the run still says running.
      const ended = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const adapter: Adapter = {
        ...provider.adapter,
        openSession: (input) =>
          provider.adapter.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              events: session.events.pipe(
                Stream.tap((event) =>
                  event.type === "turn.terminal" ||
                  (event.type === "provider_turn.updated" &&
                    event.providerTurn.status === "completed")
                    ? Deferred.succeed(ended, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                      )
                    : Effect.void,
                ),
              ),
            })),
          ),
      };
      yield* withHost(
        name,
        adapter,
        Effect.gen(function* () {
          const host = yield* startRun(name, cwd, provider.selection);
          const sent = () => provider.prompts().filter((prompt) => prompt.includes(STEER)).length;
          yield* provider.end;
          yield* Deferred.await(ended);
          yield* host.steer();
          yield* host.worker.drain();
          assert.deepEqual(yield* host.outcome, { runs: ["running", "queued"], notices: 0 });
          assert.equal(sent(), 0);

          const done = yield* host.runEnded("completed");
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(done);
          yield* host.settleQueue;
          assert.equal(sent(), 1);
          const { runs, notices } = yield* host.outcome;
          assert.lengthOf(runs, 2);
          assert.equal(notices, 0);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("reports an accepted steer once when Claude ends without an echo", () =>
  Effect.gen(function* () {
    const name = "claude-no-echo";
    const cwd = yield* checkpointWorkspace(name);
    const provider = yield* makeClaude;
    yield* withHost(
      name,
      provider.adapter,
      Effect.gen(function* () {
        const host = yield* startRun(name, cwd, provider.selection);
        yield* host.steer();
        yield* host.worker.drain();
        const ended = yield* host.runEnded("completed");
        yield* provider.noEcho;
        yield* Fiber.join(ended);
        yield* host.settleQueue;
        assert.deepEqual(yield* host.outcome, { runs: ["completed"], notices: 1 });
        assert.lengthOf(
          provider.prompts().filter((prompt) => prompt.includes(STEER)),
          1,
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

// regression: #560 a failed run cancelled the steer it was preparing and still showed it as sent.
it.live.each([
  { cause: "its turn fails while the steer is prepared", at: "thread/settings/update" },
  { cause: "Codex exits while the steer is prepared", at: "thread/settings/update", exits: true },
  { cause: "Codex exits after it got the steer", at: "turn/steer", exits: true },
] as const)("tells the user about a steer when $cause", (scenario) =>
  Effect.gen(function* () {
    const name = `failed-steer-${scenario.at.replaceAll("/", "-")}-${"exits" in scenario}`;
    const cwd = yield* checkpointWorkspace(name);
    const reached = yield* Deferred.make<void>();
    let steering = false;
    const provider = yield* makeCodex(name, (method) =>
      steering && method === scenario.at
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.void,
    );
    yield* withHost(
      name,
      provider.adapter,
      Effect.gen(function* () {
        const host = yield* startRun(name, cwd, provider.selection);
        steering = true;
        // A service tier change is the last request before the steer itself.
        yield* host.steer({
          ...provider.selection,
          options: [{ id: "serviceTier", value: "fast" }],
        });
        yield* host.worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(reached);
        const failed = yield* host.runEnded("failed");
        yield* "exits" in scenario ? provider.exit : provider.fail;
        yield* Fiber.join(failed);
        steering = false;
        // Returns only if the cancelled steer no longer holds back the run's checkpoint.
        yield* host.settleQueue;
        assert.deepEqual(yield* host.outcome, { runs: ["failed"], notices: 1 });
        assert.lengthOf(
          provider.prompts().filter((prompt) => prompt.includes(STEER)),
          scenario.at === "turn/steer" ? 1 : 0,
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("tells the user once about a steer when Stop is pressed before Codex is asked", () =>
  Effect.gen(function* () {
    const name = "stopped-steer-codex";
    const cwd = yield* checkpointWorkspace(name);
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let steering = false;
    const provider = yield* makeCodex(name, (method) =>
      steering && method === "thread/settings/update"
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : // Codex refuses a steer once Stop has ended its turn.
          steering && method === "turn/steer"
          ? codexRpcError(method, -32600, "no active turn to steer")
          : Effect.void,
    );
    yield* withHost(
      name,
      provider.adapter,
      Effect.gen(function* () {
        const host = yield* startRun(name, cwd, provider.selection);
        steering = true;
        yield* host.steer({
          ...provider.selection,
          options: [{ id: "serviceTier", value: "fast" }],
        });
        const delivery = yield* host.worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(reached);
        const stopped = yield* host.runEnded("interrupted");
        yield* host.orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId: host.threadId,
          runId: (yield* host.orchestrator.getThreadProjection(host.threadId)).runs[0]!.id,
        });
        yield* provider.interrupt;
        yield* Fiber.join(stopped);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(delivery);
        yield* host.settleQueue;
        assert.deepEqual(yield* host.outcome, { runs: ["interrupted"], notices: 1 });
        assert.lengthOf(
          provider.starts().filter((prompt) => prompt.includes(STEER)),
          0,
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("sends a steer that Codex keeps refusing once, after the turn completes", () =>
  Effect.gen(function* () {
    const name = "refused-steer-codex";
    const cwd = yield* checkpointWorkspace(name);
    const provider = yield* makeCodex(name, (method) =>
      method === "turn/steer" ? codexRpcError(method, -32600, "busy") : Effect.void,
    );
    yield* withHost(
      name,
      provider.adapter,
      Effect.gen(function* () {
        const host = yield* startRun(name, cwd, provider.selection);
        yield* host.steer();
        yield* host.worker.drain();
        const done = yield* host.runEnded("completed");
        yield* provider.end;
        yield* Fiber.join(done);
        yield* host.settleQueue;
        const { runs, notices } = yield* host.outcome;
        assert.lengthOf(runs, 2);
        assert.equal(notices, 0);
        assert.lengthOf(
          provider.starts().filter((prompt) => prompt.includes(STEER)),
          1,
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("accounts for a steer that Claude never confirmed before its turn ended", () =>
  Effect.gen(function* () {
    const name = "unconfirmed-steer-claude";
    const cwd = yield* checkpointWorkspace(name);
    const provider = yield* makeClaude;
    yield* withHost(
      name,
      provider.adapter,
      Effect.gen(function* () {
        const host = yield* startRun(name, cwd, provider.selection);
        yield* host.steer();
        yield* host.worker.drain();
        const done = yield* host.runEnded("completed");
        yield* provider.endWithoutEcho;
        yield* Fiber.join(done);
        // Claude exits without reading the steer it still held.
        yield* provider.exit;
        yield* host.settleQueue;
        const { runs, notices } = yield* host.outcome;
        assert.equal(runs.length - 1 + notices, 1, "it runs next or the user gets one notice");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.each(["before it is asked", "after it accepted the steer"] as const)(
  "accounts once for a steer when Codex exits %s",
  (when) =>
    Effect.gen(function* () {
      const name = `exit-codex-${when.replaceAll(" ", "-")}`;
      const cwd = yield* checkpointWorkspace(name);
      const provider = yield* makeCodex(name);
      yield* withHost(
        name,
        provider.adapter,
        Effect.gen(function* () {
          const host = yield* startRun(name, cwd, provider.selection);
          yield* host.steer();
          if (when === "after it accepted the steer") yield* host.worker.drain();
          const failed = yield* host.runEnded("failed");
          yield* provider.exit;
          yield* Fiber.join(failed);
          yield* host.settleQueue;
          const { runs, notices } = yield* host.outcome;
          assert.equal(runs.length - 1 + notices, 1, "it runs next or the user gets one notice");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
