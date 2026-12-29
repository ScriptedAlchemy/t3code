import { rs } from "@rstest/core";
import { assert, describe, it } from "effect-rstest";
import {
  CommandId,
  EventId,
  MessageId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ServerSettings from "../serverSettings.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  GROK_MODEL_SELECTION,
} from "../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  threadId,
  projectId,
  CODEX_DRIVER,
  CLAUDE_DRIVER,
  GROK_DRIVER,
  type CapturedTurn,
  makeTestAdapter,
  waitForIdle,
  unverifiedReplacementHarness,
} from "../../testkit/ProviderSwitchHarness.ts";
import * as Schema from "effect/Schema";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

describe("native session replacement", () => {
  // A restart holds the other provider's unstarted first message, and deleting it leaves that
  // provider active without a run. The switch back then summarizes the returning thread to itself,
  // which must not read as that thread having been abandoned for a replacement.
  it.live.each([
    ["broke before the switch", true],
    ["could not be resumed or replaced on the first try", false],
  ] as const)("returns with a merge-back to a native session that %s", ([, breaks]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const name = `returning-merge-back-${breaks ? "broken" : "retried"}`;
        const cwd = yield* checkpointWorkspace(name);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const failForcedNativeThreadOnce = yield* Ref.make(false);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            failForcedNativeThreadOnce,
            nativeThreadGeneration: yield* Ref.make(0),
            ...(breaks
              ? {
                  failedRunOrdinals: new Set([1]),
                  brokenRunOrdinals: new Set([1]),
                  resumesBrokenThreads: true as const,
                }
              : {}),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sideThreadId = ThreadId.make(`${name}:side`);
          const send = (id: string, target: ThreadId, modelSelection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${name}:${id}`),
              threadId: target,
              messageId: MessageId.make(`${name}:${id}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${id}`,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${name}:create`),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: name,
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* send("first", threadId, CLAUDE_MODEL_SELECTION);
          yield* worker.drain();
          const original = (yield* waitForIdle(threadId)).providerThreads[0]!;
          yield* worker.drain();
          assert.equal(original.status, breaks ? "error" : "idle");

          // No worker is running, so the restart finds the other provider unstarted.
          yield* send("other provider", threadId, CODEX_MODEL_SELECTION);
          yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
            (recovery) => recovery.recover,
          );
          const held = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          assert.equal(held.status, "queued");
          yield* orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`${name}:delete-held`),
            threadId,
            runId: held.id,
          });

          yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);

          const beforeFork = yield* orchestrator.getThreadProjection(threadId);
          yield* orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`${name}:fork`),
            sourceThreadId: threadId,
            targetThreadId: sideThreadId,
            sourcePoint: { type: "run", runId: beforeFork.runs[0]!.id },
            sideChat: true,
            createdBy: "user",
            creationSource: "web",
          });
          yield* send("side chat", sideThreadId, CODEX_MODEL_SELECTION);
          const side = yield* waitForIdle(sideThreadId);
          yield* orchestrator.dispatch({
            type: "thread.merge_back",
            commandId: CommandId.make(`${name}:merge`),
            sourceThreadId: sideThreadId,
            targetThreadId: threadId,
            sourcePoint: { type: "run", runId: side.runs.at(-1)!.id },
            createdBy: "user",
            creationSource: "web",
          });

          if (!breaks) {
            yield* Ref.set(failResumeOnce, true);
            yield* Ref.set(failForcedNativeThreadOnce, true);
          }
          yield* send("return", threadId, CLAUDE_MODEL_SELECTION);
          const returned = yield* waitForIdle(threadId);
          const turn = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.equal(returned.runs.at(-1)!.status, "completed");
          assert.equal(turn.driver, CLAUDE_DRIVER);
          assert.include(turn.text, "Request side chat");
          assert.equal(
            turn.nativeThreadId,
            original.nativeThreadRef!.nativeId,
            "the thread was never abandoned, so its native session must be resumed",
          );
        }).pipe(
          // Stops the effect worker before the layer removes the workspace it writes to.
          Effect.scoped,
          Effect.provide(
            ProviderRuntimeRecoveryService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(IdAllocator.layer, ServerSettings.layerTest(), layerRegistry),
              ),
              Layer.provide(SqlitePersistence.layerMemory),
              Layer.provide(SecureRandom.layerWebCrypto),
              Layer.provideMerge(
                ProviderReplayHarness.layerWithRegistry(
                  {
                    name,
                    runtimePolicyOverride: {
                      cwd,
                      approvalPolicy: "never",
                      sandboxPolicy: { type: "readOnly" },
                    },
                  },
                  layerRegistry,
                  { runEffectWorker: false },
                ),
              ),
            ),
          ),
        );
      }),
    ),
  );

  // Main persisted neither native reference and left the transfer open on success.
  const legacyReplacementEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
    events.flatMap((event): OrchestrationV2DomainEvent[] => {
      if (event.type === "provider-thread.updated") {
        return [{ ...event, payload: { ...event.payload, nativeHistory: null } }];
      }
      if (
        event.type !== "context-transfer.updated" ||
        event.payload.resolution?.strategy !== "portable_context"
      )
        return [event];
      if (event.payload.status === "consumed") return [];
      return [
        {
          ...event,
          payload: {
            ...event.payload,
            sourcePoint: { threadId },
            resolution: {
              strategy: "portable_context",
              contextHandoffId: event.payload.resolution.contextHandoffId,
            },
          },
        },
      ];
    });

  const secondAccount = {
    ...CLAUDE_MODEL_SELECTION,
    instanceId: ProviderInstanceId.make("claude-second-account"),
  };
  const replacementFixture = Effect.fnUntraced(function* (
    name: string,
    failResumeOnce: Ref.Ref<boolean>,
    failForcedNativeThreadOnce: Ref.Ref<boolean>,
    capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const read = orchestrator.getThreadProjection(threadId);
    const send = (text: string, modelSelection: ModelSelection = CLAUDE_MODEL_SELECTION) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${name}:${text}`),
        threadId,
        messageId: MessageId.make(`${name}:${text}`),
        createdBy: "user",
        creationSource: "web",
        text,
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${name}:create`),
      threadId,
      projectId,
      createdBy: "user",
      creationSource: "web",
      title: name,
      modelSelection: CLAUDE_MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    const complete = (text: string) =>
      Effect.gen(function* () {
        yield* send(text);
        yield* worker.drain();
        yield* waitForIdle(threadId);
        yield* worker.drain();
      });
    yield* complete("Request first");
    const hold = (text: string, selection?: ModelSelection) =>
      send(text, selection).pipe(Effect.andThen(recovery.recover));
    const loseSession = Effect.gen(function* () {
      const { providerThreads, runs } = yield* read;
      yield* orchestrator.dispatch({
        type: "provider-session.detach",
        commandId: CommandId.make(`${name}:detach:${runs.length}`),
        threadId,
        providerSessionId: providerThreads[0]!.providerSessionId!,
      });
      yield* worker.drain();
      yield* Ref.set(failResumeOnce, true);
    });
    const interrupt = Effect.fnUntraced(function* (
      point: "unstored" | "stored" | "committed" | "legacy",
    ) {
      yield* loseSession;
      const possiblySent = point === "committed" || point === "legacy";
      yield* send(possiblySent ? "Request unconfirmed" : "Request held");
      const heldRunId = (yield* read).runs.at(-1)!.id;
      const stopped = yield* Deferred.make<void>();
      const write = eventSink.writeIfRunCurrent;
      using _intercept = rs.spyOn(eventSink, "writeIfRunCurrent").mockImplementation((input) => {
        const halt = input.events.some((e) =>
          point === "stored" || point === "unstored"
            ? e.type === "context-handoff.updated"
            : e.type === "run.updated" && e.payload.status === "running",
        );
        const events = point === "legacy" ? legacyReplacementEvents(input.events) : input.events;
        if (halt && point === "unstored")
          return Deferred.succeed(stopped, undefined).pipe(Effect.andThen(Effect.never));
        const commit = write({ ...input, events });
        return halt
          ? commit.pipe(
              Effect.andThen(Deferred.succeed(stopped, undefined)),
              Effect.andThen(Effect.never),
            )
          : commit;
      });
      const dying = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(stopped);
      yield* Fiber.interrupt(dying);
      yield* recovery.recover;
      const recovered = yield* read;
      assert.equal(
        recovered.runs.find((r) => r.id === heldRunId)?.status,
        possiblySent ? "cancelled" : "queued",
      );
      return recovered;
    });
    const rollbackTo = Effect.fnUntraced(function* (ordinal: number) {
      const checkpoint = (yield* read).checkpoints.find(
        (c) => c.appRunOrdinal === ordinal && c.status === "ready",
      )!;
      yield* orchestrator.dispatch({
        type: "checkpoint.rollback",
        commandId: CommandId.make(`${name}:rollback`),
        threadId,
        scopeId: checkpoint.scopeId,
        checkpointId: checkpoint.id,
        restoreFiles: false,
      });
      yield* worker.drain();
    });
    const startWorker = EffectWorker.runDaemon.pipe(Effect.forkScoped);
    const resume = orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make(name + ":resume"),
      threadId,
    });
    const startQueued = Effect.fnUntraced(function* (runId: RunId) {
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(name + ":" + runId),
        threadId,
        runId,
      });
      yield* orchestrator.streamStoredEvents.pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === runId &&
            event.payload.status === "completed",
        ),
        Stream.runHead,
      );
    });
    const turns = waitForIdle(threadId).pipe(Effect.andThen(Ref.get(capturedTurns)));
    return {
      read,
      send,
      complete,
      hold,
      loseSession,
      rollbackTo,
      interrupt,
      startWorker,
      resume,
      startQueued,
      turns,
      worker,
      orchestrator,
      eventSink,
      failForcedNativeThreadOnce,
    };
  });
  const withReplacement = <E, R>(
    name: string,
    body: (
      fixture: Effect.Success<ReturnType<typeof replacementFixture>>,
    ) => Effect.Effect<void, E, R>,
    {
      brokenRun,
      resumesBrokenThreads,
      rollback = "truncates",
    }: {
      brokenRun?: number;
      resumesBrokenThreads?: true;
      rollback?: "truncates" | "forks" | "replaces_native_thread";
    } = {},
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(name);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const failForcedNativeThreadOnce = yield* Ref.make(false);
        const nativeThreadGeneration = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
          [
            ...[CLAUDE_MODEL_SELECTION, secondAccount].map((modelSelection) =>
              makeTestAdapter({
                instanceId: modelSelection.instanceId,
                driver: CLAUDE_DRIVER,
                capabilities: ClaudeProviderCapabilities,
                modelSelection,
                responseByRunOrdinal: {},
                capturedTurns,
                failResumeOnce,
                failForcedNativeThreadOnce,
                nativeThreadGeneration,
                rollback,
                ...(brokenRun === undefined ? {} : { brokenRunOrdinals: new Set([brokenRun]) }),
                ...(resumesBrokenThreads ? { resumesBrokenThreads } : {}),
              }),
            ),
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilities,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
            }),
          ],
          {
            continuationKeys: {
              [CLAUDE_MODEL_SELECTION.instanceId]: "shared",
              [secondAccount.instanceId]: "shared",
            },
          },
        );
        yield* replacementFixture(
          name,
          failResumeOnce,
          failForcedNativeThreadOnce,
          capturedTurns,
        ).pipe(
          Effect.flatMap(body),
          Effect.scoped,
          Effect.provide(
            ProviderRuntimeRecoveryService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(IdAllocator.layer, ServerSettings.layerTest(), layerRegistry),
              ),
              Layer.provide(SqlitePersistence.layerMemory),
              Layer.provide(SecureRandom.layerWebCrypto),
              Layer.provideMerge(
                ProviderReplayHarness.layerWithRegistry(
                  {
                    name,
                    runtimePolicyOverride: {
                      cwd,
                      approvalPolicy: "never",
                      sandboxPolicy: { type: "readOnly" },
                    },
                  },
                  layerRegistry,
                  { runEffectWorker: false },
                ),
              ),
            ),
          ),
        );
      }),
    );

  it.live.each([
    ["a newer message", false],
    ["a message that was already held", true],
  ] as const)("retells the whole conversation when %s ran before a held run", ([, alreadyHeld]) =>
    withReplacement(
      `stored-summary-${alreadyHeld ? "held" : "newer"}`,
      ({ hold, interrupt, startWorker, startQueued, resume, send, turns: settled, read }) =>
        Effect.gen(function* () {
          if (alreadyHeld) yield* hold("Request other");
          const held = yield* interrupt("stored");
          const heldRunId = held.runs.at(-1)!.id;
          yield* startWorker;
          if (alreadyHeld) {
            yield* startQueued(held.runs[1]!.id);
            yield* resume;
          } else yield* send("Request other");
          const turns = yield* settled;
          assert.deepEqual(
            turns.map(({ text }) => text.split("\n").at(-1)),
            ["Request first", "Request other", "Request held"],
          );
          const { text } = turns[2]!;
          assert.notEqual(turns[2]!.nativeThreadId, turns[1]!.nativeThreadId);
          assert.deepEqual(text.match(/^(?:Request \w+|claudeAgent response for run \d)$/gm), [
            "Request first",
            "claudeAgent response for run 1",
            "Request other",
            `claudeAgent response for run ${alreadyHeld ? 2 : 3}`,
            "Request held",
          ]);
          const summaries = (yield* read).contextHandoffs.filter(
            ({ targetRunId }) => targetRunId === heldRunId,
          );
          assert.deepEqual(
            summaries.map(({ status }) => status),
            ["superseded", "ready"],
          );
        }),
      { brokenRun: alreadyHeld ? 2 : 3 },
    ),
  );

  it.live.each([
    ["another message", "committed", CLAUDE_MODEL_SELECTION],
    ["a provider switch and return", "committed", CODEX_MODEL_SELECTION],
    ["a compatible account move", "stored", secondAccount],
    ["a compatible account move after commit", "committed", secondAccount],
  ] as const)("delivers replacement history exactly once across %s", ([name, point, selection]) =>
    withReplacement(name, ({ interrupt, startWorker, send, turns }) =>
      Effect.gen(function* () {
        yield* interrupt(point);
        yield* startWorker;
        yield* send("Request other", selection);
        if (point === "committed") {
          // The unconfirmed prompt is not retried automatically after the running write.
          assert.lengthOf(yield* turns, 2);
          yield* send("Request held");
        }
        const [first, other, held] = yield* turns;
        assert.equal(other!.modelSelection.instanceId, selection.instanceId);
        assert.notEqual(first!.nativeThreadId, other!.nativeThreadId);
        assert.equal(held!.modelSelection.instanceId, CLAUDE_MODEL_SELECTION.instanceId);
        const switched = selection === CODEX_MODEL_SELECTION;
        if (switched) assert.include(held!.text, "codex response for run 3");
        else assert.equal(other!.nativeThreadId, held!.nativeThreadId);
        for (const text of ["Request first", "claudeAgent response for run 1"]) {
          assert.lengthOf(other!.text.split(text), 2);
          assert.lengthOf(held!.text.split(text), switched ? 2 : 1);
        }
        assert.notInclude(other!.text, "Request held");
        assert.lengthOf(held!.text.split("Request held"), 2);
      }),
    ),
  );

  it.live(
    "delivers deferred history when a compatible account moves back after a slash command",
    () =>
      withReplacement(
        "deferred-account",
        ({ hold, interrupt, read, startWorker, startQueued, send, turns, eventSink }) =>
          Effect.gen(function* () {
            yield* hold("Request ahead");
            const before = yield* interrupt("committed");
            // The provider retries startup under a new ID before the queued account takes over.
            const row = before.providerThreads[0]!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("deferred-account:copy"),
                  type: "provider-thread.updated",
                  threadId,
                  driver: row.driver,
                  providerInstanceId: row.providerInstanceId,
                  occurredAt: row.updatedAt,
                  payload: {
                    ...row,
                    nativeThreadRef: {
                      ...row.nativeThreadRef!,
                      nativeId: "claudeAgent:startup-retry",
                    },
                  },
                },
              ],
            });
            yield* hold("/goal ship it", secondAccount);
            const slashRunId = (yield* read).runs.at(-1)!.id;
            yield* startWorker;
            yield* startQueued(slashRunId);
            yield* startQueued(before.runs[1]!.id);
            yield* turns;
            yield* send("Request held");
            const [first, slash, ahead, held] = yield* turns;
            assert.notEqual(slash!.nativeThreadId, first!.nativeThreadId);
            assert.equal(slash!.nativeThreadId, held!.nativeThreadId);
            assert.equal(slash!.text, "/goal ship it");
            assert.equal(ahead!.nativeThreadId, slash!.nativeThreadId);
            assert.lengthOf(ahead!.text.split("Request first"), 2);
            assert.notInclude(held!.text, "Request first");
          }),
      ),
  );

  it.live("resumes a legacy replacement after another queued run breaks it", () =>
    withReplacement(
      "legacy-replacement",
      ({ hold, interrupt, startWorker, startQueued, send, turns, read }) =>
        Effect.gen(function* () {
          yield* hold("Request other");
          yield* hold("Request separate");
          const before = yield* interrupt("legacy");
          assert.equal(before.contextTransfers[0]!.status, "resolved_portable");
          yield* startWorker;
          yield* startQueued(before.runs[1]!.id);
          assert.equal((yield* read).providerThreads[0]!.status, "error");
          yield* startQueued(before.runs[2]!.id);
          yield* turns;
          yield* send("Request held");
          const [, other, separate, held] = yield* turns;
          assert.equal(other!.nativeThreadId, separate!.nativeThreadId);
          assert.equal(other!.nativeThreadId, held!.nativeThreadId);
          assert.include(other!.text, "Request first");
          assert.notInclude(held!.text, "Request first");
        }),
      // Starting the queued request moves it past the unconfirmed fourth run.
      { brokenRun: 5, resumesBrokenThreads: true },
    ),
  );

  it.live.each([
    ["equal", "stored", 0],
    ["backward", "stored", -5000],
    ["equal", "committed", 0],
    ["backward", "committed", -5000],
  ] as const)(
    "excludes rewound messages with %s timestamps after history was %s",
    ([name, point, delta]) =>
      withReplacement(
        "rewind-" + name + point,
        ({ complete, interrupt, rollbackTo, read, startWorker, resume, send, turns }) =>
          Effect.gen(function* () {
            yield* complete("Request discard");
            const instant = DateTime.toEpochMillis(yield* DateTime.now);
            using clock = rs.spyOn(Date, "now").mockReturnValue(instant);
            yield* interrupt(point);
            clock.mockReturnValue(instant + delta);
            yield* rollbackTo(1);
            assert.equal((yield* read).runs[1]!.status, "rolled_back");
            yield* startWorker;
            yield* point === "committed" ? send("Request after edit") : resume;
            const [original, , retried] = yield* turns;
            const text = retried!.text;
            // Truncation may restore the checkpoint's original session, which still holds run 1.
            if (retried!.nativeThreadId === original!.nativeThreadId)
              assert.notInclude(text, "Request first");
            else assert.include(text, "Request first");
            assert.notInclude(text, "Request discard");
            assert.notInclude(text, "response for run 2");
          }),
      ),
  );

  it.live("keeps owed history when the clock moved back before replacement", () =>
    withReplacement("replacement-clock", ({ interrupt, startWorker, send, turns }) =>
      Effect.gen(function* () {
        using _clock = rs.spyOn(Date, "now").mockReturnValue(0);
        yield* interrupt("committed");
        yield* startWorker;
        yield* send("Request next");
        assert.include((yield* turns)[1]!.text, "Request first");
      }),
    ),
  );

  it.live("refreshes a stored summary when a steer arrives for an earlier run", () =>
    withReplacement("replacement-steer", ({ interrupt, eventSink, startWorker, resume, turns }) =>
      Effect.gen(function* () {
        const before = yield* interrupt("stored");
        const original = before.turnItems.find(
          (item) => item.type === "user_message" && item.runId === before.runs[0]!.id,
        );
        if (original?.type !== "user_message") return yield* Effect.die("Missing original prompt");
        const now = yield* DateTime.now;
        // Late ingestion changes the earlier run's history without changing either run timestamp.
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("late-steer"),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...original,
                id: TurnItemId.make("late-steer"),
                messageId: MessageId.make("late-steer"),
                ordinal: original.ordinal + 1,
                inputIntent: "steer",
                text: "Late steer",
                updatedAt: now,
              },
            },
          ],
        });
        yield* startWorker;
        yield* resume;
        assert.lengthOf((yield* turns)[1]!.text.split("Late steer"), 2);
      }),
    ),
  );

  it.live("refuses to compact a replacement still waiting for the held run's history", () =>
    withReplacement("replacement-compact", ({ interrupt, startWorker, send, turns, read }) =>
      Effect.gen(function* () {
        yield* interrupt("committed");
        yield* startWorker;
        yield* send("/compact");
        assert.lengthOf(yield* turns, 1);
        yield* send("Request held");
        const captured = yield* turns;
        assert.lengthOf(captured, 2);
        assert.include(captured[1]!.text, "Request first");
        assert.include(captured[1]!.text, "Request held");
        assert.isTrue(
          (yield* read).turnItems.some(
            (item) => item.type === "compaction" && item.status === "failed",
          ),
        );
      }),
    ),
  );

  it.live("delivers only the missing prefix after two slash commands on a replacement", () =>
    withReplacement("replacement-prefix", ({ loseSession, complete, turns }) =>
      Effect.gen(function* () {
        yield* loseSession;
        yield* complete("/goal ship it");
        yield* complete("/goal check it");
        yield* complete("Request fourth");
        const [original, first, second, prompt] = yield* turns;
        assert.notEqual(first!.nativeThreadId, original!.nativeThreadId);
        assert.equal(prompt!.nativeThreadId, first!.nativeThreadId);
        assert.equal(prompt!.nativeThreadId, second!.nativeThreadId);
        assert.lengthOf(prompt!.text.split("Request first"), 2);
        assert.include(prompt!.text, "claudeAgent response for run 1");
        assert.notInclude(prompt!.text, "/goal");
        assert.notInclude(prompt!.text, "response for run 2");
        assert.notInclude(prompt!.text, "response for run 3");
      }),
    ),
  );

  it.live("keeps an empty replacement marker when its retry cannot open a session", () =>
    withReplacement(
      "empty-replacement-open-failure",
      ({
        eventSink,
        failForcedNativeThreadOnce,
        loseSession,
        read,
        send,
        startWorker,
        turns,
        worker,
      }) =>
        Effect.gen(function* () {
          yield* loseSession;
          const before = (yield* read).providerThreads[0]!;
          const source = before.nativeThreadRef!.nativeId!;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("empty-replacement-open-failure:early"),
                type: "provider-thread.updated",
                threadId,
                driver: before.driver,
                providerInstanceId: before.providerInstanceId,
                occurredAt: before.updatedAt,
                payload: {
                  ...before,
                  status: "idle",
                  handoffIds: [],
                  updatedAt: before.updatedAt,
                  nativeThreadRef: { ...before.nativeThreadRef!, nativeId: "empty-replacement" },
                  nativeHistory: { origin: source, replacing: source },
                },
              },
            ],
          });
          yield* Ref.set(failForcedNativeThreadOnce, true);
          yield* send("Request second");
          yield* worker.drain();
          const failed = (yield* read).providerThreads[0]!;
          assert.equal(failed.status, "error");
          assert.deepEqual(failed.nativeHistory, { origin: source, replacing: source });
          assert.equal(failed.nativeThreadRef?.nativeId, "empty-replacement");
          yield* startWorker;
          yield* waitForIdle(threadId);
          yield* worker.drain();
          const [, second] = yield* turns;
          assert.equal(second!.nativeThreadId, "empty-replacement");
          assert.include(second!.text, "Request first");
          assert.include(second!.text, "claudeAgent response for run 1");
        }),
    ),
  );

  it.live("refreshes a stored reply edited without adding an item or changing the run", () =>
    withReplacement("replacement-edit", ({ interrupt, eventSink, startWorker, resume, turns }) =>
      Effect.gen(function* () {
        const before = yield* interrupt("stored");
        const reply = before.turnItems.find((item) => item.type === "assistant_message")!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("replacement-edit:reply"),
              type: "turn-item.updated",
              threadId,
              occurredAt: reply.updatedAt,
              payload: { ...reply, text: "Revised answer" },
            },
          ],
        });
        yield* startWorker;
        yield* resume;
        const held = (yield* turns)[1]!;
        assert.include(held.text, "Revised answer");
        assert.notInclude(held.text, "claudeAgent response for run 1");
      }),
    ),
  );

  it.live.each(["/goal ship it", "/compact"] as const)(
    "delivers the history owed to a %s session after a rollback forks that session",
    (command) =>
      withReplacement(
        "fork-owed",
        ({ complete, loseSession, rollbackTo, turns }) =>
          Effect.gen(function* () {
            yield* loseSession;
            yield* complete(command); // opens a new session, still owed "Request first"
            yield* complete("Request third"); // takes the history
            yield* rollbackTo(2); // "Edit" on Request third
            yield* complete("Request fourth");
            const [, , third, fourth] = yield* turns;
            assert.include(third!.text, "Request first");
            assert.notEqual(fourth!.nativeThreadId, third!.nativeThreadId);
            assert.lengthOf(fourth!.text.split("Request first"), 2);
            assert.include(fourth!.text, "claudeAgent response for run 1");
            assert.notInclude(fourth!.text, "Request third");
          }),
        { rollback: "forks" },
      ),
  );

  // A summary stored for a replacement that never started must not go to a rollback fork,
  // which already holds the kept conversation. OpenCode's rollback snapshot reports the row idle.
  it.live("does not send a stored summary to a rollback fork that holds the prefix", () =>
    withReplacement(
      "fork-stored",
      ({ complete, interrupt, orchestrator, read, rollbackTo, startWorker, turns, send }) =>
        Effect.gen(function* () {
          yield* complete("Request second");
          const held = yield* interrupt("stored");
          yield* orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("fork-stored:cancel"),
            threadId,
            runId: held.runs.at(-1)!.id,
          });
          yield* rollbackTo(1);
          assert.equal((yield* read).providerThreads[0]!.status, "idle");
          yield* startWorker;
          yield* send("Request fourth");
          yield* waitForIdle(threadId);
          assert.equal((yield* turns).at(-1)!.text, "Request fourth");
        }),
      { rollback: "forks" },
    ),
  );

  // The live conversation can move to a new native ID without an attempt naming it: background
  // compaction installs a compacted copy, and Claude's start-up retry opens under a new ID.
  it.live("does not replay history into a healthy session that got a new native ID", () =>
    withReplacement("moved-held", ({ eventSink, read, hold, startWorker, resume, turns }) =>
      Effect.gen(function* () {
        const row = (yield* read).providerThreads[0]!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("moved-held:row"),
              type: "provider-thread.updated",
              threadId,
              driver: row.driver,
              providerInstanceId: row.providerInstanceId,
              occurredAt: row.updatedAt,
              payload: {
                ...row,
                nativeThreadRef: {
                  ...row.nativeThreadRef!,
                  nativeId: "claudeAgent:compacted-copy",
                },
              },
            },
          ],
        });
        yield* hold("Request held");
        yield* startWorker;
        yield* resume;
        const held = (yield* turns).at(-1)!;
        assert.equal(held.nativeThreadId, "claudeAgent:compacted-copy");
        assert.equal(held.text, "Request held");
      }),
    ),
  );

  it.live.each(["/goal ship it", "/compact"] as const)(
    "keeps the history owed to a %s session when a later replacement is rolled back",
    (command) =>
      withReplacement("rollback-owed", ({ complete, loseSession, read, rollbackTo, turns }) =>
        Effect.gen(function* () {
          yield* loseSession;
          yield* complete(command);
          yield* loseSession;
          yield* complete("Request third");
          const before = yield* read;
          assert.isUndefined(before.contextHandoffs[0]!.delivery);
          yield* rollbackTo(2);
          const restored = (yield* read).providerThreads[0]!;
          assert.equal(restored.nativeHistory?.origin, restored.nativeThreadRef?.nativeId);
          yield* complete("Request fourth");
          yield* complete("Request fifth");
          const [, slash, third, fourth, fifth] = yield* turns;
          assert.notEqual(third!.nativeThreadId, slash!.nativeThreadId);
          assert.include(third!.text, "Request first");
          assert.equal(fourth!.nativeThreadId, slash!.nativeThreadId);
          assert.lengthOf(fourth!.text.split("Request first"), 2);
          assert.include(fourth!.text, "claudeAgent response for run 1");
          assert.notInclude(fourth!.text, "Request third");
          assert.notInclude(fourth!.text, command);
          assert.notInclude(fifth!.text, "Request first");
        }),
      ),
  );

  it.live("does not replay the kept prefix when a held prompt resumes a rollback fork", () =>
    withReplacement(
      "held-fork",
      ({ complete, rollbackTo, hold, startWorker, resume, turns }) =>
        Effect.gen(function* () {
          yield* complete("Request discard");
          yield* rollbackTo(1);
          yield* hold("Request held");
          yield* startWorker;
          yield* resume;
          const [original, , held] = yield* turns;
          assert.notEqual(held!.nativeThreadId, original!.nativeThreadId);
          assert.equal(held!.text, "Request held");
        }),
      { rollback: "replaces_native_thread" },
    ),
  );

  it.live.each(["stored", "unstored"] as const)(
    "delivers history after an early usage report with the summary %s",
    (point) =>
      withReplacement(
        `early-usage-${point}`,
        ({ interrupt, eventSink, startWorker, resume, turns, read }) =>
          Effect.gen(function* () {
            const before = yield* interrupt(point);
            const row = before.providerThreads[0]!;
            const ref = row.nativeThreadRef!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("early-usage:report"),
                  type: "provider-thread.updated",
                  threadId,
                  driver: row.driver,
                  providerInstanceId: row.providerInstanceId,
                  occurredAt: row.updatedAt,
                  payload: {
                    ...row,
                    status: "idle",
                    handoffIds: [],
                    nativeThreadRef: { ...ref, nativeId: ref.nativeId!.replace(/:0$/, ":1") },
                  },
                },
              ],
            });
            yield* startWorker;
            yield* resume;
            const held = (yield* turns)[1]!;
            assert.notEqual(held.nativeThreadId, ref.nativeId);
            assert.lengthOf(held.text.split("Request first"), 2);
            assert.include(held.text, "claudeAgent response for run 1");
            const transfer = (yield* read).contextTransfers.at(-1);
            if (point === "stored") assert.equal(transfer?.id, before.contextTransfers.at(-1)!.id);
            assert.equal(transfer?.status, "consumed");
            assert.equal(
              transfer?.resolution?.strategy === "portable_context" &&
                transfer.resolution.recovery?.nativeThreadId,
              held.nativeThreadId,
            );
          }),
      ),
  );

  it.live("never resumes a session main abandoned while restarting a running turn", () =>
    withReplacement("legacy-restart", ({ interrupt, eventSink, startWorker, resume, turns }) =>
      Effect.gen(function* () {
        const before = yield* interrupt("stored");
        const run = before.runs.at(-1)!;
        const attempt = before.attempts.find((a) => a.id === run.activeAttemptId)!;
        const transfer = before.contextTransfers.at(-1)!;
        const base = { threadId, occurredAt: transfer.updatedAt };
        yield* eventSink.write({
          events: [
            ...legacyReplacementEvents([
              {
                ...base,
                id: EventId.make("legacy-restart:transfer"),
                type: "context-transfer.updated",
                payload: transfer,
              },
            ]),
            {
              ...base,
              id: EventId.make("legacy-restart:active"),
              type: "run-attempt.updated",
              payload: { ...attempt, attemptOrdinal: attempt.attemptOrdinal + 1 },
            },
            {
              ...base,
              id: EventId.make("legacy-restart:earlier"),
              type: "run-attempt.updated",
              payload: {
                ...attempt,
                id: RunAttemptId.make("legacy-restart:old-attempt"),
                status: "superseded",
                nativeThreadId: before.providerThreads[0]!.nativeThreadRef!.nativeId!,
              },
            },
          ],
        });
        yield* startWorker;
        yield* resume;
        const [first, held] = yield* turns;
        assert.notEqual(held!.nativeThreadId, first!.nativeThreadId);
        assert.lengthOf(held!.text.split("Request first"), 2);
      }),
    ),
  );

  // A slash command leaves its fresh session's summary for the next prompt, so that session waits
  // for history without having been abandoned.
  it.live.each([
    ["breaks", true, false, false],
    ["breaks before upgrading", true, false, true],
    ["is lost during start", true, true, false],
    ["fails to resume and to be replaced once", false, false, false],
  ] as const)("resumes a slash command's fresh session after it %s", ([, breaks, lost, legacy]) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const loseNativeSessionOnce = yield* Ref.make(false);
      const failResumeOnce = yield* Ref.make(false);
      const failForcedNativeThreadOnce = yield* Ref.make(false);
      yield* unverifiedReplacementHarness(
        `slash-session-${breaks ? "broken" : "retried"}`,
        [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            loseNativeSessionOnce,
            failForcedNativeThreadOnce,
            nativeThreadGeneration: yield* Ref.make(0),
            ...(breaks
              ? { brokenRunOrdinals: new Set([2]), resumesBrokenThreads: true as const }
              : {}),
          }),
        ],
        ({ orchestrator, worker, dispatchRequest }) =>
          Effect.gen(function* () {
            const settle = waitForIdle(threadId).pipe(
              Effect.andThen(worker.drain()),
              Effect.andThen(orchestrator.getThreadProjection(threadId)),
            );
            const closeSession = Effect.gen(function* () {
              const { providerThreads, runs } = yield* settle;
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`slash-session:detach:${runs.length}`),
                threadId,
                providerSessionId: providerThreads[0]!.providerSessionId!,
              });
              yield* worker.drain();
            });
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            if (lost) yield* settle;
            else yield* closeSession;
            yield* Ref.set(lost ? loseNativeSessionOnce : failResumeOnce, true);
            const sink = yield* EventSink.EventSinkV2;
            const write = sink.writeIfRunCurrent;
            const old = legacy
              ? rs
                  .spyOn(sink, "writeIfRunCurrent")
                  .mockImplementation((input) =>
                    write({ ...input, events: legacyReplacementEvents(input.events) }),
                  )
              : undefined;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("slash-session:command"),
              threadId,
              messageId: MessageId.make("slash-session:command"),
              createdBy: "user",
              creationSource: "web",
              text: "/goal ship it",
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            const waiting = yield* settle;
            old?.mockRestore();
            assert.equal(waiting.providerThreads[0]!.status, breaks ? "error" : "idle");
            assert.equal(
              waiting.contextTransfers[0]!.status,
              legacy ? "resolved_portable" : "consumed",
            );
            assert.isUndefined(waiting.contextHandoffs[0]!.delivery);
            yield* closeSession;
            if (!breaks) {
              yield* Ref.set(failResumeOnce, true);
              yield* Ref.set(failForcedNativeThreadOnce, true);
            }
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* settle;
            const turns = yield* Ref.get(capturedTurns);
            assert.lengthOf(turns, 3);
            assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
            assert.equal(turns[2]!.nativeThreadId, turns[1]!.nativeThreadId);
            assert.lengthOf(turns[2]!.text.split("\nRequest 1"), 2);
          }),
      );
    }),
  );

  it.live(
    "gives the agent the kept conversation after an empty ACP rollback whose first resume and replacement both fail",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const failForcedNativeThreadOnce = yield* Ref.make(false);
        yield* unverifiedReplacementHarness(
          "empty-acp-rollback-retry",
          [
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilities,
              modelSelection: GROK_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              injectedHistory,
              failResumeOnce,
              failForcedNativeThreadOnce,
              nativeThreadGeneration: yield* Ref.make(0),
              rollback: "replaces_native_thread",
            }),
          ],
          ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
            Effect.gen(function* () {
              const read = orchestrator.getThreadProjection(threadId);
              yield* dispatchRequest(1, GROK_MODEL_SELECTION);
              yield* awaitSettled(1);
              yield* dispatchRequest(2, GROK_MODEL_SELECTION);
              yield* awaitSettled(2);
              const checkpoint = (yield* read).checkpoints.find(
                ({ appRunOrdinal, status }) => appRunOrdinal === 1 && status === "ready",
              )!;
              const rollbackId = CommandId.make("empty-acp-rollback-retry:rollback");
              yield* orchestrator.dispatch({
                type: "checkpoint.rollback",
                commandId: rollbackId,
                threadId,
                scopeId: checkpoint.scopeId,
                checkpointId: checkpoint.id,
                restoreFiles: false,
              });
              const outbox = yield* EffectOutbox.EffectOutboxV2;
              const effects = yield* outbox.listByCommandId(rollbackId);
              yield* Effect.forEach(effects, (effect) => outbox.awaitSettled(effect.id));
              const rolledBack = yield* read;
              assert.deepEqual(
                rolledBack.runs.map(({ status }) => status),
                ["completed", "rolled_back"],
              );
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make("empty-acp-rollback-retry:detach"),
                threadId,
                providerSessionId: rolledBack.providerThreads[0]!.providerSessionId!,
              });
              yield* worker.drain();
              yield* Ref.set(failResumeOnce, true);
              yield* Ref.set(failForcedNativeThreadOnce, true);
              const injectedBefore = (yield* Ref.get(injectedHistory)).length;
              yield* dispatchRequest(3, GROK_MODEL_SELECTION);
              yield* awaitSettled(3);

              assert.isFalse(yield* Ref.get(failForcedNativeThreadOnce));
              const delivered =
                (yield* Ref.get(capturedTurns)).at(-1)!.text +
                (yield* encodeJson((yield* Ref.get(injectedHistory)).slice(injectedBefore)));
              assert.include(delivered, "Request 3");
              assert.include(delivered, "Request 1", "the agent's session lacks this kept turn");
              assert.notInclude(delivered, "Request 2", "this turn was rewound");
            }),
        );
      }),
  );
});
