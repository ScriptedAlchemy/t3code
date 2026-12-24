// A parent Stop could not settle a child in its commit (stop-commit.tla.ts), so only the outbox's
// cleanup stops it, and the user can send the child later work first. One child, one captured run
// (`source`) and one later run. This checks the protocol, not the server. Each switch is one rule of
// it; false is a race the rule closes.

// Orchestrator.stopCapturedDelegatedThread: later work does not make cleanup skip the source run.
const CLEANUP_ACTS_PAST_LATER_WORK: boolean = true;
// Same function: the source run gets a provider interrupt, not only a Stop marker.
const CLEANUP_INTERRUPTS_SOURCE: boolean = true;
// Same function: a finished source run is marked too, even before it owns background work.
const CLEANUP_MARKS_SETTLED_SOURCE: boolean = true;
// EffectOutbox.cancelUnsettled: interrupting the source keeps a steer parked for the later run.
const INTERRUPT_SPARES_LATER_STEERS: boolean = true;
// EventSink.captureDelegatedStopScope: a source run with a remote task is marked at commit. Here the
// rule above closes the same race, so the check fails only with both off.
const STOP_MARKS_REMOTE_SOURCE: boolean = true;
// EffectWorker "delegated-tasks.stop": a legacy effect with no captured scope does nothing.
const CLEANUP_REQUIRES_SCOPE: boolean = true;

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

export function commitStop(withScope: boolean, withRemoteTask: boolean) {
  if (stop !== "none") return;
  stop = "pending";
  scoped = withScope;
  hasRemoteTask = withRemoteTask;
  if (scoped && hasRemoteTask && STOP_MARKS_REMOTE_SOURCE) sourceMarked = true;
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

export function runCleanup() {
  if (stop !== "pending") return;
  stop = "done";
  if (!scoped) {
    if (!CLEANUP_REQUIRES_SCOPE) stopThread();
    return;
  }
  if (later === "none") {
    stopThread();
    return;
  }
  if (!CLEANUP_ACTS_PAST_LATER_WORK) return;
  if (source === "running") interruptPending = CLEANUP_INTERRUPTS_SOURCE;
  else if (!CLEANUP_MARKS_SETTLED_SOURCE) return;
  if (laterSteer === "parked" && !INTERRUPT_SPARES_LATER_STEERS) laterSteer = "dropped";
  sourceMarked = true;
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
