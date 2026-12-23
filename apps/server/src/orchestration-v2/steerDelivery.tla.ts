// Exceeds the 100,000 stored values allowed by scripts/tla.test.ts. Run from the repository root:
// scripts/node_modules/.bin/tla apps/server/src/orchestration-v2/steerDelivery.tla.ts
// Two steers share a turn. Reads, receipts and RPC replies can race. The server sees only item.
// Two attempts cover first and last retry. Disable one guard at a time to get its counterexample.
const CLAIM_BEFORE_SEND: boolean = true;
const RECHECK_ACTIVE_ATTEMPT: boolean = true;
const REQUIRE_UNSENT_PROOF: boolean = true;
const HONOR_REPORTED_READ: boolean = true;
const REQUIRE_READ_RECEIPT: boolean = true;
const PROTECT_TURN_END: boolean = true;
const SETTLE_STOP: boolean = true;
const SETTLE_ARCHIVE: boolean = true;
const RECOVER_OFFERS: boolean = true;
const QUEUE_REFUSAL: boolean = true;
const KEEP_TERMINAL: boolean = true;
const ATOMIC_NOTICE: boolean = true;
const ONE_NOTICE: boolean = true;
const CLOSE_WITH_NOTICE: boolean = true;
const RETRY_ONLY_BEFORE_START: boolean = true;
const PROTECT_PROMPT_HANDOVER: boolean = true;
// An item stored by the previous version starts completed, with no claim field.
// Its outbox effect still decides whether it was sent. Off mirrors 2b8444d5a3.
const MIGRATE_LEGACY: boolean = true;
const KEEP_REPLACEMENT: boolean = true;
const REQUEUE_DROPPED: boolean = true;
const CURRENT_ATTEMPT_ACK: boolean = true;
const REQUIRE_CODEX_GUARANTEE: boolean = true;
const REQUEUE_UNRECORDED_CODEX: boolean = true;
// A typed prompt that started a run on an older server. That server's orderly quit
// stored an unacknowledged handover as a held queue entry, so only the run's event
// history still shows that it was running. Off mirrors 1d0d816543.
const READ_RUN_HISTORY: boolean = true;
// The older server's orderly quit cancels an unclaimed steer effect, so no pending outbox
// row is left to prove it unsent. Off mirrors 1d0d816543, which reads pending rows only.
const MIGRATE_CANCELLED_LEGACY: boolean = true;

let run: "starting" | "stoppedBeforeStart" | "running" | "stopped" | "archived" | "ended" =
  "starting";
let item: (
  | "new"
  | "waiting"
  | "replacement"
  | "offered"
  | "accepted"
  | "read"
  | "next"
  | "handedOver"
  | "ran"
  | "reported"
  | "lost"
  | "legacy"
)[] = ["new", "new"];
let copy: ("none" | "held" | "replacement" | "dropped" | "read" | "reportedRead")[] = [
  "none",
  "none",
];
let attempts: [number, number] = [0, 0];
let notices: [number, number] = [0, 0];
let stopped = [false, false];
let duplicate = false;
let typed: {
  stage: "none" | "running" | "queuedByOldQuit" | "held" | "reported" | "ran";
  history: "before" | "running" | "missing";
  sends: number;
} = { stage: "none", history: "before", sends: 0 };

function pending(i: 0 | 1) {
  return (
    item[i] === "waiting" ||
    item[i] === "offered" ||
    item[i] === "accepted" ||
    item[i] === "replacement"
  );
}

function report(i: 0 | 1) {
  if (!ONE_NOTICE || notices[i] === 0) notices[i] += 1;
  // Leaving a notified offer pending lets the end-of-turn worker send it again.
  item[i] = CLOSE_WITH_NOTICE ? "reported" : "waiting";
}

function finish(i: 0 | 1) {
  if (!pending(i)) return;
  if (item[i] === "waiting" || !PROTECT_TURN_END) item[i] = "next";
  else report(i);
}

export function begin() {
  if (run === "starting" && typed.stage === "none") run = "running";
}

export function send(i: 0 | 1) {
  if (item[i] !== "new" || run !== "running") return;
  item[i] = "waiting";
}

// The previous version accepted the steer before the upgrade. Its effect either never ran
// (no copy) or already handed it over (copy held). Migration must read these as W and M.
export function oldServerAccepts(i: 0 | 1, handedOver: boolean) {
  if (item[i] !== "new" || run !== "running") return;
  if (handedOver) copy[i] = "held";
  if (MIGRATE_LEGACY) {
    item[i] = handedOver ? "accepted" : "waiting";
    if (handedOver) attempts[i] = 1;
  } else item[i] = "legacy";
}

// The older server accepted the steer, then quit before sending it and cancelled its effect.
export function oldServerAcceptsThenQuits(i: 0 | 1) {
  if (item[i] !== "new" || run !== "running") return;
  item[i] = MIGRATE_CANCELLED_LEGACY ? "waiting" : "legacy";
  restartOrQuit(false);
}

// The restart prompt carries a proven-unsent steer. A worker from the superseded
// attempt cannot close it, and only a confirmed drop permits another handover.
export function replace(i: 0 | 1) {
  if (item[i] !== "waiting") return;
  item[i] = "replacement";
  copy[i] = "replacement";
}

export function staleFollowUp(i: 0 | 1) {
  if (!KEEP_REPLACEMENT && item[i] === "replacement") report(i);
}

export function dropReplacement(i: 0 | 1) {
  if (item[i] !== "replacement" || copy[i] !== "replacement") return;
  copy[i] = "dropped";
  if (REQUEUE_DROPPED) item[i] = "next";
  else report(i);
}

export function offer(i: 0 | 1) {
  if (item[i] !== "waiting" || attempts[i] === 2) return;
  attempts[i] += 1;
  item[i] = "offered";
}

export function transmit(i: 0 | 1) {
  if (item[i] !== "offered" || copy[i] !== "none") return;
  copy[i] = "held";
  // A crash here would recover a still-sendable item without the committed claim.
  if (!CLAIM_BEFORE_SEND) item[i] = "waiting";
}

export function agentReads(i: 0 | 1) {
  if (copy[i] === "held" || copy[i] === "replacement") copy[i] = "read";
}

// For a provider that reliably reports consumption before the turn can end,
// test the receipt and its read as one action. agentReads covers a lossy channel.
export function reportedRead(i: 0 | 1) {
  if ((copy[i] !== "held" && copy[i] !== "replacement") || !pending(i)) return;
  copy[i] = "reportedRead";
  if (HONOR_REPORTED_READ) item[i] = "read";
}

export function accept(i: 0 | 1) {
  if (item[i] === "offered" && copy[i] !== "none") item[i] = "accepted";
}

export function receipt(i: 0 | 1) {
  if (copy[i] !== "read") return;
  if (pending(i) || !KEEP_TERMINAL) item[i] = "read";
}

export function refused(i: 0 | 1, retryable: boolean) {
  if (item[i] !== "offered" || copy[i] !== "none") return;
  if (retryable && attempts[i] < 2) item[i] = "waiting";
  else if (QUEUE_REFUSAL) item[i] = "next";
  else item[i] = "lost";
}

// OpenCode 2 forgets delivered IDs at turn end. A refusal on a later attempt cannot
// prove the first one didn't arrive. Also covers an unmarked error, 502 and invalid success.
export function lostReply(i: 0 | 1) {
  if (item[i] !== "offered" || copy[i] === "none") return;
  if (REQUIRE_UNSENT_PROOF) report(i);
  else item[i] = "waiting";
}

// Claude may hold the steer beyond this result and then exit without reading it.
export function noEcho(i: 0 | 1) {
  if (item[i] !== "accepted") return;
  if (REQUIRE_READ_RECEIPT) report(i);
  else item[i] = "read";
}

export function saveFailed(i: 0 | 1) {
  if (item[i] !== "offered") return;
  // A failed transaction must leave the offer recoverable. Retry only the write.
  if (!ATOMIC_NOTICE) item[i] = "lost";
}

export function lateFailure(i: 0 | 1) {
  if (item[i] === "reported") report(i);
}

function stop(i: 0 | 1) {
  if (!pending(i)) return;
  stopped[i] = true;
  if (SETTLE_STOP) report(i);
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
  if (run === "stoppedBeforeStart") run = "starting";
  // Retrying an already started prompt would hand the original input over twice.
  if (!RETRY_ONLY_BEFORE_START && run === "stopped") duplicate = true;
}

function archive(i: 0 | 1) {
  if (SETTLE_ARCHIVE && (pending(i) || item[i] === "next" || item[i] === "handedOver")) report(i);
}

export function archiveOrDelete() {
  run = "archived";
  archive(0);
  archive(1);
}

// A compatible Codex connection records every read before its own completed or
// failed turn ends. A lost receipt is possible only outside that guarantee.
function finishCodex(i: 0 | 1, guaranteed: boolean) {
  if (item[i] === "accepted" && (guaranteed || !REQUIRE_CODEX_GUARANTEE)) {
    if (guaranteed) copy[i] = "dropped";
    if (REQUEUE_UNRECORDED_CODEX) item[i] = "next";
  }
  finish(i);
}

export function codexTurnCompleted(guaranteed: boolean) {
  if (run !== "running") return;
  if (guaranteed && (copy[0] === "read" || copy[1] === "read")) return;
  run = "ended";
  finishCodex(0, guaranteed);
  finishCodex(1, guaranteed);
}

// Normal end, provider switch, exit and failed run all retire the old attempt.
export function endTurn() {
  if (run === "archived") return;
  run = "ended";
  finish(0);
  finish(1);
}

function recover(i: 0 | 1, previousAck: boolean) {
  if (item[i] === "handedOver") {
    // Acknowledgement of an earlier prompt cannot stand in for the current one.
    if (previousAck && !CURRENT_ATTEMPT_ACK) item[i] = "lost";
    else if (PROTECT_PROMPT_HANDOVER) report(i);
    else item[i] = "next";
  } else if (pending(i) && !RECOVER_OFFERS) item[i] = "lost";
  else finish(i);
}

export function restartOrQuit(previousAck: boolean) {
  if (run !== "archived") run = "ended";
  recover(0, previousAck);
  recover(1, previousAck);
}

// A worker finished preparing the original offer after the turn ended. The queue
// already owns the message when this stale worker tries to commit its claim.
export function staleOffer(i: 0 | 1) {
  if (RECHECK_ACTIVE_ATTEMPT || run !== "ended" || item[i] !== "next" || attempts[i] !== 0) return;
  copy[i] = "held";
}

export function startNext(i: 0 | 1) {
  if (item[i] !== "next" || run !== "ended") return;
  if (copy[i] !== "none" && copy[i] !== "dropped") duplicate = true;
  item[i] = "handedOver";
  copy[i] = "held";
}

export function acknowledgeNext(i: 0 | 1) {
  if (item[i] === "handedOver" && copy[i] === "read") item[i] = "ran";
}

function safe(i: 0 | 1) {
  if (item[i] === "lost") return false;
  if (copy[i] === "replacement" && run === "running" && item[i] !== "replacement") return false;
  if (copy[i] === "dropped" && run !== "archived" && item[i] !== "next") return false;
  // An old-format message nobody sent is unaccounted for once its turn is over.
  if (item[i] === "legacy" && run !== "running") return false;
  if (item[i] === "read" && copy[i] !== "read" && copy[i] !== "reportedRead") return false;
  if (item[i] === "reported" ? notices[i] !== 1 : notices[i] !== 0) return false;
  if (stopped[i] && item[i] !== "reported") return false;
  return !pending(i) || run === "running";
}

export function accountedFor() {
  return safe(0) && safe(1);
}

export function neverSentTwice() {
  return !duplicate;
}

export function noNoticeAfterReportedRead() {
  return (
    (copy[0] !== "reportedRead" || notices[0] === 0) &&
    (copy[1] !== "reportedRead" || notices[1] === 0)
  );
}

// The older server starts the typed prompt. It may hand it over before it stops.
// Typed recovery shares no transitions with the two steers. Explore it as a separate
// starting case so independent steps do not multiply the search space.
export function oldServerStartsTyped(handedOver: boolean) {
  if (run !== "starting" || typed.stage !== "none") return;
  typed = {
    stage: "running",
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
  const checkHistory = typed.stage === "running" || READ_RUN_HISTORY;
  typed = { ...typed, stage: checkHistory && typed.history !== "before" ? "reported" : "held" };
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
