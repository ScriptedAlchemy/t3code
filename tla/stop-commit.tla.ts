// A parent Stop settles a child in its commit and cleanup runs later; in between the server restarts,
// a grandchild finishes, or the user messages, steers or retries the child. Stop's choice of runs and
// wakes, cleanup's scope and what Retry cancels are the server's functions; the rest is modeled.
import { stopsCapturedSourcesOnly } from "../apps/server/src/orchestration-v2/capturedStopCleanup.ts";
import {
  liveStopTarget,
  queuedRunOnStop,
  retryCancelsItem,
  stopCohortRunIds,
} from "../apps/server/src/orchestration-v2/stopDecisions.ts";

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
  sourceMarked = liveStopTarget([{ status: "running" as const }]) !== undefined;
  const tasks = delegated ? [{ origin: "app_owned", runId: "source" }] : [];
  wakeOpen = delegated && !stopCohortRunIds(["source"], [{ id: "source" }], tasks).has("source");
  const queued = queuedRunOnStop({ status: "queued" }, { buffered: false, unattendedWake: false });
  queueOpen = hasQueued && queued === "keep";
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
  if (retryCancelsItem({ type: "run_interrupt_request" }, undefined)) sourceMarked = false;
}

export function runCleanup() {
  if (stop !== "pending") return;
  stop = "done";
  if (later !== "sent") return;
  const captured = {
    settled: true as const,
    lastRunOrdinal: 1,
    runs: [{ runId: "source", attemptId: "first" }],
  };
  const runs = [
    { id: "source", ordinal: 1, activeAttemptId: "first" },
    { id: "later", ordinal: 2, activeAttemptId: "first" },
  ];
  if (!stopsCapturedSourcesOnly(captured, runs)) later = "interrupted";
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
