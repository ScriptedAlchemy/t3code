// One user message sent into a running run. Its steer can be prepared, refused, taken, or taken with
// its reply lost, while the turn ends, the run fails, the user stops it, the session is replaced or
// the server restarts. This checks the protocol, not the server. Each switch is one rule of it;
// false is a way the message was lost or repeated.

// Adapters: a steer for a turn that already ended is declined, not reported as an ordinary error.
const ENDED_TURN_DECLINES: boolean = true;
// Adapters: a lost reply is `deliveryUnknown`, which the host reports instead of retrying.
const LOST_REPLY_IS_FINAL: boolean = true;
// EffectWorker "provider-turn.steer": a refused steer runs next, whatever its attempt count.
const REFUSAL_RUNS_NEXT: boolean = true;
// Same place: a steer that never got out runs next once its attempts are used up. This also covers
// ENDED_TURN_DECLINES, so the check fails for that one only with both off.
const LAST_ATTEMPT_RUNS_NEXT: boolean = true;
// RunExecutionService finalization: a failed run settles the steer it cancels.
const FAILED_RUN_SETTLES: boolean = true;
// Same place: a failed run cancels its unsettled steer, so its checkpoint can start.
const FAILED_RUN_CANCELS: boolean = true;
// ProviderRuntimeRecoveryService.reconcile: a restart settles steers before cancelling them.
const RESTART_SETTLES: boolean = true;
// Same place: a restart reports an accepted steer whose read was never recorded, as the agent may
// have read it just before.
const RESTART_REPORTS_UNRECORDED: boolean = true;
// EventSink.lostSteerEvents: a cancelled steer that was attempted is reported, not sent again.
const ATTEMPTED_IS_REPORTED: boolean = true;
// Orchestrator.requeueUnreadSteers: a steer that Stop reached is not sent again.
const REQUEUE_RESPECTS_STOP: boolean = true;
// Orchestrator.dispatchMessage and EventSink.commitCommand: a steer that Stop kept back is reported.
const STOP_REPORTS: boolean = true;
// Orchestrator.steersReachedByInterrupt: interrupting another run leaves this run's steer.
const INTERRUPT_SPARES_OTHER_RUNS: boolean = true;
// unconfirmedSteerNotice: every path that reports a message writes the same notice.
const ONE_NOTICE_PER_MESSAGE: boolean = true;

let sent = false;
let run: "running" | "completed" | "failed" | "stopped" | "cut" = "running";
// The adapter's turn can end long before the host's run does.
let turn: "open" | "ended" = "open";
let effect: "none" | "waiting" | "attempting" | "settled" | "cancelled" = "none";
let attempts: 0 | 1 | 2 = 0;
let request: "none" | "preparing" | "sent" = "none";
// The user's message item: `pending` means the host sends it once its run has ended.
let item: "completed" | "pending" | "cancelled" = "completed";
// The agent's copy. `dropped` was certainly never read.
let copy: "none" | "unread" | "read" | "dropped" = "none";
let accepted = false;
let next: "none" | "queued" | "started" = "none";
let stopRequested = false;
let stoppedByUser = false;
let notices: 0 | 1 | 2 = 0;
let sentTwice = false;
let withheld = false;
let sentAfterStop = false;

const unsettled = () => effect === "waiting" || effect === "attempting";

function report() {
  if (notices === 0) notices = 1;
  else if (!ONE_NOTICE_PER_MESSAGE) notices = 2;
}

function deliver() {
  if (copy === "unread" || copy === "read") sentTwice = true;
  copy = "unread";
}

function runNext() {
  request = "none";
  effect = "settled";
  item = "completed";
  if (stopRequested) {
    stoppedByUser = true;
    if (STOP_REPORTS) report();
    return;
  }
  if (next === "none") next = "queued";
}

function refuse() {
  if (REFUSAL_RUNS_NEXT || attempts < 2) {
    runNext();
    return;
  }
  request = "none";
  effect = "settled";
  report();
  if (copy === "none") withheld = true;
}

function failUnsent() {
  request = "none";
  if (run === "completed") runNext();
  else if (attempts < 2) effect = "waiting";
  else if (LAST_ATTEMPT_RUNS_NEXT) runNext();
  else effect = "settled";
}

// The agent is gone while the host lives. The host has seen every read it recorded.
function loseAgent() {
  if (!accepted || item !== "pending") return;
  if (copy === "read") item = "completed";
  if (copy === "unread") copy = "dropped";
}

// Cancels an unsettled steer together with what the user is owed for it.
function settleCancelled(processLost: boolean) {
  request = "none";
  effect = "cancelled";
  if (stopRequested) {
    item = "pending";
  } else if (attempts === 0 || !ATTEMPTED_IS_REPORTED) {
    item = "pending";
  } else if (item !== "pending" || (processLost && run === "cut")) {
    item = "completed";
    report();
  }
}

export function sendMessage() {
  if (sent) return;
  sent = true;
  if (run === "running" && !stopRequested) {
    effect = "waiting";
    return;
  }
  sentAfterStop = stopRequested;
  next = "queued";
}

export function attempt() {
  if (effect !== "waiting" || attempts === 2) return;
  attempts = attempts === 0 ? 1 : 2;
  effect = "attempting";
  // ProviderTurnControlService.steer finds the turn over before it asks the adapter.
  if (run !== "running") runNext();
  else if (turn === "open") request = "preparing";
  else if (ENDED_TURN_DECLINES) refuse();
  else failUnsent();
}

export function failToPrepare() {
  if (request === "preparing") failUnsent();
}

export function transmit() {
  if (request !== "preparing") return;
  if (turn === "ended") {
    refuse();
    return;
  }
  request = "sent";
  deliver();
}

export function readMessage() {
  if (copy === "unread") copy = "read";
}

// The read reaches the host later, so a restart can fall in between.
export function recordRead() {
  if (copy === "read" && item === "pending") item = "completed";
}

export function refuseRequest() {
  if (request !== "sent" || copy !== "unread") return;
  copy = "dropped";
  refuse();
}

export function acceptRequest() {
  if (request !== "sent" || copy === "dropped") return;
  request = "none";
  effect = "settled";
  accepted = true;
  // Codex, OpenCode 2, Kiro and Pi report the read separately.
  if (turn === "open") item = "pending";
}

export function loseReply() {
  if (request !== "sent") return;
  // Codex ended the turn without recording the steer, so it was not read.
  if (copy === "dropped") {
    refuse();
  } else if (LOST_REPLY_IS_FINAL) {
    request = "none";
    effect = "settled";
    item = "completed";
    report();
  } else {
    failUnsent();
  }
}

export function endTurn(agentKeepsUnread: boolean) {
  if (turn === "ended") return;
  turn = "ended";
  // The agent records what it read before it ends the turn.
  if (copy === "read") item = "completed";
  if (copy !== "unread") return;
  // A live Claude still reads a message it holds; the other agents drop it with the turn.
  if (agentKeepsUnread) {
    item = "completed";
    return;
  }
  copy = "dropped";
  item = "pending";
}

export function completeRun() {
  if (run === "running" && turn === "ended") run = "completed";
}

// `adapterReports`: Codex reports the requests it never answered before its stream fails.
export function failRun(adapterReports: boolean) {
  if (run !== "running" || stopRequested) return;
  run = "failed";
  turn = "ended";
  if (request === "sent" && copy !== "dropped" && adapterReports) {
    item = "completed";
    report();
  }
  loseAgent();
  if (!unsettled() || !FAILED_RUN_CANCELS) return;
  if (FAILED_RUN_SETTLES) {
    settleCancelled(false);
  } else {
    request = "none";
    effect = "cancelled";
  }
}

export function replaceSession() {
  if (run !== "running") return;
  turn = "ended";
  loseAgent();
}

export function restartServer() {
  const cut = run === "running";
  if (cut) run = "cut";
  turn = "ended";
  if (!unsettled()) {
    if (!cut || !accepted || item !== "pending") return;
    // Nothing tells whether the agent, which ended with the server, had read it.
    if (stopRequested || !RESTART_REPORTS_UNRECORDED) return;
    item = "completed";
    report();
    return;
  }
  if (RESTART_SETTLES) {
    settleCancelled(true);
  } else {
    request = "none";
    effect = "cancelled";
  }
}

export function requestStop() {
  if (run !== "running" || stopRequested) return;
  stopRequested = true;
  // A steer in flight still records its outcome; one that waits is dropped with the run.
  if (effect !== "waiting") return;
  effect = "cancelled";
  stoppedByUser = true;
  if (STOP_REPORTS) item = "pending";
}

// Orchestrator: a provider that never confirms the Stop may never answer its steer either.
export function settleStop() {
  if (run !== "running" || !stopRequested) return;
  run = "stopped";
  turn = "ended";
  loseAgent();
  if (!unsettled()) return;
  request = "none";
  effect = "cancelled";
  stoppedByUser = true;
  if (STOP_REPORTS) item = "pending";
}

export function interruptAnotherRun() {
  if (INTERRUPT_SPARES_OTHER_RUNS || effect !== "waiting") return;
  effect = "cancelled";
}

export function requeueUnread() {
  if (item !== "pending" || run === "running" || unsettled()) return;
  if (stopRequested && REQUEUE_RESPECTS_STOP) {
    item = "cancelled";
    stoppedByUser = true;
    report();
    return;
  }
  item = "completed";
  if (next === "none") next = "queued";
}

export function startNext() {
  // The next run waits for the ended run's checkpoint, which waits for its steer.
  if (next !== "queued" || run === "running" || unsettled()) return;
  next = "started";
  deliver();
}

export function sentAtMostOnce() {
  return !sentTwice;
}

export function neverLostSilently() {
  if (!sent || unsettled()) return true;
  return (
    copy === "read" ||
    (copy === "unread" && (accepted || next === "started")) ||
    next !== "none" ||
    item === "pending" ||
    notices > 0
  );
}

export function refusedMessageIsNotWithheld() {
  return !withheld;
}

export function atMostOneNotice() {
  return notices < 2;
}

// A completed run's request always gets an answer or a lost reply. These runs may never get one.
export function checkpointNeverWaitsForever() {
  return !unsettled() || run === "running" || run === "completed";
}

export function stoppedSteerIsNotSent() {
  return !stoppedByUser || next === "none";
}

export function messageAfterStopRunsNext() {
  return !sentAfterStop || next !== "none";
}
