import { CommandId, type ThreadPolicyScope } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { stableId } from "../plugins/DomainPlanner.ts";
import * as ThreadPolicyApprovalStore from "../plugins/ThreadPolicyApprovalStore.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as EventSink from "./EventSink.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

/** Commits each expiry when it is due, so thread lists hear of it with no client asking. */
export const makeSweep = Effect.gen(function* () {
  const approvals = yield* ThreadPolicyApprovalStore.ThreadPolicyApprovalStore;
  const eventSink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // A proposal lasts far longer than the hint, so a new one never has to invalidate it.
  const due = DueHint.make();
  let published = false;

  // A client that resumes from cached rows reads only threads with newer events, so it would
  // never see a request made before summaries carried them. The receipt keeps this to one event.
  const publish = (id: string, scope: ThreadPolicyScope) =>
    threads.withLock(
      scope.threadId,
      Effect.gen(function* () {
        const record = yield* approvals.get(id, scope);
        if (record?.status !== "pending") return;
        const commandId = CommandId.make(stableId("thread-policy-approval-summary", id));
        yield* eventSink.commitCommand({
          commandId,
          threadId: scope.threadId,
          commandType: "thread.policy.approvals.publish",
          acceptedAt: yield* DateTime.now,
          events: [
            PolicyApproval.notice(
              ThreadPolicyApprovalStore.toPublicApproval(record),
              commandId,
              DateTime.makeUnsafe(record.requestedAt),
            ),
          ],
          effects: [],
        });
      }),
    );

  return Effect.fn("ThreadPolicyApprovalWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const version = yield* due.version;
    const nowIso = DateTime.formatIso(now);
    const pending = yield* approvals.listPending;
    const waiting = pending.filter((entry) => entry.expiresAt > nowIso);
    const expired = new Map(
      pending
        .filter((entry) => entry.expiresAt <= nowIso)
        .map(({ scope }) => [scope.threadId, scope] as const),
    );
    let failed = false;
    const attempt = <E, R>(threadId: string, work: Effect.Effect<unknown, E, R>) =>
      work.pipe(
        Effect.catch((cause) => {
          failed = true;
          return Effect.logWarning("Thread policy approval could not be updated", {
            threadId,
            cause,
          });
        }),
      );
    for (const scope of expired.values()) {
      yield* attempt(
        scope.threadId,
        threads.withLock(
          scope.threadId,
          eventSink.commitCommand(PolicyApproval.expiryCommand(scope, now)),
        ),
      );
    }
    if (!published) {
      for (const { id, scope } of waiting) yield* attempt(scope.threadId, publish(id, scope));
    }
    // The next tick retries a failure.
    if (failed) return;
    published = true;
    const next = waiting.map((entry) => Date.parse(entry.expiresAt));
    yield* due.record(version, Math.min(...next), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const approvals = yield* Effect.serviceOption(
      ThreadPolicyApprovalStore.ThreadPolicyApprovalStore,
    );
    if (Option.isNone(approvals)) return;
    const sweep = yield* makeSweep.pipe(
      Effect.provideService(ThreadPolicyApprovalStore.ThreadPolicyApprovalStore, approvals.value),
    );
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("thread-policy-approvals", sweep());
  }),
);
