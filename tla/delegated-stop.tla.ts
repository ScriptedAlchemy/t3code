// A Stop that could not settle a child in its commit (stop-commit.tla.ts) leaves it to the outbox's
// cleanup, and the user can send the child later work first: one captured run (`source`), one later.
// What cleanup and the Stop's commit interrupt, mark and cancel are the server's own functions. The
// runs, the user, the provider, delegation admission and `thread.stop` are modeled.
import {
  capturedSourceInterrupt,
  capturedSourceRunIds,
  hasStopTargets,
  remoteFollowUpSources,
  steersReachedByInterrupt,
  stopsCapturedSourcesOnly,
} from "../apps/server/src/orchestration-v2/capturedStopCleanup.ts";

const SOURCE = "source";
const captured = { lastRunOrdinal: 1, runs: [{ runId: SOURCE, attemptId: "source-attempt" }] };

let hasRemoteTask = false;
let source: "running" | "interrupted" | "completed" = "running";
// A finished source's native subagent, which can still delegate and can hold the queue.
let backgroundPending = false;
let later: "none" | "queued" | "running" | "heldByStop" | "heldByBackground" | "interrupted" =
  "none";
let stop: "none" | "pending" | "done" = "none";
let scoped = false;
let sourceMarked = false;
let interruptPending = false;
let laterSteer: "none" | "parked" | "dropped" = "none";
let delegatedAfterStop = false;

function sourceRun() {
  return {
    id: SOURCE,
    ordinal: 1,
    activeAttemptId: "source-attempt",
    rootNodeId: "source-node",
    providerThreadId: "provider-thread",
    status: source,
  };
}

export function commitStop(withScope: boolean, withRemoteTask: boolean) {
  if (stop !== "none") return;
  stop = "pending";
  scoped = withScope;
  hasRemoteTask = withRemoteTask;
  const tasks = withRemoteTask ? [{ origin: "app_owned", remoteChild: true }] : [];
  if (scoped && remoteFollowUpSources(false, tasks, [sourceRun()]).length > 0) sourceMarked = true;
}

export function sendLaterWork() {
  if (stop !== "pending" || later !== "none") return;
  later = source === "running" ? "queued" : "running";
}

export function startLaterWork() {
  if (later === "queued" && source !== "running") later = "running";
}

export function parkSteerForLaterWork() {
  if (later === "running" && laterSteer === "none") laterSteer = "parked";
}

export function completeSource() {
  if (source !== "running") return;
  source = "completed";
  interruptPending = false;
}

export function reportBackgroundWork() {
  if (source !== "running") backgroundPending = true;
}

export function holdLaterWork() {
  if (later === "queued" && backgroundPending) later = "heldByBackground";
}

export function deliverInterrupt() {
  if (!interruptPending) return;
  source = "interrupted";
  interruptPending = false;
}

// `thread.stop` marks the run it interrupts, or else the last run that executed.
function stopThread() {
  if (later === "running") {
    later = "interrupted";
    return;
  }
  if (later === "queued") later = "heldByStop";
  sourceMarked = true;
  if (source === "running") interruptPending = true;
}

// `run.interrupt` of the source. A finished run without a provider turn gets only the marker.
function interruptSource() {
  const interrupt = capturedSourceInterrupt(captured, sourceRun(), {
    live: source === "running",
    executed: true,
  });
  if (interrupt === undefined || (source !== "running" && !interrupt.markSettled)) return;
  if (source === "running") interruptPending = true;
  const reached = steersReachedByInterrupt<string>({ type: "run.interrupt" }, SOURCE);
  if (laterSteer === "parked" && (reached.steerRunId ?? "later") === "later")
    laterSteer = "dropped";
  sourceMarked = true;
}

export function runCleanup() {
  if (stop !== "pending") return;
  stop = "done";
  if (!hasStopTargets(scoped ? captured : undefined)) return;
  // A legacy Stop names no runs, so a cleanup that acted on one could only stop the whole thread.
  if (!scoped) {
    stopThread();
    return;
  }
  const runs = [sourceRun()];
  if (later !== "none")
    runs.push({ ...sourceRun(), id: "later", ordinal: 2, activeAttemptId: "later-attempt" });
  if (!stopsCapturedSourcesOnly(captured, runs)) {
    stopThread();
    return;
  }
  // The child was not settled at commit, so its source is a pending one.
  if (capturedSourceRunIds(captured, [SOURCE]).includes(SOURCE)) interruptSource();
}

// EventSink admission: a pending scoped Stop or a Stop marker refuses the source run's delegation.
function delegate() {
  const refused = sourceMarked || stop === "pending";
  if (scoped && !refused) delegatedAfterStop = true;
}

// Orchestrator.dispatchDelegatedTaskRequest: a finished run needs pending background work and must
// be the thread's latest run that is not held.
export function delegateLocally() {
  const isLatest = later === "none" || later === "heldByStop" || later === "heldByBackground";
  if (source === "running" || (backgroundPending && isLatest)) delegate();
}

export function followUpRemotely() {
  if (hasRemoteTask) delegate();
}

export function stoppedSourceCannotDelegate() {
  return !delegatedAfterStop;
}

export function stopReachesSource() {
  return !scoped || stop !== "done" || source !== "running" || interruptPending;
}

// Background work may hold later work; Stop may not.
export function laterWorkIsUntouched() {
  return later !== "heldByStop" && later !== "interrupted";
}

export function laterSteerIsKept() {
  return laterSteer !== "dropped";
}
