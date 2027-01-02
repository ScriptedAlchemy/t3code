// A phone mounts a screen view's page once and tells it where the view stands from then on. Which
// change needs a new page, which calls still belong to the view and whose activity it shows is
// screenViewBridgeRules.ts, as host.ts and client.ts call it. The user, the two message queues and
// one call, whose handler settles at any time, are modeled.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  keepsPage,
  ownsRequest,
  standingOf,
  type ViewAsker,
  viewOwner,
  type ViewStanding,
  withThreadActivity,
} from "./screenViewBridgeRules.ts";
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

const HERE = "here" as EnvironmentId;
const P = "p" as ProjectId;
const Q = "q" as ProjectId;
const inP = { environmentId: HERE, projectId: P };
const threadA: ThreadConversation = { ...inP, kind: "thread", threadId: "a" as ThreadId };
const threadB: ThreadConversation = { ...inP, kind: "thread", threadId: "b" as ThreadId };
const IDS = 3;
const QUEUE = 2;

type Message =
  | { readonly is: "view"; readonly view: ViewStanding }
  | { readonly is: "activity"; readonly of: Activity }
  | { readonly is: "answer"; readonly asked: ViewAsker; readonly cancelled: boolean };
interface Activity {
  readonly scope: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly threadId: string;
  };
}

let location: ViewLocation = NOWHERE;
let stage: ViewStage = EMPTY_STAGE;
/** What the host sent the page last. */
let host: ViewStanding | null = null;
/** What the page shows. */
let page: ViewStanding | null = null;
let toPage: Message[] = [];
/** The plugin's one call, on its way to the host. */
let toHost: ViewAsker | null = null;
/** The call the host runs. */
let running: ViewAsker | null = null;
/** The first rule a step broke. */
let broke = "";

const requireThat = (holds: boolean, rule: string) => {
  if (!holds && broke === "") broke = rule;
};
const sameOwner = (asked: ViewAsker, at: ViewStanding) =>
  asked.stay === at.place.stay &&
  asked.threadId === (at.hand.at === "here" ? at.hand.thread.threadId : null);
const full = () => toPage.length >= QUEUE;

const send = (event: ViewEvent) => {
  location = move(location, event);
  stage = stageAfter(stage, event, location);
  const next = standingOf({ location, stage });
  if (next === null) return;
  if (host === null || !keepsPage(host, next)) {
    requireThat(host === null || event.type === "revoke", "noStandChangeIsAMount");
    host = next;
    page = next;
    toPage = [];
    toHost = null;
    running = null;
    return;
  }
  host = next;
  if (running !== null && !ownsRequest(running, next)) {
    toPage = [...toPage, { is: "answer", asked: running, cancelled: true }];
    running = null;
  }
  toPage = [...toPage, { is: "view", view: next }];
};

export function userOpens() {
  if (location.on !== "nothing") return;
  location = move(location, { type: "open", place: inP, beside: threadA, size: "full" });
  send({ type: "show" });
}

export function userPicksThread(thread: "a" | "b") {
  if (host === null || full() || stage.last >= IDS) return;
  send({
    type: "select",
    conversation: thread === "a" ? threadA : threadB,
    size: "full",
  });
}

/** The phone starts a trip, which it then admits or refuses. */
export function viewLeaves(to: "p" | "q") {
  if (host === null || full() || stage.last >= IDS) return;
  send({ type: "go", to: to === "p" ? P : Q, trip: 1 });
}

export function tripEnds(admitted: boolean) {
  if (host === null || full() || location.on === "nothing" || location.trip === null) return;
  send({ type: admitted ? "arrive" : "refuse", trip: 1 });
}

export function accessChanges() {
  if (host === null || stage.last >= IDS) return;
  send({ type: "revoke" });
}

/** The phone connects again with the grants and the release it had. */
export function phoneReconnects() {
  if (host === null || full() || stage.last >= IDS) return;
  const before = host.place.stay;
  send({ type: "renew" });
  requireThat(host.place.stay !== before, "aReconnectIsAnotherStay");
}

/** A thread works: one of the two, one of the same id on another machine, or one that was moved. */
export function threadWorks(which: "a" | "b" | "far" | "moved") {
  if (host === null || full()) return;
  const of: Activity = {
    scope: {
      environmentId: which === "far" ? "far" : HERE,
      projectId: which === "moved" ? Q : P,
      threadId: which === "b" ? "b" : "a",
    },
  };
  const next = withThreadActivity(host, of);
  if (next === host) return;
  const { hand } = next;
  requireThat(
    hand.at === "here" &&
      of.scope.environmentId === next.environmentId &&
      of.scope.projectId === hand.thread.projectId &&
      of.scope.threadId === hand.thread.threadId,
    "theWorkShownIsTheThreadsOwn",
  );
  toPage = [...toPage, { is: "activity", of }];
}

export function pluginAsks() {
  if (page === null || toHost !== null || running !== null) return;
  const { stay, threadId } = viewOwner(page);
  toHost = { stay, threadId };
}

export function hostHearsTheCall() {
  if (toHost === null || host === null || full()) return;
  const asked = toHost;
  toHost = null;
  if (ownsRequest(asked, host)) {
    requireThat(sameOwner(asked, host), "noCallRunsInALaterPlace");
    running = asked;
  } else {
    toPage = [...toPage, { is: "answer", asked, cancelled: true }];
  }
}

export function handlerSettles() {
  if (running === null || full()) return;
  toPage = [...toPage, { is: "answer", asked: running, cancelled: false }];
  running = null;
}

export function pageHears() {
  const message = toPage[0];
  if (message === undefined || page === null) return;
  toPage = toPage.slice(1);
  if (message.is === "view") page = message.view;
  else if (message.is === "activity") page = withThreadActivity(page, message.of);
  else if (!message.cancelled)
    requireThat(sameOwner(message.asked, page), "anAnswerReachesOnlyItsAsker");
}

/** Travel, another thread, a refused trip and a reconnect all reach the page that is mounted. */
export const noStandChangeIsAMount = () => broke !== "noStandChangeIsAMount";
/** The page's plugin hears of it, and the calls of its earlier clients are not the view's. */
export const aReconnectIsAnotherStay = () => broke !== "aReconnectIsAnotherStay";
export const noCallRunsInALaterPlace = () => broke !== "noCallRunsInALaterPlace";
export const anAnswerReachesOnlyItsAsker = () => broke !== "anAnswerReachesOnlyItsAsker";
export const theWorkShownIsTheThreadsOwn = () => broke !== "theWorkShownIsTheThreadsOwn";
/** Once every message arrived, the page stands exactly where the host says. */
export const thePageStandsWhereTheHostDoes = () => {
  if (host === null || page === null || toPage.length > 0) return true;
  return (
    page.scene === host.scene &&
    page.place.projectId === host.place.projectId &&
    page.movingTo === host.movingTo &&
    page.hand.at === host.hand.at &&
    sameOwner(viewOwner(page), host)
  );
};
/** What the page is told is where the view really stands. */
export const thePageIsToldTheTruth = () => {
  if (host === null || location.on === "nothing") return true;
  const visiting = location.on === "conversation" && location.stand.at === "visit";
  return (
    host.place.projectId === (visiting ? Q : P) &&
    (host.hand.at === "here") === !visiting &&
    host.movingTo === (location.trip?.to ?? null)
  );
};
