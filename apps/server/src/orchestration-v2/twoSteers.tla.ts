// Exceeds the 100,000 stored values allowed by scripts/tla.test.ts. Run from the repository root:
// scripts/node_modules/.bin/tla apps/server/src/orchestration-v2/twoSteers.tla.ts
// Independent model of two messages in one run. With every part on, tla 0.0.22
// stops making progress. Check parts in pairs with KIND_LOST_REPLY on and off.

// Rules the server follows.
const ATTEMPTED_IS_REPORTED: boolean = true;
const RESTART_SETTLES: boolean = true;
const RESTART_REPORTS_UNRECORDED: boolean = true;
const FAILED_RUN_SETTLES: boolean = true;
const REQUEUE_RESPECTS_STOP: boolean = true;
const LATER_STEER_WAITS: boolean = true;
const SAME_ID_IS_IGNORED: boolean = true;
const RETRY_NEEDS_UNSTARTED_RUN: boolean = true;
const ONE_NOTICE_PER_MESSAGE: boolean = true;
const STOP_REPORTS_UNASKED: boolean = true;
const ARCHIVE_REPORTS_UNASKED: boolean = true;
// Turning either switch off reproduces the original delivery bug.
// An attempt whose reply was lost is final for its message: it is never declined or resent.
const UNCERTAIN_IS_NOT_RESENT: boolean = true;
// A steer the agent kept past its turn, unconfirmed, is reported.
const KEPT_UNREAD_IS_REPORTED: boolean = true;

// The parts a run explores; every part has two steers.
const KIND_LOST_REPLY: boolean = true;
const WITH_STOP: boolean = true;
const WITH_ARCHIVE: boolean = false;
const WITH_RESTART: boolean = true;
const WITH_FAILURE: boolean = false;
const WITH_DELETE: boolean = false;
const WITH_SWITCH: boolean = false;

type Id = "a" | "b";
type Steer = {
  phase: "none" | "waiting" | "asked" | "settled" | "cancelled";
  attempts: 0 | 1 | 2;
  uncertain: boolean;
  copy: "none" | "unread" | "read" | "dropped";
  item: "completed" | "pending" | "cancelled";
  next: "none" | "queued" | "held" | "started";
  notices: 0 | 1 | 2;
};
const fresh: Steer = {
  phase: "none",
  attempts: 0,
  uncertain: false,
  copy: "none",
  item: "completed",
  next: "none",
  notices: 0,
};
let steers: { a: Steer; b: Steer } = { a: fresh, b: fresh };
// OpenCode v2 retries a lost reply under the same ID; the other providers report it.
const retriesLostReply: boolean = KIND_LOST_REPLY;
let run: "preparing" | "running" | "completed" | "failed" | "stopped" | "cut" = "preparing";
let everStarted = false;
let turnOpen = false;
let marker = false;
let archived = false;
let deleted = false;
// The run moved to another provider or attempt; its first turn is gone.
let moved = false;
let sentAfterDelete = false;
let retried = false;
let twice = false;
let sentAfterStop = false;
let outOfOrder = false;

const open = (s: Steer) => s.phase === "waiting" || s.phase === "asked";
const ended = () => run !== "running" && run !== "preparing";
const set = (id: Id, s: Steer) => {
  if (id === "a") steers = { a: s, b: steers.b };
  else steers = { a: steers.a, b: s };
};
const reported = (s: Steer): Steer => ({
  ...s,
  notices: s.notices === 0 ? 1 : ONE_NOTICE_PER_MESSAGE ? s.notices : 2,
});

// EffectWorker's follow-up for a steer that is not asked again.
const followUp = (s: Steer): Steer => {
  const done: Steer = { ...s, phase: "settled" };
  if (UNCERTAIN_IS_NOT_RESENT && s.uncertain)
    return s.copy === "read"
      ? { ...done, item: "completed" }
      : reported({ ...done, item: "completed" });
  if (deleted) return done;
  if (marker) return STOP_REPORTS_UNASKED ? reported(done) : done;
  if (archived) return ARCHIVE_REPORTS_UNASKED ? reported(done) : done;
  return { ...done, item: "completed", next: "queued" };
};
// EventSink.commitCommand: a steer Stop cancelled stays pending until its run ends.
const stopped = (s: Steer): Steer =>
  STOP_REPORTS_UNASKED
    ? { ...s, phase: "cancelled", item: "pending" }
    : { ...s, phase: "cancelled" };
// EventSink.lostSteerEvents.
const lost = (s: Steer, processLost: boolean): Steer => {
  const done: Steer = { ...s, phase: "cancelled" };
  if (UNCERTAIN_IS_NOT_RESENT && s.uncertain && !marker)
    return reported({ ...done, item: "completed" });
  if (s.attempts === 0 || marker || !ATTEMPTED_IS_REPORTED) return { ...done, item: "pending" };
  if (s.item === "pending" && !(processLost && run === "cut")) return done;
  return reported({ ...done, item: "completed" });
};
const dropCopy = (s: Steer): Steer => (s.copy === "unread" ? { ...s, copy: "dropped" } : s);
const recordRead = (s: Steer): Steer =>
  s.copy === "read" && s.item === "pending" ? { ...s, item: "completed" } : s;

export function startRun() {
  if (run !== "preparing") return;
  run = "running";
  everStarted = true;
  turnOpen = true;
}
export function send(id: Id) {
  const s = steers[id];
  if (s.phase !== "none" || run !== "running" || marker || archived || deleted || moved || retried)
    return;
  if (id === "b" && steers.a.phase === "none") return;
  set(id, { ...s, phase: "waiting" });
}
export function ask(id: Id) {
  const s = steers[id];
  if (s.phase !== "waiting" || s.attempts === 2) return;
  const attempts = s.attempts === 0 ? 1 : 2;
  if (run !== "running" || !turnOpen || moved) {
    set(id, followUp({ ...s, attempts }));
    return;
  }
  if (s.copy !== "none" && !SAME_ID_IS_IGNORED) twice = true;
  set(id, { ...s, attempts, phase: "asked", copy: s.copy === "none" ? "unread" : s.copy });
}
export function failUnsent(id: Id) {
  const s = steers[id];
  if (s.phase !== "waiting" || s.attempts === 2 || run !== "running") return;
  set(id, s.attempts === 0 ? { ...s, attempts: 1 } : followUp({ ...s, attempts: 2 }));
}
export function refuse(id: Id) {
  const s = steers[id];
  if (s.phase !== "asked" || s.copy === "read" || s.uncertain) return;
  set(id, followUp({ ...s, copy: "dropped" }));
}
export function accept(id: Id) {
  const s = steers[id];
  if (s.phase !== "asked") return;
  // An agent that kept the message past its turn already had its item completed there.
  if (!turnOpen && s.copy !== "dropped") {
    const kept: Steer = { ...s, phase: "settled", item: "completed" };
    set(id, s.copy === "unread" && KEPT_UNREAD_IS_REPORTED ? reported(kept) : kept);
    return;
  }
  set(id, { ...s, phase: "settled", item: s.copy === "read" ? "completed" : "pending" });
}
export function loseReply(id: Id) {
  const s = steers[id];
  if (s.phase !== "asked") return;
  if (!retriesLostReply) {
    // The adapter's event and the host's failed request both report it, under one ID.
    set(id, reported(reported({ ...s, phase: "settled", item: "completed" })));
    return;
  }
  const unsure: Steer = {
    ...s,
    uncertain: true,
    item: s.copy === "read" ? "completed" : "pending",
  };
  set(id, s.attempts === 2 ? followUp(unsure) : { ...unsure, phase: "waiting" });
}
export function read(id: Id) {
  const s = steers[id];
  if (s.copy === "unread") set(id, { ...s, copy: "read" });
}
export function hostRecordsRead(id: Id) {
  set(id, recordRead(steers[id]));
}
// Claude keeps an unread message after its turn; the other agents drop it.
export function endTurn(agentKeepsUnread: boolean) {
  if (!turnOpen) return;
  turnOpen = false;
  const end = (s: Steer): Steer => {
    if (s.copy !== "unread") return recordRead(s);
    if (!agentKeepsUnread)
      return {
        ...s,
        copy: "dropped",
        item: s.phase === "settled" && s.notices === 0 && s.next === "none" ? "pending" : s.item,
      };
    if (s.phase !== "settled" || s.item !== "pending") return s;
    return KEPT_UNREAD_IS_REPORTED
      ? reported({ ...s, item: "completed" })
      : { ...s, item: "completed" };
  };
  steers = { a: end(steers.a), b: end(steers.b) };
}
export function completeRun() {
  if (run === "running" && !turnOpen) run = marker ? "stopped" : "completed";
}
export function failRun() {
  if (!WITH_FAILURE) return;
  if (run !== "running" || marker) return;
  run = "failed";
  turnOpen = false;
  const fail = (s: Steer): Steer => {
    const gone = open(s) ? s : dropCopy(recordRead(s));
    if (!open(s)) return gone;
    return FAILED_RUN_SETTLES ? lost(gone, false) : { ...gone, phase: "cancelled" };
  };
  steers = { a: fail(steers.a), b: fail(steers.b) };
}
export function agentExits() {
  if (turnOpen || !ended()) return;
  steers = { a: dropCopy(steers.a), b: dropCopy(steers.b) };
}
export function restart() {
  if (!WITH_RESTART) return;
  if (run === "preparing") return;
  if (run === "running") run = "cut";
  turnOpen = false;
  const settle = (s: Steer): Steer => {
    const gone = s.copy === "unread" && !s.uncertain ? { ...s, copy: "dropped" as const } : s;
    if (open(s)) return RESTART_SETTLES ? lost(gone, true) : { ...gone, phase: "cancelled" };
    if (run !== "cut" || s.phase !== "settled" || s.item !== "pending" || marker) return gone;
    return RESTART_REPORTS_UNRECORDED ? reported({ ...gone, item: "completed" }) : gone;
  };
  steers = { a: settle(steers.a), b: settle(steers.b) };
}
export function stop() {
  if (
    !WITH_STOP ||
    deleted ||
    marker ||
    archived ||
    retried ||
    (run !== "running" && run !== "preparing")
  )
    return;
  marker = true;
  if (run === "preparing") {
    run = "stopped";
    return;
  }
  // cancelDeferredSteers reaches only a steer parked between attempts.
  const reach = (s: Steer): Steer => (s.phase === "waiting" && s.attempts > 0 ? stopped(s) : s);
  steers = { a: reach(steers.a), b: reach(steers.b) };
}
export function settleStop() {
  if (!marker || run !== "running") return;
  run = "stopped";
  turnOpen = false;
  const settle = (s: Steer): Steer => {
    const gone = dropCopy(recordRead(s));
    if (open(s)) return stopped(gone);
    return gone;
  };
  steers = { a: settle(steers.a), b: settle(steers.b) };
}
// Retry cancels the Stop marker of the run it reuses.
export function retryRun() {
  if (run !== "stopped" || !marker || retried) return;
  if (RETRY_NEEDS_UNSTARTED_RUN && everStarted) return;
  marker = false;
  retried = true;
  run = everStarted ? "stopped" : "preparing";
}
export function deleteThread() {
  if (!WITH_DELETE || run === "preparing" || deleted) return;
  deleted = true;
  const cancel = (s: Steer): Steer => (open(s) ? { ...s, phase: "cancelled" } : s);
  const drop = (s: Steer): Steer => (s.next === "queued" ? { ...s, next: "none" } : s);
  steers = { a: drop(cancel(steers.a)), b: drop(cancel(steers.b)) };
}
// The user restarts the run on another provider while steers wait.
export function switchProvider() {
  if (!WITH_SWITCH || run !== "running" || !turnOpen || marker || archived || deleted || moved)
    return;
  moved = true;
  const leave = (s: Steer): Steer => {
    const gone = dropCopy(recordRead(s));
    return gone.phase === "settled" &&
      gone.copy === "dropped" &&
      gone.notices === 0 &&
      gone.next === "none"
      ? { ...gone, item: "pending" }
      : gone;
  };
  steers = { a: leave(steers.a), b: leave(steers.b) };
}
export function archive() {
  if (!WITH_ARCHIVE || marker) return;
  if (run === "running") archived = true;
}
export function requeue(id: Id) {
  const s = steers[id];
  if (s.item !== "pending" || !ended() || open(s) || s.next !== "none" || deleted) return;
  if (archived) {
    set(id, reported({ ...s, item: "cancelled" }));
    return;
  }
  if (marker && REQUEUE_RESPECTS_STOP) {
    set(id, reported({ ...s, item: "cancelled" }));
    return;
  }
  if (run === "stopped") sentAfterStop = true;
  set(id, { ...s, item: "completed", next: "queued" });
}
export function startNext(id: Id) {
  const s = steers[id];
  if (s.next !== "queued" || !ended() || archived || open(steers.a) || open(steers.b)) return;
  const before = steers.a;
  if (id === "b" && (before.next === "queued" || before.item === "pending")) {
    if (LATER_STEER_WAITS) return;
    outOfOrder = true;
  }
  // cancelStrandedSteers takes back a copy that is still unread before the next prompt.
  if (s.copy === "read") twice = true;
  if (deleted) sentAfterDelete = true;
  set(id, { ...s, next: "started", copy: "read" });
}

export const neverReadTwice = () => !twice;
const accounted = (s: Steer) =>
  s.phase === "none" ||
  open(s) ||
  s.copy === "read" ||
  s.copy === "unread" ||
  s.next !== "none" ||
  s.item === "pending" ||
  s.notices > 0;
export const neverLostSilently = () => deleted || (accounted(steers.a) && accounted(steers.b));
export const atMostOneNotice = () => steers.a.notices < 2 && steers.b.notices < 2;
const both = (s: Steer) => s.notices > 0 && s.next !== "none";
export const noticeMeansNotResent = () => !both(steers.a) && !both(steers.b);
export const stoppedSteerIsNotResent = () => !sentAfterStop;
export const nothingIsSentAfterDelete = () => !sentAfterDelete;
export const steersKeepOrder = () => !outOfOrder;
export const checkpointNeverWaits = () =>
  run === "preparing" ||
  run === "running" ||
  run === "completed" ||
  run === "stopped" ||
  !(open(steers.a) || open(steers.b));
