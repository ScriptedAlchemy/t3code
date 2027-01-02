// A search result opens a live view with its thread in hand, and the plugin may close it, perhaps
// long after it was given `close`. Whether that still counts is screenViewRules.ts `admitsAnswer`.
// The user, a result of each of two threads and one kept `close` are modeled.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  admitsAnswer,
  clientOf,
  EMPTY_STAGE,
  handOf,
  move,
  NOWHERE,
  stageAfter,
  type ThreadConversation,
  type ViewClient,
  type ViewEvent,
  type ViewLocation,
  type ViewStage,
} from "./screenViewRules.ts";

const P = "p" as ProjectId;
const Q = "q" as ProjectId;
const inP = { environmentId: "here" as EnvironmentId, projectId: P };
const threadA: ThreadConversation = { ...inP, kind: "thread", threadId: "a" as ThreadId };
const threadB: ThreadConversation = { ...inP, kind: "thread", threadId: "b" as ThreadId };
const IDS = 4;

let location: ViewLocation = NOWHERE;
let stage: ViewStage = EMPTY_STAGE;
/** Who the plugin was when it was given the `close` it kept, and for which thread's result. */
let kept: ViewClient | null = null;
let broke = "";

const send = (event: ViewEvent) => {
  location = move(location, event);
  stage = stageAfter(stage, event, location);
};
const spent = () => location.on === "nothing" || stage.last >= IDS;

export function userOpens() {
  if (location.on !== "nothing") return;
  send({ type: "open", place: inP, beside: threadA, size: "full" });
  send({ type: "show" });
}

const resultOnShow = () => {
  const hand = handOf(location);
  return hand.at === "here" && hand.resultKey !== null ? hand.thread.threadId : null;
};

export function userOpensResult(thread: "a" | "b") {
  if (spent()) return;
  send({
    type: "showResult",
    conversation: thread === "a" ? threadA : threadB,
    resultKey: "result",
    size: "full",
  });
}

export function viewTravels(to: "p" | "q") {
  if (spent()) return;
  send({ type: "go", to: to === "p" ? P : Q, trip: 1 });
  send({ type: "arrive", trip: 1 });
}

export function pluginKeepsClose() {
  if (kept !== null || resultOnShow() === null) return;
  kept = clientOf(stage, location);
}

export function pluginCloses() {
  if (kept === null) return;
  const before = resultOnShow();
  const own = before === kept.threadId && stage.is !== "none" && stage.stay === kept.stay;
  if (admitsAnswer(kept, clientOf(stage, location))) send({ type: "closeResult" });
  if (own && resultOnShow() !== null) broke = "aResultCanBeClosed";
  if (!own && resultOnShow() !== before) broke = "onlyItsOwnThreadClosesAResult";
  kept = null;
}

/** A `close` kept from another thread, or from an earlier stay, leaves the result on show. */
export const onlyItsOwnThreadClosesAResult = () => broke !== "onlyItsOwnThreadClosesAResult";
export const aResultCanBeClosed = () => broke !== "aResultCanBeClosed";
