// A window mounts at most one scene of a plugin screen's live view and moves it between slots. When
// the scene starts, waits and ends, and which answers still reach it, is screenViewRules.ts. The
// slots, the user, the 20-second hold and one unanswered call are modeled.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  accessEvent,
  admitsAnswer,
  clientOf,
  EMPTY_STAGE,
  move,
  NOWHERE,
  placeOf,
  stageAfter,
  stageInSlot,
  type ThreadConversation,
  type ViewAccess,
  type ViewClient,
  type ViewEvent,
  type ViewLocation,
  type ViewStage,
} from "./screenViewRules.ts";

const HERE = "here" as EnvironmentId;
const P = "p" as ProjectId;
const Q = "q" as ProjectId;
const inP = { environmentId: HERE, projectId: P };
const inQ = { environmentId: HERE, projectId: Q };
// Another machine lists a project under the same id.
const farP = { environmentId: "far" as EnvironmentId, projectId: P };
const threadA: ThreadConversation = { ...inP, kind: "thread", threadId: "a" as ThreadId };
const threadB: ThreadConversation = { ...inP, kind: "thread", threadId: "b" as ThreadId };
const ACCESS: ViewAccess = {
  session: "s1",
  grants: "g1",
  denied: false,
  release: "running",
  generation: "r1",
};
const IDS = 3;

let location: ViewLocation = NOWHERE;
let stage: ViewStage = EMPTY_STAGE;
/** A slot is on screen for the view. */
let slot = false;
/** The newest scene the window has mounted. */
let newest = 0;
/** The last project the view stood in. Closing and opening there again is one stay. */
let stoodIn = "";
/** One call the plugin made and has no answer for. */
let asked: ViewClient | null = null;
/** Since that call, its stay in the project ended. */
let outdated = false;
/** The first rule a step broke. */
let broke = "";

const requireThat = (holds: boolean, rule: string) => {
  if (!holds && broke === "") broke = rule;
};
const threadHere = () =>
  location.on === "conversation" &&
  location.stand.at === "home" &&
  location.stand.conversation.kind === "thread"
    ? location.stand.conversation.threadId
    : null;
const sceneOf = (at: ViewStage) => (at.is === "none" ? 0 : at.scene);

const send = (event: ViewEvent) => {
  const before = stage;
  location = move(location, event);
  stage = stageAfter(stage, event, location);
  if (slot) stage = stageInSlot(stage, location);
  const to = placeOf(location);
  const ends = event.type === "revoke" || event.type === "expire";
  if (sceneOf(before) !== 0 && !ends) {
    const sameMachine =
      to === null || (before.is !== "none" && before.place.environmentId === to.environmentId);
    if (sameMachine) requireThat(sceneOf(stage) === sceneOf(before), "theSceneIsKept");
    else requireThat(sceneOf(stage) !== sceneOf(before), "aSceneStaysOnItsMachine");
  }
  if (event.type === "expire" && before.is === "live")
    requireThat(stage === before, "theSceneIsKept");
  if (event.type === "revoke" && sceneOf(before) !== 0)
    requireThat(sceneOf(stage) !== sceneOf(before), "aRevokedSceneEnds");
  if (sceneOf(stage) !== 0 && sceneOf(stage) !== sceneOf(before)) {
    requireThat(sceneOf(stage) > newest, "oneScene");
    newest = sceneOf(stage);
  }
  const standsIn = to === null ? stoodIn : `${to.environmentId}/${to.projectId}`;
  if (
    standsIn !== stoodIn ||
    event.type === "revoke" ||
    event.type === "renew" ||
    (event.type === "expire" && before.is === "held") ||
    (event.type === "projectReplaced" && to?.projectId === event.place.projectId)
  )
    outdated = true;
  stoodIn = standsIn;
};
/** Ids only grow, so the model stops before they run on. */
const spent = () => stage.last >= IDS;

/** The user opens the view in a project, beside thread a where that is its project. */
export function userOpens(project: "p" | "far") {
  if (spent() || location.on !== "nothing") return;
  send({
    type: "open",
    place: project === "p" ? inP : farP,
    beside: threadA,
    size: "docked",
  });
}

export function slotAppears() {
  if (slot || spent() || location.on === "nothing") return;
  slot = true;
  send({ type: "show" });
}

/** The route, the tab or the placement takes the slot away. */
export function slotGoes() {
  if (!slot) return;
  slot = false;
  send({ type: "hide" });
}

export function holdRunsOut() {
  if (stage.is === "none") return;
  send({ type: "expire" });
}

/** A trip the host admits at once. */
export function viewTravels(to: "p" | "q") {
  if (spent() || location.on === "nothing") return;
  send({ type: "go", to: to === "p" ? P : Q, trip: 1 });
  send({ type: "arrive", trip: 1 });
}

export function userPicksOtherThread() {
  if (spent() || location.on !== "conversation") return;
  send({
    type: "select",
    conversation: location.stand.conversation === threadA ? threadB : threadA,
    size: "docked",
  });
}

export function userResizes(size: "docked" | "full") {
  if (location.on !== "conversation" || location.size === size) return;
  send({ type: "resize", size });
}

/** The user opens another machine's world over this one. */
export function userOpensAnotherMachine() {
  if (spent() || location.on === "nothing") return;
  send({
    type: "open",
    place: placeOf(location)?.environmentId === HERE ? farP : inP,
    beside: null,
    size: "docked",
  });
}

export function projectIsReplaced(project: "p" | "q") {
  if (spent() || location.on === "nothing") return;
  if (placeOf(location)?.environmentId !== HERE) return;
  send({ type: "projectReplaced", place: project === "p" ? inP : inQ });
}

export function accessChanges() {
  if (spent() || stage.is === "none") return;
  send({ type: "revoke" });
}

/** A phone learns of other access, and keeps its page where the rule lets it. */
export function phoneAccessChanges(
  what: "session" | "grants" | "release" | "restart" | "firstGrants",
) {
  if (spent() || stage.is === "none") return;
  const before = sceneOf(stage);
  const event =
    what === "session"
      ? accessEvent(ACCESS, { ...ACCESS, session: "s2" })
      : what === "grants"
        ? accessEvent(ACCESS, { ...ACCESS, grants: "g2" })
        : what === "release"
          ? accessEvent(ACCESS, { ...ACCESS, release: "updated", generation: null })
          : what === "restart"
            ? accessEvent(ACCESS, { ...ACCESS, generation: "r2" })
            : accessEvent({ ...ACCESS, grants: null }, ACCESS);
  outdated = true;
  if (event !== null) send(event);
  if (what === "grants" || what === "release")
    requireThat(sceneOf(stage) !== before, "aRevokedSceneEnds");
  else requireThat(sceneOf(stage) === before, "theSceneIsKept");
}

export function userCloses() {
  if (location.on === "nothing") return;
  slot = false;
  send({ type: "close" });
}

/** A removed project or thread closes the view while its tab or page is still on screen. */
export function viewClosesInItsSlot() {
  if (!slot || location.on === "nothing") return;
  send({ type: "close" });
}

export function pluginAsks() {
  if (asked !== null) return;
  asked = clientOf(stage, location);
  outdated = false;
}

export function answerComes() {
  if (asked === null) return;
  const current = !outdated && slot && location.on !== "nothing" && asked.threadId === threadHere();
  requireThat(
    admitsAnswer(asked, clientOf(stage, location)) === current,
    "onlyCurrentAnswersAreShown",
  );
  asked = null;
  outdated = false;
}

/** Only revocation, another machine or a hold that ran out ends a scene. A reconnect does not. */
export const theSceneIsKept = () => broke !== "theSceneIsKept";
export const aSceneStaysOnItsMachine = () => broke !== "aSceneStaysOnItsMachine";
export const aRevokedSceneEnds = () => broke !== "aRevokedSceneEnds";
/** A scene that starts is newer than every other, so React never brings an ended one back. */
export const oneScene = () => broke !== "oneScene";
/** An answer shows only in the stay and with the thread that asked for it. */
export const onlyCurrentAnswersAreShown = () => broke !== "onlyCurrentAnswersAreShown";
/** The scene runs exactly while a slot shows it. */
export const aSceneRunsOnlyInASlot = () =>
  (stage.is === "live") === (slot && location.on !== "nothing");
export const theSceneShowsThePlace = () => {
  const place = placeOf(location);
  return (
    stage.is !== "live" ||
    (stage.place.environmentId === place?.environmentId &&
      stage.place.projectId === place.projectId)
  );
};
/** Tools need a slot and the thread's own project. */
export const toolsNeedTheThreadHere = () => {
  const client = clientOf(stage, location);
  if (client === null) return true;
  return slot && client.threadId === threadHere();
};
/** Whatever else happened, the host's timer ends a held scene. */
export const aHeldSceneCanEnd = () =>
  stage.is !== "held" || stageAfter(stage, { type: "expire" }, location).is === "none";
