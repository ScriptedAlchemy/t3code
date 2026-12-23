import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, type OrchestrationV2Run, type RunId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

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

const setup = Effect.fn("ThreadPolicyStop.setup")(function* (options: ProviderOptions) {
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
      input.command.text === "create"
        ? route(input, undefined, "initial")
        : { type: "augment", plan: plan(1, []) },
    ).pipe(
      Effect.andThen(effect),
      Effect.provide(
        layerRuntime("policy-stop", undefined, provider.layer, path.join(root, "state.sqlite")),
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
  return { begin, beginRunning, launch, provider, starts };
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
              parent: [
                `"${title}" did not answer Stop, so it may still be running. Open it and stop it there.`,
              ],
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
            parent: [
              `"${title}" did not answer Stop, so it may still be running. Open it and stop it there.`,
            ],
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
      const { beginRunning, launch, starts } = yield* setup({ supportsExact: false });
      const { child, parent } = yield* launch(
        beginRunning.pipe(Effect.tap(({ parent }) => stop(parent))),
      );
      const before = starts.length;
      yield* TestClock.adjust("1 minute");
      yield* launch(
        Effect.gen(function* () {
          const settings = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true });
          yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use((service) =>
            service.reconcile("startup"),
          ).pipe(
            Effect.provide(
              ProviderRuntimeRecovery.layer.pipe(
                Layer.provide(Layer.merge(IdAllocator.layer, settings)),
                Layer.provide(SecureRandom.layerWebCrypto),
              ),
            ),
          );
          yield* (yield* Orchestrator.OrchestratorV2).recoverDelegatedTasks;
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
