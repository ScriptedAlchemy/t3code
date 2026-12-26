import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, EventId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { FeatureThreadRoutingInput } from "@t3tools/plugin-api/feature-thread-policy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import {
  activate,
  awaitProviderTurn,
  create,
  createProject,
  decodeState,
  identity,
  layerRuntime,
  plan,
  providerInstanceId,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";

const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const principal = "approval-restart-session";
const running = [["running", false]];
const held = [["queued", true]];
const waiting = [["queued", false]];

const route = (input: FeatureThreadRoutingInput) => {
  const { count } = decodeState(input.snapshot.state);
  if (input.source?.createdBy !== "user")
    return { type: "augment" as const, plan: plan(count, []) };
  const work = input.relatedWork?.find((entry) => entry.target.key === "review");
  const execution = work?.executions[0];
  if (input.command.text === "withdraw" && work !== undefined && execution !== undefined)
    return {
      type: "augment" as const,
      plan: plan(count + 1, [
        {
          type: "related-work.cancel",
          target: work.target,
          key: execution.key,
          runId: execution.runId,
        },
      ]),
    };
  return {
    type: "needs-approval" as const,
    summary: "Create the review task.",
    plan: plan(count + 1, [
      {
        type: "related-work.create",
        key: "review",
        initialExecutionKey: "initial",
        task: "Review the request.",
      },
    ]),
  };
};

/** An approved request and its child, neither of which has reached the provider. */
const setup = Effect.fn("ThreadPolicyApprovalRestart.setup")(function* (
  options: { readonly continueThreadsAfterServerUpdate?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-approval-restart-" });
  const starts: Array<ThreadId> = [];
  const provider = yield* makeControlledProvider(providerInstanceId, {
    beforeStart: ({ threadId }) => Effect.sync(() => void starts.push(threadId)),
  });
  const { initialMessage: _initialMessage, ...thread } = create("approval-restart");
  const parent = thread.threadId;
  const launch = <A, E, R>(effect: Effect.Effect<A, E, R>, plugin = true) =>
    (plugin ? Effect.asVoid(activate(route)) : Effect.void).pipe(
      Effect.andThen(effect),
      Effect.provide(
        layerRuntime(
          "approval-restart",
          undefined,
          provider.layer,
          path.join(root, "state.sqlite"),
          options,
        ),
      ),
      Effect.scoped,
    );
  const recovery = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(Layer.merge(IdAllocator.layer, ServerSettings.layerTest(options))),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const startup = Effect.gen(function* () {
    // Recovery names its command after the time, so each restart needs its own.
    yield* TestClock.adjust("1 minute");
    yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use((service) =>
      service.reconcile("startup"),
    ).pipe(Effect.provide(recovery));
    yield* (yield* Orchestrator.OrchestratorV2).recoverDelegatedTasks;
  });
  const approve = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createProject(root);
    yield* orchestrator.dispatch(thread);
    yield* orchestrator
      .dispatch(send(parent, "approval-restart:source", "Review this change"))
      .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
    const { scope } = identity(parent);
    const [proposal] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
    if (proposal === undefined) return yield* Effect.die("The proposal was not stored.");
    yield* orchestrator.respondThreadPolicyApproval(
      {
        scope,
        proposalId: proposal.id,
        digest: proposal.digest,
        decision: "approve",
        commandId: CommandId.make("approval-restart:approve"),
      },
      scopes,
      principal,
    );
    const child = (yield* orchestrator.getThreadProjection(parent)).subagents[0]?.childThreadId;
    if (child == null) return yield* Effect.die("The approved child is missing.");
    return child;
  });
  const child = yield* launch(approve);
  assert.isEmpty(starts);
  const count = (threadId: ThreadId) => starts.filter((id) => id === threadId).length;
  return { child, count, launch, parent, provider, recovery, startup };
});

let sequence = 0;
const dispatch = Effect.fnUntraced(function* (
  type: "queue.resume" | "thread.stop",
  threadId: ThreadId,
) {
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type,
    threadId,
    commandId: CommandId.make(`approval-restart:${type}:${sequence++}`),
  } as OrchestrationV2Command);
});
const resume = (threadId: ThreadId) => dispatch("queue.resume", threadId);
const drain = Effect.gen(function* () {
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
});
const read = Effect.fnUntraced(function* (threadId: ThreadId) {
  return yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
});
const states = (threadId: ThreadId) =>
  read(threadId).pipe(
    Effect.map(({ runs }) => runs.map((run) => [run.status, run.queueHeld === true])),
  );
const notices = (threadId: ThreadId) =>
  read(threadId).pipe(
    Effect.map(({ visibleTurnItems }) =>
      visibleTurnItems.flatMap(({ item }) =>
        item.type === "system_notice" && item.title === "Work not started" ? [item.message] : [],
      ),
    ),
  );
/** What clients are told each run waits for while it stays queued. */
const waitReasons = (threadId: ThreadId) =>
  read(threadId).pipe(Effect.map(({ runs }) => runs.map((run) => run.queueWaitReason)));
const onlyRun = Effect.fnUntraced(function* (threadId: ThreadId) {
  const [run] = (yield* read(threadId)).runs;
  if (run === undefined) return yield* Effect.die("The run is missing.");
  return run;
});
/** Run-end reactions happen after the command returns. */
const awaitRun = Effect.fnUntraced(function* (
  threadId: ThreadId,
  matches: (run: OrchestrationV2Run) => boolean,
) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
    Stream.filter(({ event }) => event.type === "run.updated" && matches(event.payload)),
    Stream.runHead,
  );
});
const awaitCancelled = (threadId: ThreadId) =>
  awaitRun(threadId, (run) => run.status === "cancelled");

const scenario = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect.each(["parent first", "child first", "both at once"] as const)(
  "runs approved work once after a restart, resumed %s",
  (order) =>
    scenario(
      Effect.gen(function* () {
        const { child, count, launch, parent, startup } = yield* setup();
        yield* launch(
          Effect.gen(function* () {
            yield* startup;
            assert.deepEqual([yield* states(parent), yield* states(child)], [held, held]);
            if (order === "both at once")
              yield* Effect.all([resume(child), resume(parent)], { concurrency: "unbounded" });
            else if (order === "child first") {
              yield* resume(child);
              yield* drain;
              // It waits where the user can see it, says why, and nothing has run.
              assert.deepEqual([yield* states(parent), yield* states(child)], [held, waiting]);
              assert.deepEqual(yield* waitReasons(child), ["request-queued"]);
              // The request itself is an ordinary queued item with nothing to wait for.
              assert.deepEqual(yield* waitReasons(parent), [undefined]);
              assert.deepEqual([count(parent), count(child)], [0, 0]);
              assert.isEmpty(yield* notices(child));
              yield* resume(parent);
            } else {
              yield* resume(parent);
              yield* drain;
              // A hold is the user's to release.
              assert.deepEqual([yield* states(parent), yield* states(child)], [running, held]);
              yield* resume(child);
            }
            yield* drain;
            assert.deepEqual([yield* states(parent), yield* states(child)], [running, running]);
            assert.deepEqual(
              [yield* waitReasons(parent), yield* waitReasons(child)],
              [[undefined], [undefined]],
            );
            assert.deepEqual([count(parent), count(child)], [1, 1]);
            assert.isEmpty(yield* notices(child));
          }),
        );
      }),
    ),
);

it.effect.each(["cancelled", "stopped"] as const)(
  "ends waiting work with a notice when its queued parent is %s",
  (end) =>
    scenario(
      Effect.gen(function* () {
        const { child, count, launch, parent, startup } = yield* setup();
        yield* launch(
          Effect.gen(function* () {
            yield* startup;
            yield* resume(child);
            assert.deepEqual(yield* states(child), waiting);
            if (end === "cancelled")
              yield* (yield* Orchestrator.OrchestratorV2).dispatch({
                type: "queued-run.cancel",
                commandId: CommandId.make("approval-restart:cancel"),
                threadId: parent,
                runId: (yield* onlyRun(parent)).id,
              });
            else yield* dispatch("thread.stop", parent);
            yield* drain;
            yield* awaitCancelled(child);
            assert.strictEqual((yield* onlyRun(child)).status, "cancelled");
            assert.deepEqual(yield* notices(child), [
              `This work did not run because the request it belongs to ${
                end === "stopped" ? "was stopped first" : "ended before it could start"
              }.`,
            ]);
            assert.strictEqual(count(child), 0);
          }),
        );
      }),
    ),
);

it.effect("ends held work with a notice when its parent fails before it starts", () =>
  scenario(
    Effect.gen(function* () {
      const { child, count, launch, parent, provider, startup } = yield* setup();
      yield* launch(
        Effect.gen(function* () {
          yield* startup;
          yield* resume(parent);
          yield* drain;
          const { id } = yield* onlyRun(parent);
          yield* awaitProviderTurn(parent, id);
          yield* provider.finish(id, "failed");
          yield* awaitCancelled(child);
          assert.strictEqual((yield* onlyRun(child)).status, "cancelled");
          assert.deepEqual(yield* notices(child), [
            "This work did not run because the request it belongs to failed first.",
          ]);
          assert.strictEqual(count(child), 0);
        }),
      );
    }),
  ),
);

it.effect("ends work parked for its missing plugin with a notice when its parent fails", () =>
  scenario(
    Effect.gen(function* () {
      const { child, count, launch, parent, provider, startup } = yield* setup();
      yield* launch(
        Effect.gen(function* () {
          const plugin = yield* activate(route);
          yield* startup;
          yield* resume(parent);
          yield* resume(child);
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).runOnce();
          const { id } = yield* onlyRun(parent);
          yield* awaitProviderTurn(parent, id);
          yield* Scope.close(plugin, Exit.void);
          yield* drain;
          assert.deepEqual(yield* states(child), [["starting", false]]);
          yield* provider.finish(id, "failed");
          yield* awaitCancelled(child);
          assert.deepEqual(yield* notices(child), [
            "This work did not run because the request it belongs to failed first.",
          ]);
          assert.strictEqual(count(child), 0);
        }),
        false,
      );
    }),
  ),
);

it.effect("leaves nothing queued and no notice when its policy withdraws the work", () =>
  scenario(
    Effect.gen(function* () {
      const { child, count, launch, parent, startup } = yield* setup();
      yield* launch(
        Effect.gen(function* () {
          yield* startup;
          yield* resume(parent);
          yield* drain;
          yield* awaitProviderTurn(parent, (yield* onlyRun(parent)).id);
          yield* (yield* Orchestrator.OrchestratorV2).dispatch(
            send(parent, "approval-restart:withdraw", "withdraw"),
          );
          yield* awaitCancelled(child);
          assert.strictEqual((yield* onlyRun(child)).status, "cancelled");
          assert.isEmpty(yield* notices(child));
          assert.strictEqual(count(child), 0);
        }),
      );
    }),
  ),
);

it.effect("says the work itself was stopped when the user stops it while it waits", () =>
  scenario(
    Effect.gen(function* () {
      const { child, count, launch, parent, startup } = yield* setup();
      yield* launch(
        Effect.gen(function* () {
          yield* startup;
          yield* resume(child);
          assert.deepEqual(yield* states(child), waiting);
          assert.deepEqual(yield* waitReasons(child), ["request-queued"]);
          yield* dispatch("thread.stop", child);
          assert.strictEqual((yield* onlyRun(child)).status, "cancelled");
          assert.deepEqual(yield* notices(child), [
            "This work did not run because it was stopped first.",
          ]);
          yield* resume(parent);
          yield* drain;
          assert.deepEqual(yield* notices(child), [
            "This work did not run because it was stopped first.",
          ]);
          assert.deepEqual([(yield* onlyRun(parent)).status, count(child)], ["running", 0]);
        }),
      );
    }),
  ),
);

it.effect("says the request no longer allows the work when its thread was settled", () =>
  scenario(
    Effect.gen(function* () {
      const { child, count, launch, parent, startup } = yield* setup();
      yield* launch(
        Effect.gen(function* () {
          yield* startup;
          const { thread } = yield* read(parent);
          const now = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("approval-restart:settled"),
                type: "thread.metadata-updated",
                threadId: parent,
                occurredAt: now,
                payload: { ...thread, settledOverride: "settled", settledAt: now },
              },
            ],
          });
          yield* resume(child);
          assert.strictEqual((yield* onlyRun(child)).status, "cancelled");
          assert.deepEqual(yield* notices(child), [
            "This work did not run because the request it belongs to no longer allows it.",
          ]);
          assert.strictEqual(count(child), 0);
        }),
      );
    }),
  ),
);

it.effect("a second restart while work waits holds it again and still runs it once", () =>
  scenario(
    Effect.gen(function* () {
      const { child, count, launch, parent, startup } = yield* setup();
      yield* launch(startup.pipe(Effect.andThen(resume(child))));
      yield* launch(
        Effect.gen(function* () {
          yield* startup;
          assert.deepEqual([yield* states(parent), yield* states(child)], [held, held]);
          // Its request is still queued, so the restart keeps the reason it waits.
          assert.deepEqual(yield* waitReasons(child), ["request-queued"]);
          assert.isEmpty(yield* notices(child));
          yield* resume(child);
          yield* resume(parent);
          yield* drain;
          assert.deepEqual([yield* states(parent), yield* states(child)], [running, running]);
          assert.deepEqual(yield* waitReasons(child), [undefined]);
          assert.deepEqual([count(parent), count(child)], [1, 1]);
        }),
      );
    }),
  ),
);

it.effect("a crash between the parent's start and waking its child loses neither", () =>
  scenario(
    Effect.gen(function* () {
      const { child, count, launch, parent, startup } = yield* setup();
      yield* launch(
        Effect.gen(function* () {
          yield* startup;
          yield* resume(parent);
          // The state that crash leaves: the parent is starting and its released child still queued.
          const run = yield* onlyRun(child);
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("approval-restart:released"),
                type: "run.updated",
                threadId: child,
                runId: run.id,
                occurredAt: yield* DateTime.now,
                payload: { ...run, queueHeld: false },
              },
            ],
          });
          assert.strictEqual((yield* onlyRun(parent)).status, "starting");
          assert.deepEqual(yield* states(child), waiting);
        }),
      );
      yield* launch(
        Effect.gen(function* () {
          yield* startup;
          assert.deepEqual([yield* states(parent), yield* states(child)], [held, held]);
          yield* resume(child);
          yield* resume(parent);
          yield* drain;
          assert.deepEqual([yield* states(parent), yield* states(child)], [running, running]);
          assert.deepEqual([count(parent), count(child)], [1, 1]);
        }),
      );
    }),
  ),
);

it.effect.each(["cannot go on", "goes on"] as const)(
  "work whose parent's turn a restart cut is told or waits when that turn %s",
  (outcome) =>
    scenario(
      Effect.gen(function* () {
        const goesOn = outcome === "goes on";
        const { child, count, launch, parent, recovery, startup } = yield* setup({
          continueThreadsAfterServerUpdate: goesOn,
        });
        yield* launch(
          Effect.gen(function* () {
            yield* startup;
            yield* resume(parent);
            yield* drain;
            yield* awaitProviderTurn(parent, (yield* onlyRun(parent)).id);
            yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use(
              (service) => service.prepareForShutdown,
            ).pipe(Effect.provide(recovery));
          }),
        );
        yield* launch(
          Effect.gen(function* () {
            yield* startup;
            assert.strictEqual((yield* onlyRun(parent)).status, "cancelled");
            if (!goesOn) {
              assert.strictEqual((yield* onlyRun(child)).status, "cancelled");
              assert.deepEqual(yield* notices(child), [
                "This work did not run because the request it belongs to ended before it could start.",
              ]);
              assert.strictEqual(count(child), 0);
              return;
            }
            yield* resume(child);
            assert.deepEqual(yield* states(child), waiting);
            yield* drain;
            assert.deepEqual(yield* states(child), running);
            assert.isEmpty(yield* notices(child));
            assert.strictEqual(count(child), 1);
          }),
        );
      }),
    ),
);

it.effect.each(["failed", "stopped"] as const)(
  "names the continued turn's own end when that turn is %s before the work starts",
  (end) =>
    scenario(
      Effect.gen(function* () {
        const { child, count, launch, parent, provider, recovery, startup } = yield* setup({
          continueThreadsAfterServerUpdate: true,
        });
        yield* launch(
          Effect.gen(function* () {
            yield* startup;
            yield* resume(parent);
            yield* drain;
            yield* awaitProviderTurn(parent, (yield* onlyRun(parent)).id);
            yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use(
              (service) => service.prepareForShutdown,
            ).pipe(Effect.provide(recovery));
          }),
        );
        yield* launch(
          Effect.gen(function* () {
            yield* startup;
            yield* drain;
            const continued = (yield* read(parent)).runs.find(
              (run) => run.restartContinuationOfRunId !== undefined,
            );
            if (continued === undefined) return yield* Effect.die("The turn did not continue.");
            yield* awaitProviderTurn(parent, continued.id);
            assert.deepEqual(yield* states(child), held);
            if (end === "failed") yield* provider.finish(continued.id, "failed");
            else {
              yield* dispatch("thread.stop", parent);
              yield* drain;
            }
            yield* awaitCancelled(child);
            assert.deepEqual(yield* notices(child), [
              `This work did not run because the request it belongs to ${end === "failed" ? "failed" : "was stopped"} first.`,
            ]);
            assert.strictEqual(count(child), 0);
          }),
        );
      }),
    ),
);
