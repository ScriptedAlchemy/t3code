import type { ThreadPolicyRefusal } from "@t3tools/contracts/threadPolicy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";

const parkReason = (
  refusal: ThreadPolicyRefusal,
): "unavailable" | "incompatible" | "stale" | "blocked" | undefined => {
  switch (refusal.reason) {
    case "unavailable":
      return "unavailable";
    case "incompatible":
    case "invalid-config":
      return "incompatible";
    case "stale-binding":
    case "stale-decision":
      return "stale";
    case "busy":
      return "blocked";
    default:
      return undefined;
  }
};

/** The worker only drives durable observations; provider I/O remains in the ordinary outbox. */
export const processOnce = Effect.fn("ThreadPolicyContinuationWorker.processOnce")(function* (
  workerId = `thread-policy-continuation:${process.pid}`,
) {
  const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const observations = yield* store.listReady();
  const counts = yield* Effect.forEach(
    observations,
    (record) =>
      Effect.gen(function* () {
        const claim = yield* store.claim({
          observationId: record.observation.observationId,
          workerId,
        });
        if (claim === null) return 0;
        yield* orchestrator.processThreadContinuation(claim).pipe(
          Effect.catch((refusal) => {
            const reason = parkReason(refusal);
            return reason === undefined
              ? store.fail(claim, "invalid-decision")
              : store.park(claim, reason);
          }),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () =>
              Effect.logWarning("Thread policy continuation could not finish", {
                threadId: claim.observation.threadId,
                observationId: claim.observation.observationId,
              }).pipe(Effect.andThen(store.retryOrFail(claim, "failed"))),
          ),
        );
        return 1;
      }),
    { concurrency: 4 },
  );
  return counts.reduce<number>((total, count) => total + count, 0);
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const continuationStore = yield* Effect.serviceOption(
      ThreadPolicyContinuationStore.ThreadPolicyContinuationStore,
    );
    if (Option.isNone(continuationStore)) return;
    const store = continuationStore.value;
    const run = processOnce().pipe(
      Effect.provideService(ThreadPolicyContinuationStore.ThreadPolicyContinuationStore, store),
    );
    yield* forkParked(
      Effect.gen(function* () {
        const handled = yield* run.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () =>
              Effect.logWarning("Thread policy continuation scan could not finish").pipe(
                Effect.as(0),
              ),
          ),
        );
        if (handled === 0) {
          const unfinished = yield* store.hasUnfinished.pipe(Effect.orElseSucceed(() => true));
          yield* unfinished
            ? store.awaitAvailable.pipe(
                Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.void }),
              )
            : store.awaitAvailable;
        }
      }).pipe(Effect.forever),
    );
  }),
);
