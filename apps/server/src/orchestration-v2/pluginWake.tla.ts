// A plugin saves two wakes for one thread; pluginWake.ts decides what each becomes. A person may
// stop the thread or write in it, and the server may die, between any two steps.
// Modeled by hand: the outbox, which keeps one row per identity and retries it after a crash, the
// command receipts, and the queue. The thread starts one wake short of the limit to stay small.
import { pluginWakeCommand, pluginWakeIdentity, pluginWakeRefusal } from "./pluginWake.ts";

type Row = {
  is: "none" | "saved" | "delivered";
  byPerson: boolean;
  requestedAt: number;
  attempt: number;
  /** The command an earlier try of this row sent, if any. */
  receipt: string;
};
const none: Row = { is: "none", byPerson: false, requestedAt: 0, attempt: 1, receipt: "" };

let first: Row = none;
let second: Row = none;
let secondKey: "a" | "b" = "a";
let run: "idle" | "running" = "idle";
let queued = false;
let stoppedAt = 0;
let clock = 1;
let inARow = 31;
let wokeWithA = false;
let wrong: "" | "repeated" | "after-stop" | "behind-queued" | "over-limit" = "";

const wakeOf = (key: "a" | "b", text: string) =>
  pluginWakeIdentity("plugin", { threadId: "thread", key, text })[2];

export function saveFirst(byPerson: boolean) {
  if (first.is !== "none") return;
  first = { ...none, is: "saved", byPerson, requestedAt: clock };
  clock += 1;
}

export function saveSecond(key: "a" | "b", byPerson: boolean) {
  if (first.is === "none" || second.is !== "none") return;
  // The commit leaves out a row it already holds.
  if (wakeOf(key, "later board") === wakeOf("a", "board")) return;
  secondKey = key;
  second = { ...none, is: "saved", byPerson, requestedAt: clock };
  clock += 1;
}

function send(row: Row, key: "a" | "b") {
  const reason = pluginWakeRefusal(
    {
      open: true,
      queued,
      wakeHeld: false,
      stoppedAt: stoppedAt === 0 ? null : stoppedAt,
      wakesInARow: inARow,
    },
    { requestedAt: row.requestedAt, byPerson: row.byPerson },
  );
  if (reason !== undefined) return;
  if (key === "a" && wokeWithA) wrong = "repeated";
  else if (queued) wrong = "behind-queued";
  else if (stoppedAt > 0 && (!row.byPerson || stoppedAt > row.requestedAt)) wrong = "after-stop";
  else if (!row.byPerson && inARow >= 32) wrong = "over-limit";
  if (key === "a") wokeWithA = true;
  inARow = row.byPerson ? 1 : inARow + 1;
  if (run === "idle") run = "running";
  else queued = true;
  stoppedAt = 0;
}

const commandOf = (row: Row, key: string) =>
  pluginWakeCommand({ id: key, attemptCount: row.attempt });

export function deliverFirst() {
  if (first.is !== "saved") return;
  const command = commandOf(first, "a");
  if (first.receipt !== command) send(first, "a");
  first = { ...first, is: "delivered", receipt: command };
}

export function deliverSecond() {
  if (second.is !== "saved") return;
  const command = commandOf(second, "b");
  if (second.receipt !== command) send(second, secondKey);
  second = { ...second, is: "delivered", receipt: command };
}

/** The server dies before it marked the first wake as done, so it is tried again. */
export function crash() {
  if (first.is === "delivered" && first.attempt === 1)
    first = { ...first, is: "saved", attempt: 2 };
}

export function runEnds() {
  if (run === "idle") return;
  if (queued) queued = false;
  else run = "idle";
}

export function personStops() {
  if (clock > 3) return;
  run = "idle";
  queued = false;
  stoppedAt = clock;
  clock += 1;
}

export function personWrites() {
  if (run === "running") queued = true;
  run = "running";
  stoppedAt = 0;
  inARow = 0;
}

export const oneKeyWakesOnce = () => wrong !== "repeated";
export const nothingStartsAfterStop = () => wrong !== "after-stop";
export const aQueuedRunIsEnough = () => wrong !== "behind-queued";
export const wakesInARowAreLimited = () => wrong !== "over-limit";
