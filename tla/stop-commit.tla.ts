// A parent Stop settles a child in its own commit, and only later does the outbox run cleanup. In
// between the server can restart, a grandchild can finish, and the user can message, steer or retry
// the child. One child with a run Stop reached (`source`), a run queued before Stop and a later run.
// This checks the protocol, not the server. Each switch is one rule of it; false is a race it closes.

// Orchestrator.settleDelegatedChild: Stop marks the source run.
const STOP_MARKS_CHILD: boolean = true;
// Same function: Stop holds what the child had queued.
const STOP_HOLDS_QUEUE: boolean = true;
// Same function: Stop closes the wakes the child is owed by its own tasks.
const STOP_CLOSES_WAKES: boolean = true;
// Orchestrator.stopCapturedDelegatedThread: cleanup leaves later runs of a settled child alone.
const CLEANUP_SPARES_LATER_WORK: boolean = true;
// Orchestrator "prepared-run.retry": the user's Retry lifts the Stop from the run it reuses.
const RETRY_REOPENS: boolean = true;

// A restart cuts a running source, which then resumes by itself unless Stop reached it.
let source: "running" | "cut" | "interrupted" | "completed" | "retried" = "running";
let stop: "none" | "pending" | "done" = "none";
let sourceMarked = false;
// The child waits on a task of its own, or has a run queued, that Stop did not close.
let wakeOpen = false;
let queueOpen = false;
let later: "none" | "sent" | "interrupted" = "none";
let steer: "none" | "taken" | "lost" = "none";
let ranAfterStop = false;

export function commitStop(delegated: boolean, hasQueued: boolean) {
  if (stop !== "none") return;
  stop = "pending";
  sourceMarked = STOP_MARKS_CHILD;
  wakeOpen = delegated && !STOP_CLOSES_WAKES;
  queueOpen = hasQueued && !STOP_HOLDS_QUEUE;
}

export function restartServer() {
  if (stop !== "none" && source === "running") source = "cut";
}

export function resumeSource() {
  if (source !== "cut") return;
  source = sourceMarked ? "interrupted" : "running";
  if (!sourceMarked) ranAfterStop = true;
}

export function completeSource() {
  if (stop !== "none" && source === "running") source = "completed";
}

export function deliverInterrupt() {
  if (stop === "none" || source !== "running") return;
  source = "interrupted";
  if (steer === "taken") steer = "lost";
}

export function startQueued() {
  if (queueOpen && source === "completed") ranAfterStop = true;
}

export function finishGrandchild() {
  if (wakeOpen && source === "completed") ranAfterStop = true;
}

// A steer into a marked run is refused, which returns the text to the user.
export function steerSource() {
  if (stop !== "none" && source === "running" && !sourceMarked) steer = "taken";
}

export function sendLaterWork() {
  if (stop !== "none" && later === "none" && source !== "retried") later = "sent";
}

// Only a run that Stop ended during workspace preparation can be retried.
export function retrySource() {
  if (source !== "interrupted" || later !== "none") return;
  source = "retried";
  if (RETRY_REOPENS) sourceMarked = false;
}

export function runCleanup() {
  if (stop !== "pending") return;
  stop = "done";
  if (later === "sent" && !CLEANUP_SPARES_LATER_WORK) later = "interrupted";
}

export function stoppedChildStaysStopped() {
  return !ranAfterStop;
}

export function acceptedSteerIsKept() {
  return steer !== "lost";
}

export function laterWorkIsUntouched() {
  return later !== "interrupted";
}

export function retriedRunCanDelegate() {
  return source !== "retried" || !sourceMarked;
}
