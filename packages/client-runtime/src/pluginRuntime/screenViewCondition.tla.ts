// What a live view says while its server stops, restarts, turns its plugin off or takes its access
// away, and whether its scene goes on, is screenViewRules.ts. The server, its plugin, the host's
// answers and the plugin's crashes are modeled. Slots and travel are screenViewStage.tla.ts.
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import {
  accessEvent,
  clientOf,
  EMPTY_STAGE,
  placeOf,
  move,
  NOWHERE,
  stageAfter,
  type ViewAccess,
  viewCondition,
  type ViewEvent,
  type ViewLocation,
  type ViewStage,
} from "./screenViewRules.ts";

const inP = { environmentId: "here" as EnvironmentId, projectId: "p" as ProjectId };
const IDS = 4;
const RUNS = 2;

/** What is true of the server and its plugin, whatever the client has heard. */
let serverUp = true;
let plugin: "starting" | "running" | "off" | "updated" = "running";
let refused = false;
let runs = 0;
/** What the client has heard. */
let access: ViewAccess = {
  session: "s0",
  grants: "g",
  denied: false,
  release: "running",
  generation: "r0",
};
let location: ViewLocation = NOWHERE;
let stage: ViewStage = EMPTY_STAGE;
/** The plugin's code threw since the client last got other access. */
let crashed = false;
let broke = "";

const requireThat = (holds: boolean, rule: string) => {
  if (!holds && broke === "") broke = rule;
};
const sceneOf = (at: ViewStage) => (at.is === "none" ? 0 : at.scene);
const isStopped = () => stage.is !== "none" && stage.stopped;
const spent = () => stage.last >= IDS;
const send = (event: ViewEvent) => {
  location = move(location, event);
  stage = stageAfter(stage, event, location);
};
/** The client hears of other access, as the host's watcher passes it on. */
const hear = (next: ViewAccess, scene: "kept" | "ended") => {
  const before = sceneOf(stage);
  const wasStopped = isStopped();
  const event = accessEvent(access, next);
  access = next;
  if (event === null) return;
  send(event);
  crashed = false;
  if (before === 0) return;
  if (scene === "ended") requireThat(sceneOf(stage) !== before, "lostAccessEndsTheScene");
  else if (!wasStopped) requireThat(sceneOf(stage) === before, "aRestartKeepsTheScene");
};

export function userOpens() {
  if (location.on !== "nothing") return;
  send({ type: "open", place: inP, beside: null, size: "full" });
  send({ type: "show" });
}

export function serverStops() {
  if (!serverUp || location.on === "nothing" || spent()) return;
  serverUp = false;
  hear({ ...access, session: null }, "kept");
}

/** The server is back, with the release it ran or with another one, and starts its plugin. */
export function serverStarts(release: "same" | "other") {
  if (serverUp || refused || runs >= RUNS || spent()) return;
  serverUp = true;
  runs += 1;
  if (release === "other") plugin = "updated";
  else if (plugin === "running") plugin = "starting";
  const wasOver = access.release === "off" || access.release === "updated";
  hear(
    { ...access, session: `s${runs}`, release: plugin, generation: null },
    plugin === "updated" && !wasOver ? "ended" : "kept",
  );
}

export function pluginHasStarted() {
  if (!serverUp || plugin !== "starting" || spent()) return;
  plugin = "running";
  hear({ ...access, release: "running", generation: `r${runs}` }, "kept");
}

export function pluginIsTurnedOff() {
  if (!serverUp || refused || location.on === "nothing" || spent()) return;
  if (plugin !== "running") return;
  plugin = "off";
  hear({ ...access, release: "off", generation: null }, "ended");
}

export function pluginIsTurnedOn() {
  if (!serverUp || refused || plugin !== "off" || spent()) return;
  plugin = "starting";
  hear({ ...access, release: "starting", generation: null }, "kept");
}

/** The host ends this client's session, and refuses each new one. */
export function hostRevokes() {
  if (!serverUp || refused || location.on === "nothing" || spent()) return;
  refused = true;
  hear({ ...access, session: null, grants: null, denied: true }, "ended");
}

export function pluginCrashes() {
  if (viewCondition(access, isStopped()) !== "live" || stage.is !== "live") return;
  send({ type: "fail", scene: stage.scene });
  crashed = true;
}

/** React reports the crash of a scene that has just ended. */
export function endedSceneReportsACrash() {
  if (stage.is === "none" || stage.scene <= 1 || isStopped()) return;
  send({ type: "fail", scene: stage.scene - 1 });
  requireThat(!isStopped(), "onlyItsOwnCrashStopsAScene");
}

export function userTriesAgain() {
  if (viewCondition(access, isStopped()) !== "stopped" || spent()) return;
  const before = sceneOf(stage);
  send({ type: "retry" });
  crashed = isStopped();
  requireThat(sceneOf(stage) > before && !isStopped(), "tryingAgainStartsAnotherScene");
}

const says = () => viewCondition(access, isStopped());

/** The view never advises what would not help, such as waiting for a host that refused. */
export const whatItSaysIsTrue = () => {
  if (location.on === "nothing") return true;
  if (refused) return says() === "withdrawn";
  if (!serverUp) return says() === "reconnecting";
  if (plugin !== "running") return says() === plugin;
  return says() === (crashed ? "stopped" : "live");
};
/** A server that stopped and came back with the same release finds the view as it was. */
export const aRestartKeepsTheScene = () => broke !== "aRestartKeepsTheScene";
export const lostAccessEndsTheScene = () => broke !== "lostAccessEndsTheScene";
export const onlyItsOwnCrashStopsAScene = () => broke !== "onlyItsOwnCrashStopsAScene";
export const tryingAgainStartsAnotherScene = () => broke !== "tryingAgainStartsAnotherScene";
/** Nothing a stopped plugin left running reaches the environment. */
export const aStoppedViewHasNoClient = () => !isStopped() || clientOf(stage, location) === null;
export const theViewKeepsItsPlace = () =>
  location.on === "nothing" || placeOf(location)?.projectId === inP.projectId;
