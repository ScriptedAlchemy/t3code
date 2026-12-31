// Stop reaches every run of a thread, then the user retries run `a`, whose workspace preparation
// ended; later run `b` has queued policy work. Stop's target, the policy fence and Retry's rules are
// the server's functions. The runs, queued work, markers and restarts are modeled.
import {
  liveStopTarget,
  preparedRunAccepts,
  retryCancelsItem,
  retryReopensRun,
} from "../apps/server/src/orchestration-v2/stopDecisions.ts";
import {
  policyFenceStops,
  reopenPolicyFence,
  stopPolicyFence,
} from "../apps/server/src/plugins/threadPolicyStopFence.ts";

let a: "preparing" | "running" | "ended" | "finished" | "retriedLive" = "preparing";
let b: "none" | "running" | "completed" | "interrupted" = "none";
let workOfB: "none" | "queued" | "started" | "startedAfterStop" | "stopped" = "none";
// Policy work run `a` queued, which it may still start after it finishes.
let workOfA: "none" | "queued" | "started" | "startedAfterStop" | "stopped" = "none";
// The thread's policy Stop. Run `a` has ordinal 1 and `b` ordinal 2.
let fence: { stoppedRunOrdinal: number; exemptRunOrdinals: ReadonlyArray<number> } = {
  stoppedRunOrdinal: 0,
  exemptRunOrdinals: [],
};
let markedA = false;
// Stop reached the run, and the user has not retried it since.
let stoppedA = false;
// The same for `b`, and whether Stop also marked it.
let stopOfB: "none" | "reached" | "marked" = "none";

function statusOfA(): "preparing" | "running" | "interrupted" | "completed" {
  if (a === "preparing" || a === "running") return a;
  return a === "ended" ? "interrupted" : "completed";
}

export function stopThread() {
  // Stop marks the live run, or else the last one that ran.
  const runs: Array<{ id: "a" | "b"; status: ReturnType<typeof statusOfA> }> = [
    { id: "a", status: statusOfA() },
  ];
  if (b !== "none") runs.push({ id: "b", status: b });
  const live = liveStopTarget(runs);
  const marksA = live === undefined ? b === "none" : live.id === "a";
  if (marksA) markedA = true;
  else stopOfB = "marked";
  if (b !== "none" && stopOfB === "none") stopOfB = "reached";
  if (a === "preparing") a = "ended";
  stoppedA = true;
  fence = stopPolicyFence(fence, b === "none" ? 1 : 2);
}

export function deliverInterrupt() {
  if (stoppedA && a === "running") a = "finished";
  if (stopOfB !== "none" && b === "running") b = "interrupted";
}

// Cleanup is durable, so a restart only delays it.
export function runCleanup() {
  if (stopOfB !== "none" && workOfB === "queued") workOfB = "stopped";
  if (stoppedA && workOfA === "queued") workOfA = "stopped";
}

// A restart ends a preparation and every stopped run; another run resumes as itself.
export function restartServer() {
  if (a === "preparing") a = "ended";
  deliverInterrupt();
}

export function startPreparedRun() {
  if (a === "preparing") a = "running";
}

export function retryPreparation() {
  // Another active run blocks a Retry.
  if (b === "running" || !preparedRunAccepts("prepared-run.retry", statusOfA())) return;
  if (a !== "ended") {
    a = "retriedLive";
    return;
  }
  a = "preparing";
  stoppedA = false;
  if (retryCancelsItem({ type: "run_interrupt_request" }, undefined)) markedA = false;
  // `b` starts as soon as it is sent.
  if (retryReopensRun("prepared-run.retry", "preparing"))
    fence = reopenPolicyFence(fence, 1, b === "none" ? [] : [2]);
}

export function sendLaterMessage() {
  if (b === "none" && (a === "ended" || a === "finished")) b = "running";
}

// A run can also complete after Stop, before its interrupt arrives.
export function completeRun() {
  if (a === "running") a = "finished";
  if (b === "running") b = "completed";
}

// ProjectionStore.assertThreadPolicyWork: the marker and the fence, then the run's status.
export function delegate() {
  if (stopOfB === "marked" || policyFenceStops(fence, 2)) return;
  if (b === "running" && workOfB === "none") workOfB = "queued";
}

export function startWork() {
  if (stopOfB === "marked" || policyFenceStops(fence, 2)) return;
  if (workOfB !== "queued" || b === "interrupted") return;
  workOfB = stopOfB === "none" ? "started" : "startedAfterStop";
}

export function delegateFromA() {
  if (markedA || policyFenceStops(fence, 1)) return;
  if (a === "running" && workOfA === "none") workOfA = "queued";
}

export function startWorkOfA() {
  if (markedA || policyFenceStops(fence, 1) || workOfA !== "queued") return;
  workOfA = stoppedA ? "startedAfterStop" : "started";
}

export function stoppedWorkNeverStarts() {
  return workOfB !== "startedAfterStop" && workOfA !== "startedAfterStop";
}

export function onlyAnEndedPreparationIsRetried() {
  return a !== "retriedLive";
}

export function retriedRunCanDelegate() {
  return a !== "running" || stoppedA || (!markedA && !policyFenceStops(fence, 1));
}
