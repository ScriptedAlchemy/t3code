// Two messages steered into one running turn, a then b. Production code decides what each does next.
// Modeled: user, agent, effect worker, writer reads, run and restarts; at most two of Stop, restart,
// run failure, archive, delete and provider switch per behavior, so every pair is explored.
// Checked by scripts/tla-models-*.test.ts, or `npx tla@0.0.22 <this file> -noTE`.
import { steerQueuePosition } from "./queuePositions.ts";
import {
  closingSignal,
  decideSteer,
  isPendingSteer,
  mayClaimSteer,
  mayCloseSteerFollowUp,
  PROCESS_LOSS_SIGNAL,
  settleSteer,
  steerFailureSignal,
  type SteerSignal,
} from "./steerDeliveryDecisions.ts";
import { failedRunSteerSignal, steerFollowsUp, steerSettleSignal } from "./steerFollowUpRules.ts";

type Id = "a" | "b";
type Item = {
  type: "user_message";
  status: "pending" | "completed" | "cancelled";
  inputIntent: "steer" | "queued_turn";
  steerUnsent?: boolean | undefined;
};
type Effect = "none" | "ready" | "sent" | "followUp" | "done";
// "none" also stands for a copy the agent dropped: it can never be read again.
type Copy = "none" | "unread" | "read";
type Next = "none" | "queued" | "started";
type Steer = {
  item: Item | null;
  // The outbox effect: waiting for a worker, its message with the agent, or left to the follow-up.
  effect: Effect;
  copy: Copy;
  next: Next;
  notices: 0 | 1 | 2;
};
// The item's status, intent and steerUnsent, as one value. The checker's store stays small when
// each message's state is flat.
type Code = "none" | `${Item["status"]}/${Item["inputIntent"]}/${"unsent" | "out" | "sent"}`;
let aItem: Code = "none";
let aEffect: Effect = "none";
let aCopy: Copy = "none";
let aNext: Next = "none";
let aNotices: 0 | 1 | 2 = 0;
let bItem: Code = "none";
let bEffect: Effect = "none";
let bCopy: Copy = "none";
let bNext: Next = "none";
let bNotices: 0 | 1 | 2 = 0;
// The run has started and its first turn is open.
let run: "running" | "completed" | "failed" | "stopped" | "cut" = "running";
let turnOpen = true;
let stopRequested = false;
let closed = false;
let deleted = false;
// The run moved to another provider or attempt; its first turn is gone.
let moved = false;
let interruptions: 0 | 1 | 2 = 0;
let twice = false;
let sentAfterStop = false;
let sentAfterDelete = false;
let outOfOrder = false;

// Both messages belong to run 1 of the thread, so their items are numbered from 1,000,000.
const position = (id: Id) => steerQueuePosition(1, id === "a" ? 1_000_001 : 1_000_002);
const ended = () => run !== "running";
const encode = (item: Item | null): Code =>
  item === null
    ? "none"
    : `${item.status}/${item.inputIntent}/${
        item.steerUnsent === undefined ? "out" : item.steerUnsent ? "unsent" : "sent"
      }`;
// Every item a message can hold, keyed by its code, built once so a state is not parsed again.
const ITEMS = new Map<Code, Item>(
  (["pending", "completed", "cancelled"] as const).flatMap((status) =>
    (["steer", "queued_turn"] as const).flatMap((inputIntent) =>
      ([true, false, undefined] as const).map((steerUnsent): [Code, Item] => {
        const item: Item = { type: "user_message", status, inputIntent };
        if (steerUnsent !== undefined) item.steerUnsent = steerUnsent;
        return [encode(item), item];
      }),
    ),
  ),
);
const decode = (code: Code): Item | null => ITEMS.get(code) ?? null;
const get = (id: Id): Steer =>
  id === "a"
    ? { item: decode(aItem), effect: aEffect, copy: aCopy, next: aNext, notices: aNotices }
    : { item: decode(bItem), effect: bEffect, copy: bCopy, next: bNext, notices: bNotices };
const set = (id: Id, s: Steer) => {
  if (id === "a") {
    aItem = encode(s.item);
    aEffect = s.effect;
    aCopy = s.copy;
    aNext = s.next;
    aNotices = s.notices;
  } else {
    bItem = encode(s.item);
    bEffect = s.effect;
    bCopy = s.copy;
    bNext = s.next;
    bNotices = s.notices;
  }
};
const each = (change: (s: Steer, id: Id) => Steer) => {
  set("a", change(get("a"), "a"));
  set("b", change(get("b"), "b"));
};
const interrupt = () => {
  interruptions = interruptions === 0 ? 1 : 2;
};

// The write EventSink.steerEvents makes for a signal, with any notice in the same commit.
const written = (s: Steer, signal: SteerSignal): Steer => {
  if (s.item === null) return s;
  const change = settleSteer(s.item, signal);
  if (change === undefined) return s;
  const notices = !change.notice ? s.notices : s.notices === 0 ? 1 : 2;
  return { ...s, item: change.item as Item, notices };
};
// EventSink.updateSteer writes only to a steer that is still pending.
const updated = (s: Steer, signal: SteerSignal): Steer =>
  s.item !== null && isPendingSteer(s.item) ? written(s, signal) : s;
// EventSink.closeSteers reads every pending user message.
const closing = (s: Steer, signal: "end" | "stop" | "archive" | undefined, id: Id, gone: Id[]) => {
  const ending = closingSignal(id, signal, gone);
  return s.item?.status === "pending" && ending !== undefined ? written(s, ending) : s;
};
const dropCopy = (s: Steer): Steer => (s.copy === "unread" ? { ...s, copy: "none" } : s);
const cancelEffect = (s: Steer): Steer =>
  s.effect === "none" ? s : { ...s, effect: "done" as const };
const queue = (s: Steer): Steer => {
  if (stopRequested) sentAfterStop = true;
  return { ...s, item: { ...s.item!, inputIntent: "queued_turn" }, next: "queued" };
};

export function send(id: Id) {
  const s = get(id);
  if (s.item !== null || run !== "running" || stopRequested || closed || moved) return;
  if (id === "b" && aItem === "none") return;
  const item: Item = {
    type: "user_message",
    status: "pending",
    inputIntent: "steer",
    steerUnsent: true,
  };
  set(id, { ...s, item, effect: "ready" });
}
// A worker claims the message on the writer and hands it to the provider.
export function ask(id: Id) {
  const s = get(id);
  if (s.effect !== "ready" || s.item === null) return;
  // The writer refuses a claim once the run ended or moved on, and a closed turn takes no call.
  const current = { active: run === "running", activeAttemptId: moved ? "replacement" : "first" };
  if (!turnOpen || !mayClaimSteer(current, "first")) {
    set(id, { ...s, effect: "followUp" });
    return;
  }
  const offered = decideSteer(s.item, "offer") === "offer";
  const claimed = updated(s, "offer");
  if (!offered) {
    set(id, { ...claimed, effect: "followUp" });
    return;
  }
  if (s.copy !== "none") twice = true;
  set(id, { ...claimed, effect: "sent", copy: "unread" });
}
// The provider or the agent turns the message down before it is read: nothing was delivered.
export function refuse(id: Id) {
  const s = get(id);
  if (s.effect !== "sent" || s.copy !== "unread") return;
  const signal = steerFailureSignal({ unsent: true, deliveryUnknown: false });
  const refused = signal === undefined ? s : updated(s, signal);
  const followsUp = steerFollowsUp({ steerDeclined: true }, false);
  set(id, { ...refused, copy: "none", effect: followsUp ? "followUp" : "ready" });
}
export function accept(id: Id) {
  const s = get(id);
  if (s.effect === "sent") set(id, { ...s, effect: "done" });
}
export function loseReply(id: Id) {
  const s = get(id);
  if (s.effect !== "sent") return;
  const signal = steerFailureSignal({ unsent: false, deliveryUnknown: true });
  const unsure = signal === undefined ? s : updated(s, signal);
  set(id, { ...unsure, effect: signal === "refused" ? "followUp" : "done" });
}
// The worker lost the call's outcome, so the same message ID is attempted again.
export function retryEffect(id: Id) {
  const s = get(id);
  if (s.effect === "sent") set(id, { ...s, effect: "ready" });
}
// EffectWorker's follow-up, with Orchestrator's recheck of the source.
export function followUp(id: Id) {
  const s = get(id);
  if (s.effect !== "followUp" || s.item === null) return;
  const done: Steer = { ...s, effect: "done" };
  // The end of the turn already requeued this steer.
  if (s.next !== "none") {
    set(id, done);
    return;
  }
  const signal = steerSettleSignal({ closed, stopped: stopRequested });
  if (decideSteer(s.item, signal) !== "next") {
    set(id, mayCloseSteerFollowUp(signal, run === "running") ? written(done, signal) : done);
    return;
  }
  set(id, queue(written(done, signal)));
}
// Orchestrator.requeueUnreadSteers, once the run is over.
export function requeue(id: Id) {
  const s = get(id);
  if (s.item === null || !isPendingSteer(s.item) || !ended() || s.next !== "none") return;
  const signal = steerSettleSignal({ closed, stopped: stopRequested });
  if (decideSteer(s.item, signal) !== "next") set(id, updated(s, signal));
  else set(id, queue(s));
}
export function startNext(id: Id) {
  const s = get(id);
  const other: Id = id === "a" ? "b" : "a";
  if (s.next !== "queued" || !ended()) return;
  // Every unread steer of the ended run takes its place before the queue starts.
  const unplaced = (x: Steer) => x.item !== null && isPendingSteer(x.item);
  if (unplaced(get("a")) || unplaced(get("b"))) return;
  if (get(other).next === "queued" && position(other) < position(id)) return;
  if (id === "b" && aNext === "queued") outOfOrder = true;
  if (s.copy === "read" || s.copy === "unread") twice = true;
  if (deleted) sentAfterDelete = true;
  // The item becomes the prompt of its own run.
  set(id, { ...s, item: { ...s.item!, status: "completed" }, next: "started", copy: "read" });
}
export function read(id: Id) {
  const s = get(id);
  if (s.copy === "unread") set(id, { ...s, copy: "read" });
}
export function receipt(id: Id) {
  const s = get(id);
  if (s.copy === "read") set(id, updated(s, "read"));
}
// Claude keeps an unread message after its turn; the other agents drop it.
export function endTurn(agentKeepsUnread: boolean) {
  if (!turnOpen) return;
  turnOpen = false;
  if (!agentKeepsUnread) each(dropCopy);
}
export function completeRun() {
  if (run === "running" && !turnOpen) run = stopRequested ? "stopped" : "completed";
}
export function failRun() {
  if (interruptions === 2 || run !== "running" || stopRequested) return;
  interrupt();
  run = "failed";
  turnOpen = false;
  const signal = failedRunSteerSignal(["provider-turn.steer"]);
  each((s, id) => cancelEffect(closing(s, signal, id, [])));
}
export function restart() {
  if (interruptions === 2) return;
  interrupt();
  if (run === "running") run = "cut";
  turnOpen = false;
  each((s, id) => dropCopy(cancelEffect(closing(s, PROCESS_LOSS_SIGNAL, id, []))));
}
// Stop settles the run's waiting steers in the command that records it.
export function stop() {
  if (interruptions === 2 || stopRequested || closed) return;
  if (run !== "running") return;
  interrupt();
  stopRequested = true;
  each((s, id) => closing(s, "stop", id, []));
}
export function settleStop() {
  if (!stopRequested || run !== "running") return;
  run = "stopped";
  turnOpen = false;
  each(dropCopy);
}
// Archive and delete settle every waiting steer and cancel the thread's effects and queued runs.
function closeThread() {
  interrupt();
  closed = true;
  each((s, id) => {
    const settled = cancelEffect(closing(s, "archive", id, []));
    return settled.next === "queued" ? { ...settled, next: "none" } : settled;
  });
}
export function archive() {
  if (interruptions === 2 || closed) return;
  closeThread();
}
export function deleteThread() {
  if (interruptions === 2 || deleted) return;
  deleted = true;
  closeThread();
}
// The user restarts the run on another provider; unread copies are confirmed dropped.
export function switchProvider() {
  if (interruptions === 2 || run !== "running" || !turnOpen) return;
  if (stopRequested || closed || moved) return;
  interrupt();
  moved = true;
  const gone: Id[] = [];
  if (aCopy === "unread") gone.push("a");
  if (bCopy === "unread") gone.push("b");
  each((s, id) => dropCopy(closing(s, undefined, id, gone)));
}

export const neverReadTwice = () => !twice;
const accounted = (s: Steer) =>
  s.item === null ||
  s.item.status === "pending" ||
  s.copy === "read" ||
  (s.copy === "unread" && turnOpen) ||
  s.next !== "none" ||
  s.notices > 0;
export const neverLostSilently = () => deleted || (accounted(get("a")) && accounted(get("b")));
export const atMostOneNotice = () => aNotices < 2 && bNotices < 2;
const both = (s: Steer) => s.notices > 0 && s.next !== "none";
export const noticeMeansNotResent = () => !both(get("a")) && !both(get("b"));
export const stoppedSteerIsNotResent = () => !sentAfterStop;
export const nothingIsSentAfterDelete = () => !sentAfterDelete;
export const steersKeepOrder = () => !outOfOrder;
// A failed or lost run leaves no steer claimed, waiting for a receipt that cannot come.
const stranded = (s: Steer) =>
  s.item?.status === "pending" && isPendingSteer(s.item) && s.item.steerUnsent !== true;
export const checkpointNeverWaits = () =>
  (run !== "failed" && run !== "cut") || (!stranded(get("a")) && !stranded(get("b")));
