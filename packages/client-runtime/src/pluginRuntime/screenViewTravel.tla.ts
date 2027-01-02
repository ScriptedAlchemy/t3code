// A plugin screen's live view stands in a project, with or without a conversation, while the user
// picks threads, travels, resizes and opens results. Where it stands is screenViewRules.ts `move`.
// The user, the project list and the host's trip checks, which answer in any order, are modeled.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  type Conversation,
  handOf,
  move,
  NOWHERE,
  placementOf,
  placeOf,
  projectListEvents,
  type ThreadConversation,
  threadIsGone,
  type ViewEvent,
  type ViewLocation,
} from "./screenViewRules.ts";

const HERE = "here" as EnvironmentId;
const P = "p" as ProjectId;
const Q = "q" as ProjectId;
const inP = { environmentId: HERE, projectId: P };
const inQ = { environmentId: HERE, projectId: Q };
// Another machine lists a project under the same id.
const farP = { environmentId: "far" as EnvironmentId, projectId: P };

const threadA: ThreadConversation = { ...inP, kind: "thread", threadId: "a" as ThreadId };
const threadB: ThreadConversation = { ...inQ, kind: "thread", threadId: "b" as ThreadId };
const farThread: ThreadConversation = { ...farP, kind: "thread", threadId: "c" as ThreadId };
const draft: Conversation = { ...inP, kind: "draft", draftId: "d" };
const sentDraft: ThreadConversation = { ...inP, kind: "thread", threadId: "t" as ThreadId };
const TRIPS = 2;

/** A phone has no panel beside the chat. */
let phone = false;
let location: ViewLocation = NOWHERE;
/** The conversation the chat shows, or null on a full page without one. */
let onScreen: Conversation | null = null;
let qListed = true;
let trips = 0;
/** Trips the host has not answered yet. */
let checking: number[] = [];
/** The trip the user still waits for. */
let wanted = 0;
/** The first rule a step broke. */
let broke = "";

const requireThat = (holds: boolean, rule: string) => {
  if (!holds && broke === "") broke = rule;
};
const projectOnShow = () => placeOf(location)?.projectId ?? null;
const conversationOf = (at: ViewLocation) =>
  at.on === "conversation" ? at.stand.conversation : null;
const nameOf = (conversation: Conversation | null) =>
  conversation === null
    ? ""
    : conversation.kind === "thread"
      ? conversation.threadId
      : conversation.draftId;
const size = () => (phone ? "full" : "docked");

/** `resizes` is set for the steps that may change the size of a view open with a conversation. */
const send = (event: ViewEvent, resizes = false) => {
  const before = location;
  location = move(location, event);
  if (!resizes && before.on === "conversation" && location.on !== "nothing")
    requireThat(placementOf(location) === before.size, "onlyTheUserResizes");
};

/** Before anything opens, the client may turn out to be a phone. */
export function runsOnAPhone() {
  if (location.on !== "nothing" || onScreen !== null || trips > 0) return;
  phone = true;
}

export function userOpens(project: "p" | "q" | "far") {
  if (project === "q" && !qListed) return;
  const place = project === "p" ? inP : project === "q" ? inQ : farP;
  send({ type: "open", place, beside: onScreen, size: size() }, true);
  wanted = 0;
  if (location.on === "project") onScreen = null;
  requireThat(
    placeOf(location)?.environmentId === place.environmentId &&
      placeOf(location)?.projectId === place.projectId,
    "opensWhatWasAsked",
  );
}

export function userPicksThread(name: "a" | "b" | "far" | "draft") {
  if (name === "b" && !qListed) return;
  const before = location;
  onScreen = name === "a" ? threadA : name === "b" ? threadB : name === "far" ? farThread : draft;
  send({ type: "select", conversation: onScreen, size: size() });
  wanted = 0;
  requireThat(
    location.on === "nothing" ||
      placeOf(before)?.environmentId === placeOf(location)?.environmentId,
    "aThreadChoiceNeverOpensAnotherWorld",
  );
}

/** A draft's first send is answered, perhaps after the user moved on to another thread. */
export function draftIsSent() {
  if (onScreen?.kind === "draft") onScreen = sentDraft;
  send({ type: "firstSend", draftId: "d", threadId: sentDraft.threadId });
}

/** A send of a draft this window no longer shows. */
export function otherDraftIsSent() {
  send({ type: "firstSend", draftId: "other", threadId: "o" as ThreadId });
}

export function userOpensResult() {
  onScreen = threadA;
  send(
    { type: "showResult", conversation: threadA, resultKey: "result", size: size() },
    location.on !== "conversation",
  );
  wanted = 0;
}

export function userClosesResult() {
  const before = projectOnShow();
  send({ type: "closeResult" });
  requireThat(projectOnShow() === before, "onlyTravelLeavesAProject");
}

/** Back or forward reaches an entry where the view visited q beside thread a. */
export function historyRestoresAVisit() {
  onScreen = threadA;
  send({
    type: "restore",
    conversation: threadA,
    visiting: qListed ? Q : null,
    size: size(),
  });
  wanted = 0;
}

export function userResizes(to: "docked" | "full") {
  if (phone || location.on !== "conversation") return;
  const before = projectOnShow();
  const hand = nameOf(conversationOf(location));
  const trip = location.trip;
  send({ type: "resize", size: to }, true);
  requireThat(
    projectOnShow() === before &&
      nameOf(conversationOf(location)) === hand &&
      location.on === "conversation" &&
      location.trip === trip,
    "resizingMovesNothing",
  );
}

/** Steps of a trip, which change neither the size nor the conversation. */
const travel = (event: ViewEvent) => {
  const before = location;
  send(event, true);
  requireThat(
    placementOf(location) === placementOf(before) &&
      nameOf(conversationOf(location)) === nameOf(conversationOf(before)),
    "travelKeepsPlacementAndTheHand",
  );
};

export function userTravels(to: "p" | "q") {
  if (trips === TRIPS || location.on === "nothing") return;
  // Only this machine lists q, and only until it is removed.
  if (to === "q" && !(qListed && placeOf(location)?.environmentId === HERE)) return;
  const from = projectOnShow();
  trips += 1;
  checking = [...checking, trips];
  const target = to === "p" ? P : Q;
  wanted = target === from ? 0 : trips;
  travel({ type: "go", to: target, trip: trips });
  requireThat(projectOnShow() === from, "noStaleArrival");
}

/** The host answers a trip: the newest, or an older one that took longer. */
export function hostAnswers(which: "newest" | "older", admitted: boolean) {
  const index = which === "newest" ? checking.length - 1 : checking.length - 2;
  if (index < 0) return;
  const trip = checking[index]!;
  checking = checking.filter((each) => each !== trip);
  const before = projectOnShow();
  travel({ type: admitted ? "arrive" : "refuse", trip });
  if (trip !== wanted || !admitted) requireThat(projectOnShow() === before, "noStaleArrival");
  if (trip === wanted) wanted = 0;
  else if (location.on !== "nothing" && wanted !== 0)
    requireThat(location.trip?.id === wanted, "anOldAnswerKeepsTheNewTrip");
}

/** A request in the view, owned by the thread on screen or by another. */
export function userOpensRequest(thread: "a" | "b") {
  if (phone || location.on === "nothing") return;
  const own = nameOf(onScreen) === thread;
  const before = placementOf(location);
  send({ type: "openRequest", threadId: thread as ThreadId }, true);
  requireThat(placementOf(location) === (own ? "docked" : before), "onlyTheChatsOwnRequestDocks");
}

const threadLeaves = (thread: "a" | "b", isGone: boolean) => {
  if (isGone) letGoOf(thread);
  requireThat(nameOf(conversationOf(location)) !== thread, "aGoneThreadIsLetGo");
};

/** The user deletes a thread, here or on another device. */
export function threadIsDeleted(thread: "a" | "b") {
  threadLeaves(thread, threadIsGone(true, null));
}

export function threadIsArchived(thread: "a" | "b") {
  threadLeaves(thread, threadIsGone(false, { deletedAt: null, archivedAt: "now" }));
}

const letGoOf = (thread: "a" | "b") => {
  const gone = thread === "a" ? threadA : threadB;
  const own = nameOf(onScreen) === thread;
  const before = location;
  if (own) onScreen = null;
  send({ type: "conversationGone", conversation: gone });
  if (own) wanted = 0;
  else requireThat(location === before, "anotherThreadsEndChangesNothing");
};

const LISTED_P = { projectId: "p", generation: "1" };
const LISTED_Q = { projectId: "q", generation: "1" };

export function projectIsRemoved() {
  if (!qListed) return;
  qListed = false;
  if (onScreen?.projectId === Q) onScreen = null;
  const before = projectOnShow();
  const waited = location.on !== "nothing" && location.trip?.to === Q;
  for (const event of projectListEvents(HERE, [LISTED_P, LISTED_Q], [LISTED_P])) send(event);
  // A view sent home from q has nothing left to wait for.
  if (waited || projectOnShow() !== before) wanted = 0;
}

/** Another machine removes its own project of the same id. */
export function farProjectIsRemoved() {
  if (placeOf(location)?.environmentId === farP.environmentId) return;
  if (onScreen?.environmentId === farP.environmentId) return;
  const before = location;
  send({ type: "projectGone", place: farP });
  requireThat(location === before, "anotherMachineChangesNothing");
}

/** The host gives q a new root, so a trip it was checking led to the old one. */
export function projectIsReplaced() {
  if (!qListed) return;
  const waited = location.on !== "nothing" && location.trip?.to === Q;
  const replaced = { projectId: "q", generation: "2" };
  for (const event of projectListEvents(HERE, [LISTED_P, LISTED_Q], [LISTED_P, replaced]))
    send(event);
  if (waited) wanted = 0;
  requireThat(
    wanted === 0 || (location.on !== "nothing" && location.trip?.id === wanted),
    "anotherProjectKeepsTheTrip",
  );
}

export function viewIsHiddenOrRevoked(how: "hide" | "revoke") {
  send({ type: how });
  wanted = 0;
}

export function userCloses() {
  send({ type: "close" });
  wanted = 0;
}

/** Another thread, a result, an ending or a removal never changes the size. */
export const onlyTheUserResizes = () => broke !== "onlyTheUserResizes";
export const travelKeepsPlacementAndTheHand = () => broke !== "travelKeepsPlacementAndTheHand";
export const resizingMovesNothing = () => broke !== "resizingMovesNothing";
export const onlyTravelLeavesAProject = () => broke !== "onlyTravelLeavesAProject";
/** A refused, superseded or abandoned trip never changes the project. */
export const noStaleArrival = () => broke !== "noStaleArrival";
export const anOldAnswerKeepsTheNewTrip = () => broke !== "anOldAnswerKeepsTheNewTrip";
export const anotherProjectKeepsTheTrip = () => broke !== "anotherProjectKeepsTheTrip";
export const opensWhatWasAsked = () => broke !== "opensWhatWasAsked";
export const aThreadChoiceNeverOpensAnotherWorld = () =>
  broke !== "aThreadChoiceNeverOpensAnotherWorld";
export const onlyTheChatsOwnRequestDocks = () => broke !== "onlyTheChatsOwnRequestDocks";
export const anotherThreadsEndChangesNothing = () => broke !== "anotherThreadsEndChangesNothing";
export const anotherMachineChangesNothing = () => broke !== "anotherMachineChangesNothing";
/** A docked view is beside the conversation the chat shows. */
export const dockNeedsAConversation = () =>
  placementOf(location) !== "docked" ||
  (onScreen !== null && nameOf(conversationOf(location)) === nameOf(onScreen));
/** A full view over a chat keeps that chat's conversation, so docking it finds the chat. */
export const aFullViewKeepsTheChatsConversation = () =>
  location.on !== "conversation" ||
  location.size === "docked" ||
  nameOf(conversationOf(location)) === nameOf(onScreen);
/** A thread that was never sent has no tools to offer. */
export const aDraftIsNotInHand = () =>
  conversationOf(location)?.kind !== "draft" || handOf(location).at === "none";
export const aVisitIsElsewhere = () =>
  location.on !== "conversation" ||
  location.stand.at !== "visit" ||
  location.stand.projectId !== location.stand.conversation.projectId;
/** The one result belongs to thread a, so it shows only with a in hand in its own project. */
export const aResultNeedsItsThread = () => {
  const hand = handOf(location);
  return (
    hand.at !== "here" ||
    hand.resultKey === null ||
    (hand.thread.threadId === threadA.threadId && projectOnShow() === P)
  );
};
export const aTripLeadsElsewhere = () =>
  location.on === "nothing" || location.trip === null || location.trip.to !== projectOnShow();
/** The view never stands in, or waits for, a project that is no longer listed. */
export const everyProjectIsListed = () =>
  qListed ||
  location.on === "nothing" ||
  (projectOnShow() !== Q && location.trip?.to !== Q && conversationOf(location)?.projectId !== Q);
/** From every visit, whatever else it waits for, a trip home ends with the conversation's project. */
export const returnAlwaysWorks = () => {
  if (location.on !== "conversation" || location.stand.at !== "visit") return true;
  const { conversation } = location.stand;
  const returning = move(location, { type: "go", to: conversation.projectId, trip: TRIPS + 1 });
  const back = move(returning, { type: "arrive", trip: TRIPS + 1 });
  return (
    (conversation.kind === "draft" || handOf(returning).at === "returning") &&
    back.on === "conversation" &&
    back.stand.at === "home"
  );
};
/** A phone has nowhere to dock. */
export const aPhoneIsAlwaysFull = () => !phone || placementOf(location) !== "docked";
/** A thread deleted or archived anywhere is not in the view's hand, nor its way home. */
export const aGoneThreadIsLetGo = () => broke !== "aGoneThreadIsLetGo";
