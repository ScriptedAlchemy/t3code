import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPolicyScope } from "@t3tools/contracts/threadPolicy";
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

// Ticks are seconds apart. A brief fault clears within a few; a card that never works must not
// warn on every one.
const PROMPT_RETRIES = 3;
const RETRY_DELAY_MS = 5_000;
const RETRY_DELAY_MAX_MS = 60 * 60_000;

/** Commits each expiry when it is due, so thread lists hear of it with no client asking. */
export const makeSweep = Effect.gen(function* () {
  const approvals = yield* ThreadPolicyApprovalStore.ThreadPolicyApprovalStore;
  const eventSink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // A proposal lasts far longer than the hint, so a new one never has to invalidate it.
  const due = DueHint.make();
  let unpublished: Set<string> | null = null;
  const retries = new Map<string, { readonly failures: number; readonly atMs: number }>();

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
    // Keyed by project too: a thread turned into a project may still have cards from the old one.
    const expired = new Map(
      pending
        .filter((entry) => entry.expiresAt <= nowIso)
        .map(({ scope }) => [`${scope.projectId}:${scope.threadId}`, scope] as const),
    );
    unpublished ??= new Set(waiting.map(({ id }) => id));
    const live = new Set<string>();
    const attempt = <E, R>(key: string, threadId: string, work: Effect.Effect<unknown, E, R>) =>
      Effect.suspend(() => {
        live.add(key);
        const failures = retries.get(key)?.failures ?? 0;
        if ((retries.get(key)?.atMs ?? nowMs) > nowMs) return Effect.succeed(false);
        return work.pipe(
          Effect.as(true),
          Effect.tap(() => Effect.sync(() => retries.delete(key))),
          Effect.catch((cause) => {
            const delay = RETRY_DELAY_MS * 2 ** Math.max(0, failures + 1 - PROMPT_RETRIES);
            retries.set(key, {
              failures: failures + 1,
              atMs: nowMs + Math.min(delay, RETRY_DELAY_MAX_MS),
            });
            return Effect.logWarning("Thread policy approval could not be updated", {
              threadId,
              cause,
            }).pipe(Effect.as(false));
          }),
        );
      });
    for (const [key, scope] of expired) {
      yield* attempt(
        key,
        scope.threadId,
        threads.withLock(
          scope.threadId,
          eventSink.commitCommand(PolicyApproval.expiryCommand(scope, now)),
        ),
      );
    }
    for (const { id, scope } of waiting) {
      if (!unpublished.has(id)) continue;
      if (yield* attempt(id, scope.threadId, publish(id, scope))) unpublished.delete(id);
    }
    for (const key of retries.keys()) if (!live.has(key)) retries.delete(key);
    const next = [
      ...waiting.map((entry) => Date.parse(entry.expiresAt)),
      ...Array.from(retries.values(), ({ atMs }) => atMs),
    ];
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
