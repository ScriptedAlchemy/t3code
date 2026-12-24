// Stop reaches every run of a thread, and the user then retries one whose workspace preparation
// ended. Run `a` prepares a workspace. Run `b` is a later message, whose queued policy child work
// Stop's cleanup ends only later. This checks the protocol, not the server. Each switch is one rule
// of it; false is a race the rule closes.

// EventSink "prepared-run.retry": Retry lifts the thread's Stop limit from the run it reuses.
const RETRY_LIFTS_LIMIT: boolean = true;
// ThreadPolicyContinuationStore.reopenRun: the limit stays when it covers a later run that started.
const RETRY_SPARES_LATER_RUNS: boolean = true;
// Same function: when the limit stays, the retried run alone is exempt from it.
const RETRY_EXEMPTS_RUN: boolean = true;
// ThreadPolicyContinuationStore.cancelThread: the next Stop removes every exemption.
const STOP_CLEARS_EXEMPTION: boolean = true;
// Orchestrator.dispatchPreparedRunRetry: Retry cancels the Stop marker of the run it reuses.
const RETRY_CANCELS_MARKER: boolean = true;
// Orchestrator.preparedRunState: only an ended preparation can be retried.
const RETRY_NEEDS_ENDED_RUN: boolean = true;
// ThreadPolicyContinuationStore.cancelThread: Stop covers every run so far, not only the live one.
const STOP_RAISES_LIMIT: boolean = true;

let a: "preparing" | "running" | "ended" | "finished" | "retriedLive" = "preparing";
let b: "none" | "running" | "completed" | "interrupted" = "none";
let workOfB: "none" | "queued" | "started" | "startedAfterStop" | "stopped" = "none";
// Policy work run `a` queued, which it may still start after it finishes.
let workOfA: "none" | "queued" | "started" | "startedAfterStop" | "stopped" = "none";
// Runs up to this ordinal may not do policy work, except the exempt one.
let limit: 0 | 1 | 2 = 0;
let exempt: 0 | 1 = 0;
let markedA = false;
// Stop reached the run, and the user has not retried it since.
let stoppedA = false;
// The same for `b`, and whether Stop also marked it.
let stopOfB: "none" | "reached" | "marked" = "none";

export function stopThread() {
  // Stop marks the live run, or else the last one that ran.
  const marksA = a === "preparing" || a === "running" || b === "none";
  if (marksA) markedA = true;
  else stopOfB = "marked";
  if (b !== "none" && stopOfB === "none") stopOfB = "reached";
  if (a === "preparing") a = "ended";
  stoppedA = true;
  if (STOP_RAISES_LIMIT) limit = b === "none" ? 1 : 2;
  if (STOP_CLEARS_EXEMPTION) exempt = 0;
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
  if (b === "running" || a === "finished") return;
  if (a !== "ended") {
    if (!RETRY_NEEDS_ENDED_RUN) a = "retriedLive";
    return;
  }
  a = "preparing";
  stoppedA = false;
  if (RETRY_CANCELS_MARKER) markedA = false;
  if (!RETRY_LIFTS_LIMIT) return;
  if (!(RETRY_SPARES_LATER_RUNS && limit === 2)) limit = 0;
  else if (RETRY_EXEMPTS_RUN) exempt = 1;
}

export function sendLaterMessage() {
  if (b === "none" && (a === "ended" || a === "finished")) b = "running";
}

// A run can also complete after Stop, before its interrupt arrives.
export function completeRun() {
  if (a === "running") a = "finished";
  if (b === "running") b = "completed";
}

// ProjectionStore.assertThreadPolicyWork: the marker and the limit, then the run's status. Every
// reader of the limit honors the exemption, which only the retried run `a` can hold.
export function delegate() {
  if (stopOfB === "marked" || limit === 2) return;
  if (b === "running" && workOfB === "none") workOfB = "queued";
}

export function startWork() {
  if (stopOfB === "marked" || limit === 2) return;
  if (workOfB !== "queued" || b === "interrupted") return;
  workOfB = stopOfB === "none" ? "started" : "startedAfterStop";
}

export function delegateFromA() {
  if (markedA || (limit !== 0 && exempt !== 1)) return;
  if (a === "running" && workOfA === "none") workOfA = "queued";
}

export function startWorkOfA() {
  if (markedA || (limit !== 0 && exempt !== 1) || workOfA !== "queued") return;
  workOfA = stoppedA ? "startedAfterStop" : "started";
}

export function stoppedWorkNeverStarts() {
  return workOfB !== "startedAfterStop" && workOfA !== "startedAfterStop";
}

export function onlyAnEndedPreparationIsRetried() {
  return a !== "retriedLive";
}

export function retriedRunCanDelegate() {
  return a !== "running" || stoppedA || (!markedA && !(limit !== 0 && exempt !== 1));
}
