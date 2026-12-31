// One plugin's page on a phone, with a second client changing the same plugin. Imports the rules
// usePlugins (both apps), serverEnvironment.changePlugins and environment queries call. Modeled
// here: server, other client, user, and the buttons that wait while a change is in flight.

import {
  changeRereadsCatalog,
  maySendPluginChange,
  rereadsAfterFailedChange,
} from "../packages/client-runtime/src/pluginCatalog/changeRules.ts";
import { sameQueryConnection } from "../packages/client-runtime/src/state/queryConnection.ts";

type Plugin = "absent" | "disabled" | "enabled";
type Action = "none" | "install" | "enable" | "disable" | "uninstall";

let server: Plugin = "disabled";
let shown: Plugin = "disabled";
let connected = true;
// The session of the connection, and the one the list's query last read.
let session = 1;
let readSession = 1;
let readPhase = "connected";
let inFlight = false;
// A question that stays open, and the request the page waits for.
let question: Action = "none";
let request: Action = "none";
let handled: "no" | "done" | "refused" = "no";
let overlapped = false;
let unconfirmed = false;
// The other client changed the plugin after the page last read it.
let changedElsewhere = false;
let otherChanges = 0;

const offered = (action: Action) =>
  action === "install"
    ? shown === "absent"
    : action === "enable"
      ? shown === "disabled"
      : action === "disable"
        ? shown === "enabled"
        : action === "uninstall" && shown !== "absent";

const start = (action: Action) => {
  if (!maySendPluginChange(inFlight ? "change" : null)) return;
  if (request !== "none") overlapped = true;
  inFlight = true;
  request = action;
  handled = "no";
};

const reread = () => {
  shown = server;
  changedElsewhere = false;
};

// Installing and uninstalling ask first. The page's buttons wait while a change is in flight.
export function tap(action: Action) {
  if (!connected || inFlight || !offered(action)) return;
  if (action === "install" || action === "uninstall") {
    if (question !== "none") return;
    question = action;
    return;
  }
  start(action);
}

export function answer(yes: boolean) {
  if (question === "none") return;
  const asked = question;
  question = "none";
  if (!yes || !connected) return;
  start(asked);
}

export function serverHandles() {
  if (request === "none" || handled !== "no") return;
  if (request === "install" ? server !== "absent" : server === "absent") {
    handled = "refused";
    return;
  }
  if (request === "uninstall") server = "absent";
  else if (request === "disable") server = "disabled";
  else server = "enabled";
  handled = "done";
}

export function settle() {
  if (!connected || handled === "no") return;
  const rereads =
    handled === "done"
      ? changeRereadsCatalog(request)
      : rereadsAfterFailedChange(true, () => false);
  if (rereads) reread();
  request = "none";
  handled = "no";
  inFlight = false;
  if (shown !== server) unconfirmed = true;
}

// The list's query reads the connection, and runs again when it is not the one it last read.
const readConnection = () => {
  const phase = connected ? "connected" : "offline";
  const same = sameQueryConnection({ phase: readPhase }, readSession, { phase }, session);
  readPhase = phase;
  readSession = session;
  if (!same && connected) reread();
};

// The answer is lost: the change may or may not have happened.
export function disconnect() {
  if (!connected) return;
  connected = false;
  request = "none";
  handled = "no";
  inFlight = false;
}

// The query may not see the drop before the new session is up.
export function reconnect() {
  if (connected) return;
  connected = true;
  // A new session. Two ids are enough, because only the one last read is compared.
  session = 3 - readSession;
  readConnection();
}

export function otherClient(next: Plugin) {
  if (otherChanges === 2 || next === server) return;
  otherChanges += 1;
  server = next;
  changedElsewhere = true;
}

export const oneChangeAtATime = () => !overlapped;
export const settledPageShowsTheAnswer = () => !unconfirmed;
export const connectedPageIsNotStale = () =>
  !connected || request !== "none" || changedElsewhere || shown === server;
export const waitsOnlyForARequest = () => inFlight === (request !== "none");
