// A plugin may keep an action it was given, such as `openSource` or `openRuntimeRequest`, and call it
// later. Whether it still runs is screenViewRules.ts `admitsAnswer`, which web asks itself and a
// phone's bridge asks for each request. The user, travel and one kept action are modeled.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  admitsAnswer,
  clientOf,
  EMPTY_STAGE,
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
/** Who the plugin was when it was given the action it kept. */
let kept: ViewClient | null = null;
/** The thread on show is not the one it was given with. */
let otherThread = false;
/** The stay it was given in has ended. */
let travelled = false;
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

export function pluginKeepsItsActions() {
  if (kept !== null) return;
  kept = clientOf(stage, location);
  otherThread = false;
  travelled = false;
}

export function userPicksThread(thread: "a" | "b") {
  if (spent()) return;
  // Another thread is picked in its own project, which ends a visit.
  if (location.on === "conversation" && location.stand.at === "visit") travelled = true;
  send({ type: "select", conversation: thread === "a" ? threadA : threadB, size: "full" });
  // An action of thread a is a's again once a is back in an unbroken stay.
  otherThread = kept !== null && kept.threadId !== thread;
}

export function viewTravels(to: "p" | "q") {
  if (spent()) return;
  send({ type: "go", to: to === "p" ? P : Q, trip: 1 });
  if (location.on === "nothing" || location.trip === null) return;
  send({ type: "arrive", trip: 1 });
  travelled = true;
}

export function pluginCallsAKeptAction() {
  if (kept === null) return;
  const runs = admitsAnswer(kept, clientOf(stage, location));
  const left = otherThread || travelled;
  if (runs && left) broke = "aKeptActionOpensNothing";
  if (!runs && !left) broke = "anActionWorksWhereItWasGiven";
  kept = null;
}

/** An action of an earlier thread or stay opens nothing over the one on show. */
export const aKeptActionOpensNothing = () => broke !== "aKeptActionOpensNothing";
export const anActionWorksWhereItWasGiven = () => broke !== "anActionWorksWhereItWasGiven";
