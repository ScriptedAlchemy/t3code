import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const threadId = ThreadId.make("steer-restart");
const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const send = (id: string, dispatchMode: "start_immediately" | "steer_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0];
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(`message:${id}`),
      text: id,
      attachments: [],
      dispatchMode:
        dispatchMode === "steer_active"
          ? { type: dispatchMode, targetRunId: active!.id }
          : { type: dispatchMode },
      createdBy: "user",
      creationSource: "web",
    });
  });

const restarts = [
  { when: "before a steer is sent", sentLater: true },
  { when: "after a steer was refused", sentLater: true },
  { when: "while a steer is being sent", sentLater: false },
  // regression: the agent can have read it just before, so sending it again could repeat it.
  { when: "before the agent recorded an accepted steer", sentLater: false },
  // Only the agent's own record shows this one was read, so it is neither sent nor reported.
  { when: "before the server stored that the agent read a steer", sentLater: false },
  { when: "after the agent read a steer", sentLater: false },
] as const;

it.live.each([
  ...restarts.map((restart) => ({ ...restart, how: "crash" as const })),
  ...restarts.map((restart) => ({ ...restart, how: "quit" as const })),
])("a server $how $when neither loses nor repeats it", ({ when, sentLater, how }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const database = SqlitePersistence.layerFromPath(
      `${yield* fileSystem.makeTempDirectoryScoped()}/state.sqlite`,
    ).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
    const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
    const steering = yield* Deferred.make<void>();
    const provider = yield* makeControlledProvider(modelSelection.instanceId, {
      beforeStart: (input) => Effect.sync(() => void started.push(input)),
      leavesSteersUnread: when !== "after the agent read a steer",
      recordsSteersAsRead: when === "before the server stored that the agent read a steer",
      onSteer: (input) =>
        when === "while a steer is being sent"
          ? Deferred.succeed(steering, undefined).pipe(Effect.andThen(Effect.never))
          : when === "after a steer was refused"
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: input.providerThread.driver,
                  providerThreadId: input.providerThread.id,
                  providerTurnId: input.providerTurnId,
                }),
              )
            : Effect.void,
    });
    /** Each call is a server of its own on the same database. */
    const server = <A, E>(
      use: Effect.Effect<
        A,
        E,
        Layer.Success<ReturnType<typeof ProviderReplayHarness.layerWithRegistry>>
      >,
    ) =>
      use.pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry({ name: "steer-restart" }, provider.layer, {
            databaseLayer: database,
            runEffectWorker: false,
          }),
        ),
      );

    yield* server(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("steer-restart"),
          title: "Steer restart",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* send("first", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* send("steer", "steer_active");
        if (when === "while a steer is being sent") {
          const delivery = yield* worker.drain().pipe(Effect.forkChild);
          yield* Deferred.await(steering);
          yield* Fiber.interrupt(delivery);
        } else if (when !== "before a steer is sent") {
          const pending = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "user_message" &&
                event.payload.messageId === "message:steer" &&
                event.payload.status ===
                  (when === "after the agent read a steer" ? "completed" : "pending"),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* worker.drain();
          yield* Fiber.join(pending);
        }
        if (how === "quit") {
          // The same order as the finalizer in serverRuntimeStartup.
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          yield* recovery.prepareForShutdown.pipe(Effect.ensuring(sessions.shutdown));
          yield* recovery.reconcile("shutdown");
        }
      }),
    );

    yield* server(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.recover;
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.isEmpty(yield* outbox.listUnsettledSteerEffectIds(threadId));

        const read = orchestrator.getThreadProjection(threadId).pipe(
          Effect.map(({ runs, turnItems }) => ({
            // A quit continues the turn it cut in a run of its own.
            runs: runs
              .filter((run) => run.restartContinuationOfRunId === undefined)
              .map((run) => [run.userMessageId, run.status]),
            notices: turnItems.filter(
              (item) =>
                item.type === "system_notice" && item.title === "Steer delivery not confirmed",
            ).length,
          })),
        );
        const cut = ["message:first", "cancelled"];
        // The restart holds the queue, as it does for every queued message, until the next send.
        const recovered = sentLater
          ? { runs: [cut, ["message:steer", "queued"]], notices: 0 }
          : { runs: [cut], notices: when.endsWith("the agent read a steer") ? 0 : 1 };
        assert.deepEqual(yield* read, recovered);
        // A second restart has nothing left to send or report.
        yield* recovery.recover;
        yield* orchestrator.recoverDelegatedTasks;
        yield* worker.drain();
        assert.deepEqual(yield* read, recovered);

        if (how === "quit") {
          const continued = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.restartContinuationOfRunId !== undefined &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* provider.finish(started.at(-1)!.runId, "completed");
          yield* Fiber.join(continued);
          yield* worker.drain();
        }

        const nextEnded = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* send("next", "start_immediately");
        yield* worker.drain();
        yield* provider.finish(started.at(-1)!.runId, "completed");
        yield* Fiber.join(nextEnded);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.deepEqual(
          started
            .map((input) => String(input.message.messageId))
            .filter((id) => !id.startsWith("message:restart-continuation:")),
          ["message:first", "message:next", ...(sentLater ? ["message:steer"] : [])],
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// The previous version recorded a new steer as `completed` and left the outbox
// effect to send it. An upgrade restart while that effect still waits must not drop it unseen.
it.live.each([
  { when: "had not sent", handedOver: false, quit: false },
  { when: "cancelled on shutdown before sending", handedOver: false, quit: true },
  { when: "was still handing over", handedOver: true, quit: false },
] as const)(
  "an upgrade restart neither loses nor repeats a steer an older server $when",
  ({ handedOver, quit }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const database = SqlitePersistence.layerFromPath(
        `${yield* fileSystem.makeTempDirectoryScoped()}/state.sqlite`,
      ).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
      const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
      const steers: Array<ProviderAdapter.ProviderAdapterSteerInput> = [];
      const handingOver = yield* Deferred.make<void>();
      const provider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: (input) => Effect.sync(() => void started.push(input)),
        leavesSteersUnread: true,
        onSteer: (input) =>
          Effect.sync(() => void steers.push(input)).pipe(
            Effect.andThen(
              handedOver
                ? Deferred.succeed(handingOver, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
            ),
          ),
      });
      const server = <A, E>(
        use: Effect.Effect<
          A,
          E,
          Layer.Success<ReturnType<typeof ProviderReplayHarness.layerWithRegistry>>
        >,
      ) =>
        use.pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry({ name: "steer-upgrade" }, provider.layer, {
              databaseLayer: database,
              runEffectWorker: false,
            }),
          ),
        );
      yield* server(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sink = yield* EventSink.EventSinkV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("steer-upgrade"),
            title: "Steer upgrade",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* send("first", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(running);
          yield* send("steer", "steer_active");
          if (handedOver) {
            // The old worker is cut while the provider call is open; its effect stays running.
            const delivery = yield* worker.drain().pipe(Effect.forkChild);
            yield* Deferred.await(handingOver);
            yield* Fiber.interrupt(delivery);
          }
          // Rewrite the item the way the previous version stored it: completed at creation,
          // with no durable permission to send.
          const item = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
            (candidate) =>
              candidate.type === "user_message" && candidate.messageId === "message:steer",
          );
          assert(item?.type === "user_message" && item.runId !== null);
          const { steerUnsent: _, ...legacy } = item;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:legacy-steer"),
                type: "turn-item.updated",
                threadId,
                runId: item.runId,
                occurredAt: item.updatedAt,
                payload: { ...legacy, status: "completed", completedAt: item.startedAt },
              },
            ],
          });
          if (quit) {
            yield* (yield* EffectOutbox.EffectOutboxV2).cancelUnsettled({
              threadId,
              effectTypes: ["provider-turn.steer"],
              reason: "Cancelled because the server shut down before the provider work completed.",
            });
          }
        }),
      );
      yield* server(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* recovery.recover;
          yield* orchestrator.recoverDelegatedTasks;
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
          const queued = runs.filter((run) => run.userMessageId === "message:steer").length;
          const notices = turnItems.filter(
            (candidate) =>
              candidate.type === "system_notice" &&
              candidate.title === "Steer delivery not confirmed",
          ).length;
          if (quit) {
            assert.isTrue(runs.find((run) => run.userMessageId === "message:steer")?.queueHeld);
            assert.equal(
              turnItems.find((i) => i.type === "user_message" && i.messageId === "message:steer")
                ?.status,
              "pending",
            );
          }
          const outcome = { steers: steers.length, queued, notices };
          // Either sent exactly once in total, or held to be sent, or the agent may have it and
          // the user is told so exactly once.
          assert.deepEqual(
            outcome,
            handedOver
              ? { steers: 1, queued: 0, notices: 1 }
              : outcome.steers === 1
                ? { steers: 1, queued: 0, notices: 0 }
                : { steers: 0, queued: 1, notices: 0 },
          );
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// A restart replaces the run's prompt with the user's typed message. A crash after that
// prompt was handed over, before the provider acknowledged it, is a typed prompt without
// an acknowledgement: never send it again, and tell the user once.
it.live.each(["crash", "quit", "crash before handover"] as const)(
  "a server %s settles only the current restart prompt",
  (how) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const database = SqlitePersistence.layerFromPath(
        `${yield* fileSystem.makeTempDirectoryScoped()}/state.sqlite`,
      ).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
      const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
      const handingOver = yield* Deferred.make<void>();
      const provider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: (input) =>
          Effect.sync(() => void started.push(input)).pipe(
            Effect.andThen(
              String(input.message.messageId) === "message:restart"
                ? Deferred.succeed(handingOver, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
            ),
          ),
      });
      const server = <A, E>(
        use: Effect.Effect<
          A,
          E,
          Layer.Success<ReturnType<typeof ProviderReplayHarness.layerWithRegistry>>
        >,
      ) =>
        use.pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry({ name: "restart-handover" }, provider.layer, {
              databaseLayer: database,
              runEffectWorker: false,
            }),
          ),
        );
      yield* server(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("restart-handover"),
            title: "Restart handover",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* send("first", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(running);
          const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("restart"),
            threadId,
            messageId: MessageId.make("message:restart"),
            text: "restart",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: active.id },
            createdBy: "user",
            creationSource: "web",
          });
          if (how === "crash before handover") return;
          const delivery = yield* worker.drain().pipe(Effect.forkChild);
          yield* Deferred.await(handingOver);
          if (how === "quit") {
            const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
            const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
            yield* recovery.prepareForShutdown.pipe(Effect.ensuring(sessions.shutdown));
            yield* recovery.reconcile("shutdown");
          }
          yield* Fiber.interrupt(delivery);
        }),
      );
      yield* server(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* recovery.recover;
          yield* orchestrator.recoverDelegatedTasks;
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
          const outcome = {
            restartStarts: started.filter((input) => input.message.messageId === "message:restart")
              .length,
            continuations: runs.filter((run) => run.restartContinuationOfRunId !== undefined)
              .length,
            notices: turnItems.filter(
              (item) => item.type === "system_notice" && item.message.includes('"restart"'),
            ).length,
          };
          if (how === "crash before handover") {
            assert.deepEqual(outcome, { restartStarts: 0, continuations: 0, notices: 0 });
            assert.deepInclude(
              runs.find((run) => run.userMessageId === "message:restart"),
              {
                status: "queued",
                queueHeld: true,
              },
            );
          } else assert.deepEqual(outcome, { restartStarts: 1, continuations: 0, notices: 1 });
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
