// A phone lays a plugin screen's native list over the web view that draws its world. Which face
// shows, and what turns it, is screenViewFaceRules.ts; which web view it is, screenViewBridgeRules.ts.
// The user, the page and every move of the view are modeled. What the page and the host say to each
// other is screenViewBridge.tla.ts: it changes neither the faces nor the web view.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { screenViewPageKey, standingOf } from "./screenViewBridgeRules.ts";
import {
  offeredFace,
  OPENING_FACES,
  shownFace,
  turnFace,
  type ViewFaceEvent,
  type ViewFaces,
} from "./screenViewFaceRules.ts";
import {
  EMPTY_STAGE,
  move,
  NOWHERE,
  stageAfter,
  type ThreadConversation,
  type ViewEvent,
  type ViewLocation,
  type ViewStage,
} from "./screenViewRules.ts";

const P = "p" as ProjectId;
const Q = "q" as ProjectId;
const inP = { environmentId: "here" as EnvironmentId, projectId: P };
const threadA: ThreadConversation = { ...inP, kind: "thread", threadId: "a" as ThreadId };
const threadB: ThreadConversation = { ...inP, kind: "thread", threadId: "b" as ThreadId };
const IDS = 3;
const ATTEMPTS = 1;

let location: ViewLocation = NOWHERE;
let stage: ViewStage = EMPTY_STAGE;
let faces: ViewFaces = OPENING_FACES;
/** The web view on the phone, or none while the view is closed. */
let webView = "";
/** The user scrolled, tapped or chose the list since they last asked for the world. */
let listInUse = false;
/** The first rule a step broke. */
let broke = "";

const requireThat = (holds: boolean, rule: string) => {
  if (!holds && broke === "") broke = rule;
};
const pageKey = () => {
  const standing = standingOf({ location, stage });
  return standing === null
    ? ""
    : screenViewPageKey(
        { contributionId: "world", releaseId: "1", attempt: faces.attempt },
        standing,
      );
};
const send = (event: ViewEvent) => {
  location = move(location, event);
  stage = stageAfter(stage, event, location);
};
/** A move of the open view. Only a revoked one is a new web view, which then loads. */
const update = (event: ViewEvent) => {
  send(event);
  const next = pageKey();
  if (event.type === "revoke") turn("loading");
  else requireThat(next === webView, "aViewUpdateNeverChangesTheWebView");
  webView = next;
};
const turn = (event: ViewFaceEvent) => {
  faces = turnFace(faces, event);
};

export function userOpens() {
  if (location.on !== "nothing") return;
  send({ type: "open", place: inP, beside: threadA, size: "full" });
  send({ type: "show" });
  webView = pageKey();
}

export function userPicksThread(thread: "a" | "b") {
  if (webView === "" || stage.last >= IDS) return;
  update({ type: "select", conversation: thread === "a" ? threadA : threadB, size: "full" });
}

export function viewLeaves(to: "p" | "q") {
  if (webView === "" || stage.last >= IDS) return;
  update({ type: "go", to: to === "p" ? P : Q, trip: 1 });
}

export function tripEnds(admitted: boolean) {
  if (location.on === "nothing" || location.trip === null) return;
  update({ type: admitted ? "arrive" : "refuse", trip: 1 });
}

export function accessChanges() {
  if (webView === "" || stage.last >= IDS) return;
  update({ type: "revoke" });
}

export function phoneReconnects() {
  if (webView === "" || stage.last >= IDS) return;
  if (faces.page === "failed" && faces.attempt >= ATTEMPTS) return;
  update({ type: "renew" });
  turn("reconnected");
  webView = pageKey();
  requireThat(faces.page !== "failed", "aReconnectLoadsAFailedWorld");
}

export function pageDraws() {
  if (webView === "" || faces.page !== "loading") return;
  turn("drawn");
  requireThat(shownFace(faces) === "list" || !listInUse, "aListInUseStays");
}

/** The page cannot load or crashes, or its plugin draws nothing in time. */
export function pageFails() {
  if (webView === "" || faces.page === "failed") return;
  turn("failed");
}

/** The web view's process ended, and the page loads again in the same web view. */
export function pageReloads() {
  if (webView === "" || faces.page !== "ready") return;
  turn("loading");
}

export function userUsesTheList() {
  if (webView === "" || shownFace(faces) !== "list" || faces.page !== "loading") return;
  turn("listUsed");
  listInUse = true;
}

export function userTurnsTheSwitch() {
  if (webView === "") return;
  const offered = offeredFace(faces);
  if (offered === "world" && faces.page === "failed" && faces.attempt >= ATTEMPTS) return;
  turn(offered === "world" ? "chooseWorld" : "chooseList");
  listInUse = offered === "list";
  webView = pageKey();
}

export function userTriesAgain() {
  if (webView === "" || faces.page !== "failed" || faces.attempt >= ATTEMPTS) return;
  turn("retry");
  listInUse = false;
  webView = pageKey();
}

/** The list shows, or one turn of the switch shows it, whatever the page does. */
export const theListIsAtMostOneActionAway = () =>
  shownFace(faces) === "list" ||
  (offeredFace(faces) === "list" && shownFace(turnFace(faces, "chooseList")) === "list");
/** A page that has drawn nothing, or is gone, is never what the user looks at. */
export const onlyADrawnWorldShows = () => shownFace(faces) === "list" || faces.page === "ready";
/** The world does not take over from a list the user scrolls, taps or chose. */
export const aListInUseStays = () => broke !== "aListInUseStays";
/** Travel, another thread, a refused trip and a reconnect keep the web view the phone mounted. */
export const aViewUpdateNeverChangesTheWebView = () =>
  broke !== "aViewUpdateNeverChangesTheWebView";
/** A world that left with its connection comes back with it, and the user asks for nothing. */
export const aReconnectLoadsAFailedWorld = () => broke !== "aReconnectLoadsAFailedWorld";
/** A failed page never comes back by itself: trying again is another web view. */
export const tryingAgainIsAnotherWebView = () => webView === pageKey();
