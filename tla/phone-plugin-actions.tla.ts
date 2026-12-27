// One plugin's page on a phone: taps, confirmations and a second client that changes the same
// plugin. See usePlugins in apps/mobile and apps/mobile-nitro (features/settings/plugins.ts).

// `run` starts nothing while a change is in flight, also when an open question is answered.
const GUARD_WHEN_STARTING: boolean = true;
// A refused change re-reads the list: another client may have changed the plugin first.
const REFUSAL_REREADS: boolean = true;
// A finished change settles only after the list has its answer.
const SUCCESS_REREADS: boolean = true;
// The list is read again on a new connection, so a lost answer does not leave it stale.
const RECONNECT_REREADS: boolean = true;

type Plugin = "absent" | "disabled" | "enabled";
type Action = "none" | "install" | "enable" | "disable" | "uninstall";

let server: Plugin = "disabled";
let shown: Plugin = "disabled";
let connected = true;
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
  if (inFlight && GUARD_WHEN_STARTING) return;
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
  if (handled === "done" ? SUCCESS_REREADS : REFUSAL_REREADS) reread();
  request = "none";
  handled = "no";
  inFlight = false;
  // What the page shows now must be the server's answer, unless the other client was faster.
  if (shown !== server && !changedElsewhere) unconfirmed = true;
  if (changedElsewhere && !REFUSAL_REREADS) unconfirmed = true;
}

// The answer is lost: the change may or may not have happened.
export function disconnect() {
  if (!connected) return;
  connected = false;
  request = "none";
  handled = "no";
  inFlight = false;
}

export function reconnect() {
  if (connected) return;
  connected = true;
  if (RECONNECT_REREADS) reread();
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
