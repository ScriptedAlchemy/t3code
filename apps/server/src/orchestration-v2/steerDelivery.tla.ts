// Two steers share a turn; reads, receipts, replies and crashes race. scripts/tlaModels.ts breaks each rule.
// Production, in steerDeliveryDecisions.ts: every decision about the stored steer and prompt recovery.
// Modeled: provider copy, worker, queue, run, older server. A steer and its notice commit together.
// `typed.history` stands for the run-history SQL in ProviderStartEvidence.ts.
import {
  canRetryPreparedRun,
  closingSignal,
  codexDeclinesUnrecordedSteers,
  decideSteer,
  isPendingSteer,
  legacySteerSignal,
  mayClaimSteer,
  mayCloseSteerFollowUp,
  PROCESS_LOSS_SIGNAL,
  promptMayHaveBeenSent,
  recoverableSteerEffect,
  settleSteer,
  steerEventSignal,
  steerFailureSignal,
  type SteerFields,
  type SteerSignal,
  turnAcknowledgesPrompt,
  unconfirmedSteerNoticeId,
} from "./steerDeliveryDecisions.ts";

type Id = 0 | 1;

let run: "starting" | "stoppedBeforeStart" | "running" | "stopped" | "archived" | "ended" =
  "starting";
// The stored turn item. Null until the server accepts the steer.
let items: [SteerFields | null, SteerFields | null] = [null, null];
// What the worker is doing with its claim.
let call: ("none" | "offered" | "accepted" | "replacement")[] = ["none", "none"];
let copy: ("none" | "held" | "replacement" | "dropped" | "read" | "reportedRead")[] = [
  "none",
  "none",
];
// The queued run that carries the steer, once it starts.
let prompt: ("none" | "handedOver" | "ran" | "reported" | "lost")[] = ["none", "none"];
// Completed by the older server, and not yet looked at by the upgrade.
let legacy = [false, false];
let attempts: [number, number] = [0, 0];
let notices: string[][] = [[], []];
let stopped = [false, false];
let duplicate = false;
let typed: {
  stage: "none" | "running" | "queuedByOldQuit" | "held" | "reported" | "ran";
  history: "before" | "running" | "missing";
  sends: number;
} = { stage: "none", history: "before", sends: 0 };

const newItem: SteerFields = {
  type: "user_message",
  status: "pending",
  inputIntent: "steer",
  steerUnsent: true,
};

function pending(i: Id) {
  const item = items[i];
  return item !== null && isPendingSteer(item);
}

const unsent = (i: Id) => items[i]?.status === "pending" && items[i]?.steerUnsent === true;

// Nothing reads the worker's call or its attempts once the steer is no longer pending, so
// forgetting them merges states that behave alike.
function forgetClosedCall(i: Id) {
  if (pending(i)) return;
  call[i] = "none";
  attempts[i] = 0;
}

// One committed write: the new item and, with it, any notice. Rows with one id are one row.
function write(i: Id, item: SteerFields, signal: SteerSignal) {
  const change = settleSteer(item, signal);
  if (change === undefined) return;
  items[i] = change.item;
  forgetClosedCall(i);
  if (!change.notice) return;
  // A later report is a later write, so it has its own time.
  const id = unconfirmedSteerNoticeId({
    messageId: i === 0 ? "a" : "b",
    now: notices[i]!.length,
  });
  if (!notices[i]!.includes(id)) notices[i]!.push(id);
}

function apply(i: Id, signal: SteerSignal | undefined) {
  const item = items[i];
  if (item !== null && signal !== undefined) write(i, item, signal);
}

export function begin() {
  if (run === "starting" && typed.stage === "none") run = "running";
}

export function send(i: Id) {
  if (items[i] !== null || run !== "running") return;
  items[i] = newItem;
}

// The older server completed the steer as it enqueued it, then the server was replaced. The effect
// was claimed and sent, still waiting, or cancelled unclaimed by that server's orderly quit.
function upgrade(i: Id, effect: "pending" | "running" | "cancelled") {
  // Nothing the new server accepted can predate the upgrade.
  if (items[0] !== null || items[1] !== null || run !== "running") return;
  if (effect === "running") copy[i] = "held";
  items[i] = { type: "user_message", status: "completed", inputIntent: "steer" };
  legacy[i] = true;
  const row = {
    status: effect,
    attemptCount: effect === "running" ? 1 : 0,
    lastError:
      effect === "cancelled"
        ? "Cancelled because the server shut down before the provider work completed."
        : null,
  };
  const recovered = recoverableSteerEffect<boolean>({
    statusIn: (statuses) => statuses.includes(row.status),
    neverAttempted: () => row.attemptCount === 0,
    lastError: (error) => row.lastError === error,
    both: (left, right) => left && right,
    either: (left, right) => left || right,
  });
  const signal = recovered
    ? legacySteerSignal({
        status: "completed",
        steerUnsent: undefined,
        sameProviderTurn: true,
        completedLater: false,
        attemptCount: row.attemptCount,
      })
    : undefined;
  if (signal !== undefined) {
    legacy[i] = false;
    write(i, { ...items[i]!, status: "pending" }, signal);
  }
  restartOrQuit(false);
}

export function oldServerAccepts(i: Id, handedOver: boolean) {
  upgrade(i, handedOver ? "running" : "pending");
}

export function oldServerAcceptsThenQuits(i: Id) {
  upgrade(i, "cancelled");
}

// The restart prompt claims a proven-unsent steer for the replacement attempt.
export function replace(i: Id) {
  if (!pending(i) || !unsent(i) || call[i] === "replacement") return;
  if (!mayClaimSteer({ active: run === "running", activeAttemptId: "current" }, "current")) return;
  apply(i, "offer");
  call[i] = "replacement";
  copy[i] = "replacement";
}

// A worker from the superseded attempt sends its follow-up while the replacement runs.
export function staleFollowUp(i: Id) {
  if (call[i] !== "replacement" || !pending(i) || run !== "running") return;
  if (mayCloseSteerFollowUp("end", true)) apply(i, "end");
}

export function dropReplacement(i: Id) {
  if (call[i] !== "replacement" || copy[i] !== "replacement" || !pending(i)) return;
  copy[i] = "dropped";
  call[i] = "none";
  const message = i === 0 ? "a" : "b";
  apply(i, closingSignal(message, undefined, [message]));
  requeue(i);
}

export function offer(i: Id) {
  if (!pending(i) || !unsent(i) || call[i] === "replacement" || attempts[i] === 2) return;
  if (!mayClaimSteer({ active: run === "running", activeAttemptId: "current" }, "current")) return;
  attempts[i] += 1;
  apply(i, "offer");
  call[i] = "offered";
}

export function transmit(i: Id) {
  if (call[i] !== "offered" || !pending(i) || copy[i] !== "none") return;
  copy[i] = "held";
}

export function agentReads(i: Id) {
  if (copy[i] === "held" || copy[i] === "replacement") copy[i] = "read";
}

// For a provider that reliably reports consumption before the turn can end,
// test the receipt and its read as one action. agentReads covers a lossy channel.
export function reportedRead(i: Id) {
  if ((copy[i] !== "held" && copy[i] !== "replacement") || !pending(i)) return;
  copy[i] = "reportedRead";
  apply(i, steerEventSignal({ status: "completed" }));
}

export function accept(i: Id) {
  if (call[i] === "offered" && pending(i) && copy[i] !== "none") call[i] = "accepted";
}

// A late receipt, which can arrive after the steer was settled another way.
export function receipt(i: Id) {
  if (copy[i] === "read" && prompt[i] === "none")
    apply(i, steerEventSignal({ status: "completed" }));
}

export function refused(i: Id, retryable: boolean) {
  if (call[i] !== "offered" || !pending(i) || copy[i] !== "none") return;
  call[i] = "none";
  apply(i, steerFailureSignal({ unsent: true, deliveryUnknown: false }));
  // A final refusal queues the follow-up at once.
  if (!(retryable && attempts[i] < 2)) requeue(i);
}

// OpenCode 2 forgets delivered IDs at turn end. A refusal on a later attempt cannot
// prove the first one didn't arrive. Also covers an unmarked error, 502 and invalid success.
export function lostReply(i: Id) {
  if (call[i] !== "offered" || !pending(i) || copy[i] === "none") return;
  call[i] = "none";
  apply(i, steerFailureSignal({ unsent: false, deliveryUnknown: true }));
}

// The follow-up moves an unsent steer to the queue.
export function requeue(i: Id) {
  const item = items[i];
  if (item === null || !pending(i) || !unsent(i) || decideSteer(item, "end") !== "next") return;
  items[i] = { ...item, inputIntent: "queued_turn" };
  forgetClosedCall(i);
}

// Claude may hold the steer beyond this result and then exit without reading it.
export function noEcho(i: Id) {
  if (call[i] === "accepted" && pending(i)) apply(i, "end");
}

// Another reporter read the item while it was still pending, and writes after it was reported.
export function lateFailure(i: Id) {
  if (items[i]?.status === "cancelled" && prompt[i] === "none") write(i, newItem, "unknown");
}

function stop(i: Id) {
  if (!pending(i)) return;
  stopped[i] = true;
  apply(i, "stop");
}

export function requestStop() {
  if (run === "starting") {
    run = "stoppedBeforeStart";
    return;
  }
  if (run !== "running") return;
  run = "stopped";
  stop(0);
  stop(1);
}

export function retry() {
  if (run !== "stoppedBeforeStart" && run !== "stopped") return;
  const started = run === "stopped";
  const allowed = canRetryPreparedRun({
    status: "interrupted",
    workspaceType: "worktree",
    started,
    preparationStatus: started ? "completed" : "interrupted",
    failed: false,
  });
  if (!allowed) return;
  // Retrying an already started prompt would hand the original input over twice.
  if (started) duplicate = true;
  else run = "starting";
}

export function archiveOrDelete() {
  run = "archived";
  apply(0, "archive");
  apply(1, "archive");
}

function codexReportsUnrecorded(i: Id, guaranteed: boolean) {
  if (call[i] !== "accepted" || !pending(i)) return;
  // A Codex that records every read never read what it did not record.
  if (guaranteed) copy[i] = "dropped";
  if (!codexDeclinesUnrecordedSteers(guaranteed, "completed")) return;
  call[i] = "none";
  apply(i, steerEventSignal({ status: "pending", declined: true }));
}

// A compatible Codex connection records every read before its own completed or
// failed turn ends. A lost receipt is possible only outside that guarantee.
export function codexTurnCompleted(guaranteed: boolean) {
  if (run !== "running") return;
  if (guaranteed && (copy[0] === "read" || copy[1] === "read")) return;
  run = "ended";
  codexReportsUnrecorded(0, guaranteed);
  codexReportsUnrecorded(1, guaranteed);
  apply(0, "end");
  apply(1, "end");
}

// Normal end, provider switch, exit and failed run all retire the old attempt.
export function endTurn() {
  if (run === "archived") return;
  run = "ended";
  apply(0, "end");
  apply(1, "end");
}

function recover(i: Id, previousAck: boolean) {
  if (prompt[i] !== "handedOver") {
    if (pending(i)) apply(i, PROCESS_LOSS_SIGNAL);
    return;
  }
  // Acknowledgement of an earlier prompt cannot stand in for the current one.
  if (previousAck && turnAcknowledgesPrompt({ runAttemptId: "previous" }, "current"))
    prompt[i] = "lost";
  else if (promptMayHaveBeenSent("running", false)) prompt[i] = "reported";
  else {
    prompt[i] = "none";
    items[i] = { ...newItem, inputIntent: "queued_turn" };
  }
}

export function restartOrQuit(previousAck: boolean) {
  if (run !== "archived") run = "ended";
  recover(0, previousAck);
  recover(1, previousAck);
}

// A worker finished preparing the original offer after the turn ended. The queue
// already owns the message when this stale worker tries to commit its claim.
export function staleOffer(i: Id) {
  if (run !== "ended" || !pending(i) || !unsent(i) || attempts[i] !== 0) return;
  if (!mayClaimSteer({ active: false, activeAttemptId: "current" }, "current")) return;
  apply(i, "offer");
  copy[i] = "held";
}

export function startNext(i: Id) {
  if (run !== "ended" || !unsent(i)) return;
  requeue(i);
  if (items[i]!.inputIntent !== "queued_turn") return;
  if (copy[i] !== "none" && copy[i] !== "dropped") duplicate = true;
  items[i] = { type: "user_message", status: "completed", inputIntent: "queued_turn" };
  prompt[i] = "handedOver";
  call[i] = "none";
  copy[i] = "held";
}

export function acknowledgeNext(i: Id) {
  if (prompt[i] === "handedOver" && copy[i] === "read") prompt[i] = "ran";
}

function safe(i: Id) {
  const status = items[i]?.status;
  if (prompt[i] === "lost") return false;
  if (copy[i] === "replacement" && run === "running")
    if (!pending(i) || call[i] !== "replacement") return false;
  if (copy[i] === "dropped" && run !== "archived" && !unsent(i)) return false;
  // An old-format message nobody sent is unaccounted for once its turn is over.
  if (legacy[i] && run !== "running") return false;
  // Completed in the transcript means the agent read it.
  if (status === "completed" && !legacy[i] && prompt[i] === "none")
    if (copy[i] !== "read" && copy[i] !== "reportedRead") return false;
  if (status === "cancelled" ? notices[i]!.length !== 1 : notices[i]!.length !== 0) return false;
  if (stopped[i] && status !== "cancelled") return false;
  // An archived thread keeps nothing waiting to be sent.
  if (run === "archived" && unsent(i)) return false;
  // After its turn, a pending steer is safe only while unsent, so the queue still takes it.
  return !pending(i) || run === "running" || unsent(i);
}

export function accountedFor() {
  return safe(0) && safe(1);
}

export function neverSentTwice() {
  return !duplicate;
}

export function noNoticeAfterReportedRead() {
  return (
    (copy[0] !== "reportedRead" || notices[0]!.length === 0) &&
    (copy[1] !== "reportedRead" || notices[1]!.length === 0)
  );
}

// The older server starts the typed prompt. It may hand it over before it stops.
// Typed recovery shares no transitions with the two steers. Explore it as a separate
// starting case so independent steps do not multiply the search space.
export function oldServerStartsTyped(handedOver: boolean) {
  if (run !== "starting" || typed.stage !== "none") return;
  typed = {
    stage: "running",
    // A run is stored as running before its prompt is handed over.
    history: handedOver ? "running" : "before",
    sends: handedOver ? 1 : 0,
  };
}

// Its orderly quit rewinds a running prompt without a provider turn to the held queue.
export function oldServerQuits() {
  if (typed.stage === "running") typed = { ...typed, stage: "queuedByOldQuit" };
}

export function loseHistory() {
  if (typed.stage === "queuedByOldQuit") typed = { ...typed, history: "missing" };
}

export function upgradeRecovers() {
  if (typed.stage !== "running" && typed.stage !== "queuedByOldQuit") return;
  const status =
    typed.stage === "queuedByOldQuit"
      ? "queued"
      : typed.history === "running"
        ? "running"
        : "starting";
  // Without a history there is no proof the prompt stayed here.
  const sent = promptMayHaveBeenSent(status, typed.history !== "before");
  typed = { ...typed, stage: sent ? "reported" : "held" };
}

export function releaseHeldQueue() {
  if (typed.stage === "held") typed = { ...typed, stage: "ran", sends: typed.sends + 1 };
}

export function typedSentOnce() {
  return typed.sends <= 1;
}

export function typedRecoveryEvidence() {
  if (typed.stage === "reported") return typed.history !== "before";
  if (typed.stage === "held" || typed.stage === "ran") return typed.history === "before";
  return true;
}
