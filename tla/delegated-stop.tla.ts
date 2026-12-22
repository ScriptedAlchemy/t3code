// A parent Stop commits, the user sends a child later work, and only then does the outbox run
// cleanup. One child, one captured run (`source`) and one later run. This checks the protocol, not
// the server. Each switch is one rule of it; false is a race the rule closes.

// Orchestrator.stopCapturedDelegatedThread: later work does not make cleanup skip the source run.
const CLEANUP_ACTS_PAST_LATER_WORK: boolean = true;
// Same function: the source run gets a provider interrupt, not only a Stop marker.
const CLEANUP_INTERRUPTS_SOURCE: boolean = true;
// EventSink.captureDelegatedStopScope: a source run with a remote task is marked at commit.
const STOP_MARKS_REMOTE_SOURCE: boolean = true;
// EffectWorker "delegated-tasks.stop": a legacy effect with no captured scope does nothing.
const CLEANUP_REQUIRES_SCOPE: boolean = true;

let hasRemoteTask = false;
let source: "running" | "interrupted" | "completed" = "running";
let later: "none" | "queued" | "running" | "held" | "interrupted" = "none";
let stop: "none" | "pending" | "done" = "none";
let scoped = false;
let sourceMarked = false;
let interruptPending = false;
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

export function completeSource() {
  if (source !== "running") return;
  source = "completed";
  interruptPending = false;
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
  if (later === "queued") later = "held";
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
  if (!CLEANUP_ACTS_PAST_LATER_WORK || source !== "running") return;
  sourceMarked = true;
  if (CLEANUP_INTERRUPTS_SOURCE) interruptPending = true;
}

// EventSink admission: a pending scoped Stop or a Stop marker refuses the source run's delegation.
function delegate() {
  const refused = sourceMarked || stop === "pending";
  if (scoped && !refused) delegatedAfterStop = true;
}

export function delegateLocally() {
  if (source === "running") delegate();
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

export function laterWorkIsUntouched() {
  return later !== "held" && later !== "interrupted";
}
