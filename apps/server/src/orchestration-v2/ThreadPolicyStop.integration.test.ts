import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { rs } from "@rstest/core";
import {
  CommandId,
  EventId,
  MessageId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import {
  activate,
  awaitProviderTurn,
  create,
  createProject,
  layerRuntime,
  plan,
  providerInstanceId,
  route,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

type ProviderOptions = NonNullable<Parameters<typeof makeControlledProvider>[1]>;
/** The three ways a provider can answer an exact stop. Only Codex ships one. */
const providers = {
  "with an exact stop": {},
  "without an exact stop": { supportsExact: false },
  "whose exact stop declines this turn": { declinesExact: true },
} satisfies Record<string, ProviderOptions>;

const read = Effect.fnUntraced(function* (threadId: ThreadId) {
  return yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
});
const runOf = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
  const run = (yield* read(threadId)).runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return yield* Effect.die("The run is missing.");
  return run;
});
const drain = Effect.gen(function* () {
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
});
const awaitRun = Effect.fnUntraced(function* (
  threadId: ThreadId,
  matches: (run: OrchestrationV2Run) => boolean,
) {
  yield* (yield* EventSink.EventSinkV2)
    .stream({ threadId, afterSequence: 0, eventType: "run.updated" })
    .pipe(
      Stream.filter(({ event }) => event.type === "run.updated" && matches(event.payload)),
      Stream.runHead,
    );
});
const awaitEnded = (threadId: ThreadId, runId: RunId) =>
  awaitRun(threadId, (run) => run.id === runId && run.status === "interrupted");
const awaitWake = Effect.fnUntraced(function* (threadId: ThreadId) {
  yield* (yield* EventSink.EventSinkV2)
    .stream({ threadId, afterSequence: 0, eventType: "run.created" })
    .pipe(
      Stream.filter(
        ({ event }) => event.type === "run.created" && event.payload.policyWork === undefined,
      ),
      Stream.runHead,
    );
});
let sequence = 0;
const stop = Effect.fnUntraced(function* (threadId: ThreadId) {
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.stop",
    threadId,
    commandId: CommandId.make(`policy-stop:${sequence++}`),
  });
});
/** Parent notices about a child that Stop could not end, and the child's own Stop state. */
const reported = Effect.fnUntraced(function* (parent: ThreadId, child: ThreadId) {
  return {
    parent: (yield* read(parent)).visibleTurnItems.flatMap(({ item }) =>
      item.type === "system_notice" ? [item.message] : [],
    ),
    unanswered: (yield* read(child)).turnItems.some(
      (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
    ),
  };
});

const setup = Effect.fn("ThreadPolicyStop.setup")(function* (
  options: ProviderOptions,
  tasks: ReadonlyArray<string> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-stop-" });
  const starts: Array<RunId> = [];
  const provider = yield* makeControlledProvider(providerInstanceId, {
    ...options,
    beforeStart: ({ runId }) => Effect.sync(() => void starts.push(runId)),
  });
  const launch = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    activate((input) =>
      input.command.text === "create" && tasks.length > 0
        ? {
            type: "augment",
            plan: plan(
              1,
              tasks.map((task) => ({ type: "related-work.create" as const, key: task, task })),
            ),
          }
        : input.command.text === "create" || input.command.text === "enqueue"
          ? route(input, undefined, "initial")
          : { type: "augment", plan: plan(1, []) },
    ).pipe(
      Effect.andThen(effect),
      Effect.provide(
        layerRuntime("policy-stop", undefined, provider.layer, path.join(root, "state.sqlite"), {
          continueThreadsAfterServerUpdate: true,
        }),
      ),
      Effect.scoped,
    );
  const { initialMessage: _initialMessage, ...thread } = create("policy-stop");
  /** A parent whose plugin started one child. */
  const begin = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createProject(root);
    yield* orchestrator.dispatch(thread);
    yield* orchestrator.dispatch(send(thread.threadId, "policy-stop:source", "create"));
    const parent = yield* read(thread.threadId);
    const child = parent.subagents[0]!.childThreadId!;
    const { runs, thread: childThread } = yield* read(child);
    return {
      parent: thread.threadId,
      parentRun: parent.runs[0]!.id,
      child,
      childRun: runs[0]!.id,
      title: childThread.title,
    };
  });
  const beginRunning = Effect.gen(function* () {
    const work = yield* begin;
    yield* drain;
    yield* awaitProviderTurn(work.parent, work.parentRun);
    yield* awaitProviderTurn(work.child, work.childRun);
    return work;
  });
  const recovery = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(
      Layer.merge(
        IdAllocator.layer,
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      ),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const prepare = ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use(
    (service) => service.prepareForShutdown,
  ).pipe(Effect.provide(recovery));
  const recover = Effect.gen(function* () {
    yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use((service) =>
      service.reconcile("startup"),
    ).pipe(Effect.provide(recovery));
    yield* (yield* Orchestrator.OrchestratorV2).recoverDelegatedTasks;
  });
  return { begin, beginRunning, launch, prepare, provider, recover, starts };
});
const scenario = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect.each(Object.keys(providers) as Array<keyof typeof providers>)(
  "Stop ends a plugin's running child and nothing wakes its parent, provider %s",
  (name) =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch, provider, starts } = yield* setup(providers[name]);
        yield* launch(
          Effect.gen(function* () {
            const { child, childRun, parent, parentRun } = yield* beginRunning;
            yield* stop(parent);
            yield* drain;
            yield* awaitEnded(child, childRun);
            yield* awaitEnded(parent, parentRun);
            yield* drain;
            assert.lengthOf(
              (yield* Ref.get(provider.exactCalls)).filter(({ threadId }) => threadId === child),
              name === "with an exact stop" ? 1 : 0,
            );
            const { runs, subagents } = yield* read(parent);
            assert.deepEqual(
              runs.map((run) => run.id),
              [parentRun],
            );
            assert.strictEqual(subagents[0]?.status, "interrupted");
            assert.lengthOf(starts, 2);
            assert.deepEqual(yield* reported(parent, child), { parent: [], unanswered: false });
          }),
        );
      }),
    ),
);

it.effect("Stop ends a child that has not reached its provider", () =>
  scenario(
    Effect.gen(function* () {
      const { begin, launch, starts } = yield* setup({ supportsExact: false });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* begin;
          yield* stop(parent);
          yield* drain;
          assert.strictEqual((yield* runOf(child, childRun)).status, "cancelled");
          assert.isEmpty(starts);
        }),
      );
    }),
  ),
);

it.effect("Stop leaves a turn the user started after the plugin's work ended", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, provider } = yield* setup({ supportsExact: false });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* beginRunning;
          const user = send(child, "policy-stop:user", "Keep this request");
          yield* (yield* Orchestrator.OrchestratorV2).dispatch(user);
          yield* stop(parent);
          // The plugin's turn ends by itself before Stop's cleanup runs.
          yield* provider.finish(childRun, "completed");
          const later = (yield* read(child)).runs.find(
            (run) => run.userMessageId === user.messageId,
          )!;
          yield* awaitRun(child, (run) => run.id === childRun && run.status === "completed");
          yield* drain;
          yield* awaitRun(child, (run) => run.id === later.id && run.status === "starting");
          yield* drain;
          yield* awaitProviderTurn(child, later.id);
          yield* drain;
          assert.strictEqual((yield* runOf(child, later.id)).status, "running");
          assert.notInclude(
            (yield* Ref.get(provider.genericCalls)).map(({ providerTurnId }) =>
              String(providerTurnId),
            ),
            `child-work:turn:${later.activeAttemptId}`,
          );
        }),
      );
    }),
  ),
);

it.effect.each(["fails", "never answers"] as const)(
  "Stop names the child on its parent when the interrupt %s, and a second Stop ends it",
  (outcome) =>
    scenario(
      Effect.gen(function* () {
        let broken = true;
        const reached = yield* Deferred.make<void>();
        const { beginRunning, launch } = yield* setup({
          supportsExact: false,
          onGeneric: ({ providerThread, providerTurnId }) =>
            !broken || providerThread.appThreadId === ThreadId.make("policy-stop")
              ? Effect.void
              : outcome === "fails"
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: providerThread.driver,
                      providerThreadId: providerThread.id,
                      providerTurnId,
                    }),
                  )
                : Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* launch(
          Effect.gen(function* () {
            const { child, childRun, parent, title } = yield* beginRunning;
            yield* stop(parent);
            if (outcome === "never answers") {
              const draining = yield* Effect.forkChild(drain);
              yield* Deferred.await(reached);
              yield* TestClock.adjust(ProviderSessionManager.PROVIDER_INTERRUPT_TIMEOUT_MS);
              yield* Fiber.join(draining);
            } else
              // Five attempts, whose waits add up to under two seconds.
              for (let attempt = 0; attempt < 5; attempt++) {
                yield* drain;
                yield* TestClock.adjust("1 second");
              }
            assert.strictEqual((yield* runOf(child, childRun)).status, "running");
            assert.deepEqual(yield* reported(parent, child), {
              parent: [unanswered(title)],
              unanswered: true,
            });
            broken = false;
            yield* stop(parent);
            yield* drain;
            yield* awaitEnded(child, childRun);
          }),
        );
      }),
    ),
);

it.effect("Stop names the child on its parent when the provider cannot interrupt at all", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, provider } = yield* setup({
        supportsExact: false,
        supportsInterrupt: false,
      });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent, title } = yield* beginRunning;
          yield* stop(parent);
          yield* drain;
          assert.isEmpty(yield* Ref.get(provider.genericCalls));
          assert.strictEqual((yield* runOf(child, childRun)).status, "running");
          assert.deepEqual(yield* reported(parent, child), {
            parent: [unanswered(title)],
            unanswered: true,
          });
        }),
      );
    }),
  ),
);

it.effect.each(
  (Object.keys(providers) as Array<keyof typeof providers>).flatMap((name) =>
    (["running", "finished", "woken", "wake queued"] as const).map((when) => [name, when] as const),
  ),
)(
  "Stop leaves nothing running or queued in a child with its own child, provider %s, child %s",
  ([name, when]) =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch, provider } = yield* setup({
          ...providers[name],
          supportsSteering: false,
        });
        yield* launch(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { child, childRun, parent } = yield* beginRunning;
            const owner = yield* runOf(child, childRun);
            yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make("policy-stop:grandchild"),
              parentThreadId: child,
              parentRunId: childRun,
              parentNodeId: owner.rootNodeId!,
              task: "Look further",
              modelSelection: owner.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
              createdBy: "agent",
              creationSource: "mcp",
            });
            yield* drain;
            const grandchild = (yield* read(child)).subagents[0]!.childThreadId!;
            const { id } = (yield* read(grandchild)).runs[0]!;
            yield* awaitProviderTurn(grandchild, id);
            const ended = (threadId: ThreadId, runId: RunId) =>
              awaitRun(threadId, (run) => run.id === runId && run.status === "completed");
            if (when === "finished" || when === "woken") {
              yield* provider.finish(childRun, "completed");
              yield* ended(child, childRun);
              yield* drain;
            }
            if (when === "wake queued" || when === "woken") {
              yield* provider.finish(id, "completed");
              yield* ended(grandchild, id);
              yield* drain;
              yield* awaitWake(child);
              yield* drain;
            }
            if (when === "woken") {
              const wake = (yield* read(child)).runs.find((run) => run.id !== childRun)!;
              yield* awaitProviderTurn(child, wake.id);
            }
            yield* stop(parent);
            for (let pass = 0; pass < 4; pass++) {
              yield* drain;
              for (let turn = 0; turn < 300; turn++) yield* Effect.yieldNow;
              yield* TestClock.adjust("1 second");
            }
            for (const threadId of [child, grandchild])
              assert.deepEqual(
                (yield* read(threadId)).runs.flatMap((run) =>
                  ["queued", "preparing", "starting", "running", "waiting"].includes(run.status)
                    ? [run.status]
                    : [],
                ),
                [],
              );
          }),
        );
      }),
    ),
);

it.effect("a restart between Stop and its cleanup leaves no child running or resumed", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, recover, starts } = yield* setup({ supportsExact: false });
      const { child, parent } = yield* launch(
        beginRunning.pipe(Effect.tap(({ parent }) => stop(parent))),
      );
      const before = starts.length;
      yield* TestClock.adjust("1 minute");
      yield* launch(
        Effect.gen(function* () {
          yield* recover;
          yield* drain;
          for (const threadId of [parent, child])
            assert.isTrue(
              (yield* read(threadId)).runs.every((run) =>
                ["interrupted", "cancelled"].includes(run.status),
              ),
            );
          assert.lengthOf(starts, before);
        }),
      );
    }),
  ),
);

const steer = (
  threadId: ThreadId,
  runId: RunId,
  key: string,
  text: string,
  createdBy: "user" | "agent" = "user",
) => ({
  ...send(threadId, `policy-stop:${key}`, text),
  createdBy,
  creationSource: createdBy === "user" ? ("mobile" as const) : ("mcp" as const),
  dispatchMode: { type: "steer_active" as const, targetRunId: runId },
});
const delegate = Effect.fnUntraced(function* (child: ThreadId, runId: RunId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const owner = yield* runOf(child, runId);
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`policy-stop:task:${runId}`),
    parentThreadId: child,
    parentRunId: runId,
    parentNodeId: owner.rootNodeId!,
    task: "Look further",
    modelSelection: owner.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  yield* drain;
  const thread = (yield* read(child)).subagents.find(
    (task) => task.runId === runId,
  )!.childThreadId!;
  const { id } = (yield* read(thread)).runs[0]!;
  yield* awaitProviderTurn(thread, id);
  return { thread, run: id };
});
/** Lets cleanup, run reactions and retries finish. */
const settle = Effect.gen(function* () {
  for (let pass = 0; pass < 5; pass++) {
    yield* drain;
    for (let turn = 0; turn < 300; turn++) yield* Effect.yieldNow;
    yield* TestClock.adjust("1 second");
  }
});
const complete = Effect.fnUntraced(function* (
  provider: { readonly finish: (id: RunId, status: "completed") => Effect.Effect<void> },
  threadId: ThreadId,
  runId: RunId,
) {
  yield* provider.finish(runId, "completed");
  yield* awaitRun(threadId, (run) => run.id === runId && run.status === "completed");
  yield* drain;
});
const unanswered = (title: string) =>
  `"${title}" did not answer Stop, so it may still be running. Open it and stop it there.`;
const personal = (title: string) =>
  `"${title}" is still running because you wrote in it. Open it to stop it.`;
const ended = (title: string) => `"${title}" went on after Stop and has now ended.`;

it.effect.each(
  (["first turn", "follow-up", "wake"] as const).flatMap((turn) =>
    (["finishes", "is stopped there"] as const).map((end) => [turn, end] as const),
  ),
)("Stop leaves the child's %s that a person wrote in, until it %s", ([turn, end]) =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, provider } = yield* setup({
        supportsExact: false,
        onSteer: () => Effect.void,
      });
      yield* launch(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { child, childRun, parent, parentRun, title } = yield* beginRunning;
          let target = childRun;
          if (turn !== "first turn") {
            if (turn === "follow-up") {
              yield* orchestrator.dispatch(steer(parent, parentRun, "enqueue", "enqueue"));
              yield* complete(provider, child, childRun);
            } else {
              const task = yield* delegate(child, childRun);
              yield* complete(provider, child, childRun);
              yield* complete(provider, task.thread, task.run);
              yield* awaitWake(child);
            }
            yield* drain;
            target = (yield* read(child)).runs.find((run) => run.id !== childRun)!.id;
            yield* awaitProviderTurn(child, target);
          }
          yield* orchestrator.dispatch(steer(child, target, "mine", "Also check this"));
          yield* stop(parent);
          yield* settle;
          assert.strictEqual((yield* runOf(child, target)).status, "running");
          assert.deepEqual((yield* reported(parent, child)).parent, [personal(title)]);
          const parentRuns = (yield* read(parent)).runs.length;
          if (end === "finishes") yield* complete(provider, child, target);
          else yield* stop(child);
          yield* settle;
          assert.strictEqual(
            (yield* runOf(child, target)).status,
            end === "finishes" ? "completed" : "interrupted",
          );
          assert.deepEqual((yield* reported(parent, child)).parent, [ended(title)]);
          assert.lengthOf((yield* read(parent)).runs, parentRuns);
        }),
      );
    }),
  ),
);

it.effect("a message being sent while Stop is pressed keeps its turn and is delivered", () =>
  scenario(
    Effect.gen(function* () {
      const delivered: Array<string> = [];
      const { beginRunning, launch } = yield* setup({
        supportsExact: false,
        onSteer: ({ message }) => Effect.sync(() => void delivered.push(message.text)),
      });
      yield* launch(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const { child, childRun, parent, title } = yield* beginRunning;
          const message = steer(child, childRun, "crossing", "Also check this");
          const planned = yield* Deferred.make<void>();
          const commit = yield* Deferred.make<void>();
          const real = sink.commitCommand;
          using _pause = rs
            .spyOn(sink, "commitCommand")
            .mockImplementation((input) =>
              input.commandId === message.commandId
                ? Deferred.succeed(planned, undefined).pipe(
                    Effect.andThen(Deferred.await(commit)),
                    Effect.andThen(real(input)),
                  )
                : real(input),
            );
          const sending = yield* Effect.forkChild(orchestrator.dispatch(message));
          yield* Deferred.await(planned);
          const locks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
          assert.include(yield* locks.activeKeys, parent);
          // The message holds the parent's lock too, so Stop comes wholly after it.
          const stopping = yield* Effect.forkChild(stop(parent));
          yield* Deferred.succeed(commit, undefined);
          yield* Fiber.join(sending);
          yield* Fiber.join(stopping);
          yield* settle;
          assert.strictEqual((yield* runOf(child, childRun)).status, "running");
          assert.deepEqual(delivered, ["Also check this"]);
          assert.deepEqual((yield* reported(parent, child)).parent, [personal(title)]);
          // The turn stays theirs, so they can go on writing in it.
          yield* orchestrator.dispatch(steer(child, childRun, "again", "And this"));
          yield* settle;
          assert.lengthOf(delivered, 2);
        }),
      );
    }),
  ),
);

it.effect("a person's message the turn did not take runs next instead of being lost", () =>
  scenario(
    Effect.gen(function* () {
      const taken = yield* Deferred.make<void>();
      const { beginRunning, launch, provider } = yield* setup({
        supportsExact: false,
        onSteer: ({ providerThread, providerTurnId }) =>
          Deferred.await(taken).pipe(
            Effect.andThen(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: providerThread.driver,
                  providerThreadId: providerThread.id,
                  providerTurnId,
                }),
              ),
            ),
          ),
      });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* beginRunning;
          const message = steer(child, childRun, "untaken", "Also check this");
          yield* (yield* Orchestrator.OrchestratorV2).dispatch(message);
          const sending = yield* Effect.forkChild(drain);
          yield* stop(parent);
          for (let turn = 0; turn < 500; turn++) yield* Effect.yieldNow;
          assert.strictEqual((yield* runOf(child, childRun)).status, "running");
          yield* Deferred.succeed(taken, undefined);
          yield* provider.finish(childRun, "completed");
          yield* settle;
          yield* Fiber.join(sending);
          const { messages, runs } = yield* read(child);
          const next = runs.filter((run) => run.id !== childRun);
          assert.deepEqual(
            next.map((run) => run.status),
            ["running"],
          );
          assert.isTrue(
            messages.some((item) => item.runId === next[0]!.id && item.text === "Also check this"),
          );
        }),
      );
    }),
  ),
);

it.effect("a message sent to the child after Stop is refused or queued, never dropped", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch } = yield* setup({
        supportsExact: false,
        onSteer: () => Effect.void,
      });
      yield* launch(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { child, childRun, parent } = yield* beginRunning;
          yield* stop(parent);
          const steered = yield* Effect.exit(
            orchestrator.dispatch(steer(child, childRun, "late", "Also check this")),
          );
          assert.isTrue(Exit.isFailure(steered));
          const queued = send(child, "policy-stop:queued", "Then this");
          yield* orchestrator.dispatch(queued);
          yield* settle;
          const { runs } = yield* read(child);
          assert.deepEqual(
            runs.map((run) => [run.userMessageId === queued.messageId, run.status]),
            [
              [false, "interrupted"],
              [true, "running"],
            ],
          );
        }),
      );
    }),
  ),
);

it.effect("an agent's message does not keep the child's turn running", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch } = yield* setup({
        supportsExact: false,
        onSteer: () => Effect.void,
      });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* beginRunning;
          yield* (yield* Orchestrator.OrchestratorV2).dispatch(
            steer(child, childRun, "agent", "Also check this", "agent"),
          );
          yield* drain;
          yield* stop(parent);
          yield* settle;
          assert.strictEqual((yield* runOf(child, childRun)).status, "interrupted");
          assert.isEmpty((yield* reported(parent, child)).parent);
        }),
      );
    }),
  ),
);

it.effect(
  "Stop cancels a plugin's follow-up behind a person's turn and leaves that turn's task",
  () =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch } = yield* setup({
          supportsExact: false,
          onSteer: () => Effect.void,
        });
        yield* launch(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { child, childRun, parent, parentRun } = yield* beginRunning;
            yield* orchestrator.dispatch(steer(parent, parentRun, "enqueue", "enqueue"));
            const task = yield* delegate(child, childRun);
            yield* orchestrator.dispatch(steer(child, childRun, "mine", "Also check this"));
            yield* stop(parent);
            yield* settle;
            assert.deepEqual(
              (yield* read(child)).runs.map((run) => run.status),
              ["running", "cancelled"],
            );
            assert.strictEqual((yield* runOf(task.thread, task.run)).status, "running");
          }),
        );
      }),
    ),
);

it.effect.each(["thread.stop", "the Stop button"] as const)(
  "%s ends a child that an earlier turn of the parent started",
  (how) =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch, provider } = yield* setup({ supportsExact: false });
        yield* launch(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const { child, childRun, parent, parentRun } = yield* beginRunning;
            yield* complete(provider, parent, parentRun);
            yield* orchestrator.dispatch(send(parent, "policy-stop:second", "plain"));
            yield* drain;
            const second = (yield* read(parent)).runs.find((run) => run.id !== parentRun)!.id;
            yield* awaitProviderTurn(parent, second);
            if (how === "thread.stop") yield* stop(parent);
            else
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("policy-stop:button"),
                threadId: parent,
                runId: second,
                holdQueue: true,
              });
            yield* settle;
            assert.strictEqual((yield* runOf(child, childRun)).status, "interrupted");
            assert.lengthOf((yield* read(parent)).runs, 2);
          }),
        );
      }),
    ),
);

it.effect.each(["never", "late"] as const)(
  "Stop ends a child whose provider answers its start %s, and its next turn runs",
  (answer) =>
    scenario(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<RunId>();
        const interrupted = yield* Deferred.make<string>();
        const { begin, launch } = yield* setup({
          supportsExact: false,
          answerStart: ({ runId, threadId }) => {
            if (threadId === ThreadId.make("policy-stop")) return Effect.void;
            return Deferred.succeed(started, runId).pipe(
              Effect.flatMap((first) => (first ? Deferred.await(gate) : Effect.void)),
            );
          },
          onGeneric: ({ providerThread, providerTurnId }) =>
            providerThread.appThreadId === ThreadId.make("policy-stop")
              ? Effect.void
              : Deferred.succeed(interrupted, String(providerTurnId)).pipe(Effect.asVoid),
        });
        yield* launch(
          Effect.gen(function* () {
            const { child, childRun, parent } = yield* begin;
            const starting = yield* Effect.forkChild(drain);
            assert.strictEqual(yield* Deferred.await(started), childRun);
            yield* stop(parent);
            yield* settle;
            assert.strictEqual((yield* runOf(child, childRun)).status, "interrupted");
            yield* Fiber.join(starting);
            const orphan = `child-work:turn:${(yield* runOf(child, childRun)).activeAttemptId}`;
            const next = send(child, "policy-stop:next", "Go on");
            yield* (yield* Orchestrator.OrchestratorV2).dispatch(next);
            yield* drain;
            const later = (yield* read(child)).runs.find(
              (run) => run.userMessageId === next.messageId,
            )!;
            yield* awaitProviderTurn(child, later.id);
            assert.isFalse(yield* Deferred.isDone(interrupted));
            if (answer === "late") {
              yield* Deferred.succeed(gate, undefined);
              assert.strictEqual(yield* Deferred.await(interrupted), orphan);
            }
            assert.strictEqual((yield* runOf(child, childRun)).status, "interrupted");
            assert.strictEqual((yield* runOf(child, later.id)).status, "running");
          }),
        );
      }),
    ),
);

it.effect("Stop reports nothing for work that ended before its cleanup ran", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, provider } = yield* setup({
        supportsExact: false,
        supportsInterrupt: false,
      });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* beginRunning;
          yield* stop(parent);
          yield* provider.finish(childRun, "completed");
          yield* awaitRun(child, (run) => run.id === childRun && run.status === "completed");
          yield* settle;
          assert.deepEqual(yield* reported(parent, child), { parent: [], unanswered: false });
        }),
      );
    }),
  ),
);

it.effect("Stop reports nothing for a child that ends before its interrupt times out", () =>
  scenario(
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const { beginRunning, launch, provider } = yield* setup({
        supportsExact: false,
        onGeneric: ({ providerThread }) =>
          providerThread.appThreadId === ThreadId.make("policy-stop")
            ? Effect.void
            : Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* beginRunning;
          yield* stop(parent);
          const draining = yield* Effect.forkChild(drain);
          yield* Deferred.await(reached);
          yield* provider.finish(childRun, "interrupted");
          yield* awaitEnded(child, childRun);
          yield* TestClock.adjust(ProviderSessionManager.PROVIDER_INTERRUPT_TIMEOUT_MS);
          yield* Fiber.join(draining);
          assert.deepEqual(yield* reported(parent, child), { parent: [], unanswered: false });
        }),
      );
    }),
  ),
);

it.effect("a background notice that arrives before the interrupt does not start the child", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch } = yield* setup({ supportsExact: false });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* beginRunning;
          yield* stop(parent);
          yield* (yield* Orchestrator.OrchestratorV2).dispatch({
            ...send(child, "policy-stop:notice", "A command finished"),
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "system" },
              outcome: "completed",
              summary: "A command finished",
            },
          });
          yield* settle;
          assert.notInclude(
            (yield* read(child)).runs.map((run) => run.status),
            "running",
          );
          assert.strictEqual((yield* runOf(child, childRun)).status, "interrupted");
        }),
      );
    }),
  ),
);

it.effect("cleanup that runs again keeps what its interrupt reported", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch } = yield* setup({
        supportsExact: false,
        onGeneric: ({ providerThread, providerTurnId }) =>
          providerThread.appThreadId === ThreadId.make("policy-stop")
            ? Effect.void
            : Effect.fail(
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: providerThread.driver,
                  providerThreadId: providerThread.id,
                  providerTurnId,
                }),
              ),
      });
      yield* launch(
        Effect.gen(function* () {
          const { child, parent } = yield* beginRunning;
          const commandId = CommandId.make("policy-stop:again");
          yield* (yield* Orchestrator.OrchestratorV2).dispatch({
            type: "thread.stop",
            threadId: parent,
            commandId,
          });
          yield* settle;
          assert.isTrue((yield* reported(parent, child)).unanswered);
          yield* (yield* ThreadManagementService.ThreadManagementService).stopDelegatedTasks({
            threadId: parent,
            commandId,
            onlyCaptured: true,
          });
          assert.isTrue((yield* reported(parent, child)).unanswered);
        }),
      );
    }),
  ),
);

it.effect("Stop ends a child that is still being prepared", () =>
  scenario(
    Effect.gen(function* () {
      const { begin, launch, starts } = yield* setup({ supportsExact: false });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* begin;
          const run = yield* runOf(child, childRun);
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("policy-stop:preparing"),
                type: "run.updated",
                threadId: child,
                runId: childRun,
                occurredAt: yield* DateTime.now,
                payload: { ...run, status: "preparing" },
              },
            ],
          });
          yield* stop(parent);
          yield* settle;
          assert.strictEqual((yield* runOf(child, childRun)).status, "interrupted");
          assert.isEmpty(starts.filter((id) => id === childRun));
        }),
      );
    }),
  ),
);

it.effect.each(["a restart", "a second Stop"] as const)(
  "%s leaves nothing running below a child that a person's turn does not hold",
  (after) =>
    scenario(
      Effect.gen(function* () {
        let broken = true;
        const { beginRunning, launch, recover } = yield* setup({
          supportsExact: false,
          onGeneric: ({ providerThread, providerTurnId }) =>
            after === "a restart" || !broken || providerThread.appThreadId === "policy-stop"
              ? Effect.void
              : Effect.fail(
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: providerThread.driver,
                    providerThreadId: providerThread.id,
                    providerTurnId,
                  }),
                ),
        });
        const begin = Effect.gen(function* () {
          const work = yield* beginRunning;
          const task = yield* delegate(work.child, work.childRun);
          yield* stop(work.parent);
          return { ...work, task };
        });
        const check = Effect.fnUntraced(function* (threads: ReadonlyArray<ThreadId>) {
          yield* settle;
          for (const threadId of threads)
            for (const run of (yield* read(threadId)).runs)
              assert.notInclude(["queued", "preparing", "starting", "running"], run.status);
        });
        if (after === "a restart") {
          const { child, parent, task } = yield* launch(begin);
          yield* TestClock.adjust("1 minute");
          yield* launch(recover.pipe(Effect.andThen(check([parent, child, task.thread]))));
          return;
        }
        yield* launch(
          Effect.gen(function* () {
            const { child, parent, task, title } = yield* begin;
            yield* settle;
            assert.lengthOf((yield* reported(parent, child)).parent, 1);
            broken = false;
            yield* stop(parent);
            yield* check([parent, child, task.thread]);
            assert.deepEqual((yield* reported(parent, child)).parent, [ended(title)]);
          }),
        );
      }),
    ),
);

const silentChild: ProviderOptions["onGeneric"] = ({ providerThread, providerTurnId }) =>
  providerThread.appThreadId === ThreadId.make("policy-stop")
    ? Effect.void
    : Effect.fail(
        new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId: providerThread.id,
          providerTurnId,
        }),
      );
/** What the parent shows from its last user message on. */
const afterLastMessage = Effect.fnUntraced(function* (parent: ThreadId) {
  const shown = (yield* read(parent)).visibleTurnItems.map(({ item }) => item);
  return shown
    .slice(shown.findLastIndex((item) => item.type === "user_message") + 1)
    .flatMap((item) =>
      item.type === "system_notice"
        ? [item.message]
        : item.type === "run_interrupt_result"
          ? ["Run interrupted"]
          : [],
    );
});

it.effect.each(["ends by itself", "is force stopped", "is stopped there"] as const)(
  "the notice sits with the Stop in a long thread and changes when the child %s",
  (end) =>
    scenario(
      Effect.gen(function* () {
        let broken = true;
        const { beginRunning, launch, provider, recover } = yield* setup({
          supportsExact: false,
          onGeneric: (input) => (broken ? silentChild(input) : Effect.void),
        });
        const work = yield* launch(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const work = yield* beginRunning;
            const { child, childRun, parent, parentRun, title } = work;
            yield* complete(provider, parent, parentRun);
            for (let turn = 0; turn < 6; turn++) {
              const message = send(parent, `policy-stop:turn-${turn}`, "plain");
              yield* orchestrator.dispatch(message);
              yield* drain;
              const { id } = (yield* read(parent)).runs.find(
                (run) => run.userMessageId === message.messageId,
              )!;
              yield* awaitProviderTurn(parent, id);
              if (turn < 5) yield* complete(provider, parent, id);
            }
            yield* stop(parent);
            yield* settle;
            assert.deepEqual(yield* afterLastMessage(parent), [
              "Run interrupted",
              unanswered(title),
            ]);
            broken = false;
            if (end === "ends by itself") yield* complete(provider, child, childRun);
            else if (end === "is stopped there") yield* stop(child);
            else
              yield* (yield* ThreadManagementService.ThreadManagementService).forceStopThread({
                threadId: child,
                runId: childRun,
              });
            yield* settle;
            assert.deepEqual(yield* afterLastMessage(parent), ["Run interrupted", ended(title)]);
            return work;
          }),
        );
        // The same after a restart, and one line however often it changed.
        yield* TestClock.adjust("1 minute");
        yield* launch(
          recover.pipe(
            Effect.andThen(afterLastMessage(work.parent)),
            Effect.map((shown) => assert.deepEqual(shown, ["Run interrupted", ended(work.title)])),
          ),
        );
      }),
    ),
);

it.effect("a second Stop moves the child's one notice to where it now belongs", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch } = yield* setup({
        supportsExact: false,
        onSteer: () => Effect.void,
      });
      yield* launch(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { child, childRun, parent, title } = yield* beginRunning;
          yield* orchestrator.dispatch(steer(child, childRun, "mine", "Also check this"));
          yield* stop(parent);
          yield* settle;
          const message = send(parent, "policy-stop:after", "plain");
          yield* orchestrator.dispatch(message);
          yield* drain;
          const { id } = (yield* read(parent)).runs.find(
            (run) => run.userMessageId === message.messageId,
          )!;
          yield* awaitProviderTurn(parent, id);
          assert.deepEqual(yield* afterLastMessage(parent), []);
          yield* stop(parent);
          yield* settle;
          assert.deepEqual(yield* afterLastMessage(parent), ["Run interrupted", personal(title)]);
          assert.lengthOf((yield* reported(parent, child)).parent, 1);
        }),
      );
    }),
  ),
);

it.effect(
  "each child that did not stop has its own notice, and one ending changes only its own",
  () =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch, provider } = yield* setup(
          { supportsExact: false, onGeneric: silentChild },
          ["review", "audit"],
        );
        yield* launch(
          Effect.gen(function* () {
            const { parent } = yield* beginRunning;
            const children = yield* Effect.forEach((yield* read(parent)).subagents, (task) =>
              read(task.childThreadId!),
            );
            assert.lengthOf(children, 2);
            for (const { runs, thread } of children)
              yield* awaitProviderTurn(thread.id, runs[0]!.id);
            yield* stop(parent);
            yield* settle;
            const [first, second] = children;
            const before = yield* afterLastMessage(parent);
            assert.strictEqual(before[0], "Run interrupted");
            assert.sameMembers(before, [
              "Run interrupted",
              unanswered(first!.thread.title),
              unanswered(second!.thread.title),
            ]);
            yield* complete(provider, first!.thread.id, first!.runs[0]!.id);
            yield* settle;
            const after = yield* afterLastMessage(parent);
            assert.strictEqual(after[0], "Run interrupted");
            assert.sameMembers(after, [
              "Run interrupted",
              ended(first!.thread.title),
              unanswered(second!.thread.title),
            ]);
          }),
        );
      }),
    ),
);

const declined: ProviderOptions["onSteer"] = ({ providerThread, providerTurnId }) =>
  Effect.fail(
    new ProviderAdapter.ProviderAdapterSteerDeclinedError({
      driver: providerThread.driver,
      providerThreadId: providerThread.id,
      providerTurnId,
    }),
  );

it.effect("Stop spares and names a declined message running as the next turn", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, provider } = yield* setup({
        supportsExact: false,
        onSteer: declined,
      });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent, title } = yield* beginRunning;
          yield* (yield* Orchestrator.OrchestratorV2).dispatch(
            steer(child, childRun, "declined", "Also check this"),
          );
          yield* drain;
          yield* complete(provider, child, childRun);
          yield* settle;
          const mine = (yield* read(child)).runs.find((run) => run.id !== childRun)!;
          yield* awaitProviderTurn(child, mine.id);
          yield* stop(parent);
          yield* settle;
          assert.strictEqual((yield* runOf(child, mine.id)).status, "running");
          assert.deepEqual((yield* reported(parent, child)).parent, [personal(title)]);
        }),
      );
    }),
  ),
);

it.effect.each(["before", "after"] as const)(
  "Stop %s two restarts leaves the user's turn running and named until completion",
  (when) =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch, prepare, provider, recover } = yield* setup({
          supportsExact: false,
          onSteer: () => Effect.void,
        });
        const { parent, child, childRun, title } = yield* launch(
          Effect.gen(function* () {
            const work = yield* beginRunning;
            yield* (yield* Orchestrator.OrchestratorV2).dispatch(
              steer(work.child, work.childRun, "restart", "Also check this"),
            );
            yield* settle;
            if (when === "before") {
              yield* stop(work.parent);
              yield* settle;
            }
            yield* prepare;
            return work;
          }),
        );
        let previous = childRun;
        for (const last of [false, true]) {
          yield* TestClock.adjust("1 minute");
          previous = yield* launch(
            Effect.gen(function* () {
              yield* recover;
              yield* settle;
              const live = (yield* read(child)).runs.find((run) => run.status === "running");
              assert.isDefined(live);
              assert.strictEqual(live.restartContinuationOfRunId, previous);
              if (!last) {
                yield* prepare;
                return live.id;
              }
              if (when === "after") {
                yield* stop(parent);
                yield* settle;
              }
              assert.strictEqual((yield* runOf(child, live.id)).status, "running");
              assert.include((yield* reported(parent, child)).parent, personal(title));
              yield* complete(provider, child, live.id);
              yield* settle;
              assert.include((yield* reported(parent, child)).parent, ended(title));
              return live.id;
            }),
          );
        }
      }),
    ),
);

it.effect.each(["queued", "sent afterwards"] as const)(
  "Stop names the user's own turn in a policy child until it ends (%s)",
  (when) =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch, provider } = yield* setup({ supportsExact: false });
        yield* launch(
          Effect.gen(function* () {
            const { child, childRun, parent, title } = yield* beginRunning;
            const message = send(child, "policy-stop:own", "My own question");
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            if (when === "queued") yield* orchestrator.dispatch(message);
            yield* complete(provider, child, childRun);
            yield* settle;
            if (when === "sent afterwards") yield* orchestrator.dispatch(message);
            yield* drain;
            const mine = (yield* read(child)).runs.find(
              (run) => run.userMessageId === message.messageId,
            )!;
            yield* awaitProviderTurn(child, mine.id);
            yield* stop(parent);
            yield* settle;
            assert.strictEqual((yield* runOf(child, mine.id)).status, "running");
            assert.deepEqual((yield* reported(parent, child)).parent, [personal(title)]);
            yield* complete(provider, child, mine.id);
            yield* settle;
            assert.deepEqual((yield* reported(parent, child)).parent, [ended(title)]);
          }),
        );
      }),
    ),
);

it.effect("Stop leaves a grandchild the user wrote in and names it on its parent", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, provider } = yield* setup({
        supportsExact: false,
        onSteer: () => Effect.void,
      });
      yield* launch(
        Effect.gen(function* () {
          const { child, childRun, parent } = yield* beginRunning;
          const { thread, run } = yield* delegate(child, childRun);
          const { title } = (yield* read(thread)).thread;
          yield* (yield* Orchestrator.OrchestratorV2).dispatch(
            steer(thread, run, "grandchild", "Check this too"),
          );
          yield* drain;
          yield* stop(parent);
          yield* settle;
          assert.strictEqual((yield* runOf(child, childRun)).status, "interrupted");
          assert.strictEqual((yield* runOf(thread, run)).status, "running");
          assert.include((yield* reported(child, thread)).parent, personal(title));
          yield* complete(provider, thread, run);
          yield* settle;
          assert.include((yield* reported(child, thread)).parent, ended(title));
          assert.lengthOf((yield* read(child)).runs, 1);
        }),
      );
    }),
  ),
);

it.effect("cleanup rechecks who wrote in a captured policy turn before interrupting it", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch } = yield* setup({ supportsExact: false });
      yield* launch(
        Effect.gen(function* () {
          const { parent, child, childRun, title } = yield* beginRunning;
          yield* stop(parent);
          // Replay a stored Stop whose capture predates the user's message.
          const now = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("policy-stop:replayed"),
                type: "message.updated",
                threadId: child,
                runId: childRun,
                occurredAt: now,
                payload: {
                  id: MessageId.make("policy-stop:personal"),
                  threadId: child,
                  runId: childRun,
                  nodeId: null,
                  role: "user",
                  createdBy: "user",
                  creationSource: "web",
                  text: "I still need this",
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          yield* settle;
          assert.strictEqual((yield* runOf(child, childRun)).status, "running");
          assert.deepEqual((yield* reported(parent, child)).parent, [personal(title)]);
        }),
      );
    }),
  ),
);

it.effect("a turn ending during the notice write leaves no stale running notice", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, provider } = yield* setup({
        supportsExact: false,
        onSteer: () => Effect.void,
      });
      yield* launch(
        Effect.gen(function* () {
          const { parent, child, childRun, title } = yield* beginRunning;
          yield* (yield* Orchestrator.OrchestratorV2).dispatch(
            steer(child, childRun, "ending", "Also check this"),
          );
          yield* drain;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const reading = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const get = store.getTurnItem;
          using _pause = rs.spyOn(store, "getTurnItem").mockImplementation((input) =>
            get(input).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (
                    input.itemId !== `turn-item:left-by-stop:${child}` ||
                    (yield* Deferred.isDone(reading))
                  )
                    return;
                  yield* Deferred.succeed(reading, undefined);
                  yield* Deferred.await(resume);
                }),
              ),
            ),
          );
          yield* stop(parent);
          const draining = yield* Effect.forkChild(drain);
          yield* Deferred.await(reading);
          yield* provider.finish(childRun, "completed");
          yield* awaitRun(child, (run) => run.id === childRun && run.status === "completed");
          yield* (yield* EventSink.EventSinkV2)
            .stream({ threadId: parent, afterSequence: 0, eventType: "subagent.updated" })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" &&
                  event.payload.childThreadId === child &&
                  event.payload.result !== null,
              ),
              Stream.runHead,
            );
          yield* Deferred.succeed(resume, undefined);
          yield* Fiber.join(draining);
          yield* settle;
          assert.notInclude((yield* reported(parent, child)).parent, personal(title));
        }),
      );
    }),
  ),
);

it.effect(
  "Stop names a child that goes on with the user's queued messages until the last ends",
  () =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch, provider } = yield* setup({ supportsExact: false });
        yield* launch(
          Effect.gen(function* () {
            const { child, childRun, parent, title } = yield* beginRunning;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const messages = ["first", "second"].map((name) =>
              send(child, `policy-stop:${name}`, `My ${name} question`),
            );
            for (const message of messages) yield* orchestrator.dispatch(message);
            yield* stop(parent);
            yield* settle;
            assert.strictEqual((yield* runOf(child, childRun)).status, "interrupted");
            for (const { messageId } of messages) {
              const mine = (yield* read(child)).runs.find(
                (run) => run.userMessageId === messageId,
              )!;
              assert.strictEqual(mine.status, "running");
              assert.deepEqual((yield* reported(parent, child)).parent, [personal(title)]);
              yield* complete(provider, child, mine.id);
              yield* settle;
            }
            assert.deepEqual((yield* reported(parent, child)).parent, [ended(title)]);
          }),
        );
      }),
    ),
);

it.effect.each(["child", "grandchild"] as const)(
  "Stop ends a command that a finished %s left running",
  (whose) =>
    scenario(
      Effect.gen(function* () {
        const { beginRunning, launch, provider } = yield* setup({ supportsExact: false });
        yield* launch(
          Effect.gen(function* () {
            const { child, childRun, parent } = yield* beginRunning;
            const { thread, run } =
              whose === "child"
                ? { thread: child, run: childRun }
                : yield* delegate(child, childRun);
            yield* complete(provider, thread, run);
            yield* settle;
            const [providerThread] = (yield* read(thread)).providerThreads;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("policy-stop:background"),
                  type: "provider-thread.updated",
                  threadId: thread,
                  runId: run,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...providerThread!,
                    pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command", runId: run }],
                  },
                },
              ],
            });
            yield* stop(parent);
            yield* settle;
            const interrupted = (yield* Ref.get(provider.genericCalls)).filter(
              (call) => call.providerThread.appThreadId === thread,
            );
            // The fixture has no turn left to end, so it fails each attempt of the one request.
            assert.isNotEmpty(interrupted);
            assert.strictEqual(new Set(interrupted.map((call) => call.providerTurnId)).size, 1);
          }),
        );
      }),
    ),
);

it.effect("Stop spares a wake the user wrote in after a restart delivered it again", () =>
  scenario(
    Effect.gen(function* () {
      const { beginRunning, launch, prepare, provider, recover } = yield* setup({
        supportsExact: false,
        onSteer: () => Effect.void,
      });
      const { child, parent, title } = yield* launch(
        Effect.gen(function* () {
          const work = yield* beginRunning;
          const task = yield* delegate(work.child, work.childRun);
          yield* complete(provider, work.child, work.childRun);
          yield* complete(provider, task.thread, task.run);
          yield* awaitWake(work.child);
          yield* drain;
          const wake = (yield* read(work.child)).runs.find((run) => run.id !== work.childRun)!;
          yield* awaitProviderTurn(work.child, wake.id);
          yield* (yield* Orchestrator.OrchestratorV2).dispatch(
            steer(work.child, wake.id, "wake", "Also check this"),
          );
          yield* settle;
          yield* prepare;
          return work;
        }),
      );
      // The second restart follows a Stop that already spared the turn.
      for (const _restart of [1, 2]) {
        yield* TestClock.adjust("1 minute");
        yield* launch(
          Effect.gen(function* () {
            yield* recover;
            yield* settle;
            yield* stop(parent);
            yield* settle;
            assert.include(
              (yield* read(child)).runs.map((run) => run.status),
              "running",
            );
            const notices = (yield* reported(parent, child)).parent;
            assert.lengthOf(
              notices.filter((text) => text === personal(title)),
              1,
            );
            yield* prepare;
          }),
        );
      }
    }),
  ),
);
