// One change made from a plugin's screen: the question before it, a lost answer, and Try again.
// See applyPluginScreenChange and DomainCommit.

// Try again sends the first attempt's command ID.
const RETRY_KEEPS_ID: boolean = true;
// The write and its receipt are one transaction, and a known ID is answered from the receipt.
const RECEIPT_COMMITS_WITH_WRITE: boolean = true;
// The server refuses a command that must be confirmed when the caller does not say it was.
const SERVER_REQUIRES_CONFIRMATION: boolean = true;
// A failed Try again says nothing about the first attempt.
const RETRY_STAYS_UNCERTAIN: boolean = true;

let agreed = false;
let screen: "idle" | "asking" | "waiting" | "unsure" | "failed" | "saved" = "idle";
let commandId = 0;
// The request that is on its way: its ID, or 0 for none, and whether it says it was confirmed.
let request = 0;
let requestConfirmed = false;
// What the server keeps: how often it wrote, and the IDs it has receipts for.
let writes = 0;
let receipt1 = false;
let receipt2 = false;
let answered = false;

export function press() {
  if (screen === "idle") screen = "asking";
}

export function cancel() {
  if (screen === "asking") screen = "idle";
}

export function agree() {
  if (screen !== "asking") return;
  agreed = true;
  screen = "waiting";
  commandId = 1;
  request = 1;
  requestConfirmed = true;
}

// An agent or another client that calls the command directly, without asking anyone.
export function callUnconfirmed() {
  if (screen !== "idle" || request !== 0) return;
  request = 1;
  requestConfirmed = false;
}

export function serverRuns() {
  if (request === 0) return;
  const known = request === 1 ? receipt1 : receipt2;
  const refused = SERVER_REQUIRES_CONFIRMATION && !requestConfirmed;
  if (!known && !refused) {
    writes += 1;
    if (RECEIPT_COMMITS_WITH_WRITE) {
      if (request === 1) receipt1 = true;
      else receipt2 = true;
    }
  }
  request = 0;
  answered = screen === "waiting";
}

export function answerArrives() {
  if (!answered || screen !== "waiting") return;
  answered = false;
  screen = "saved";
}

export function connectionDrops() {
  if (screen !== "waiting") return;
  answered = false;
  screen = "unsure";
}

export function tryAgain() {
  if (screen !== "unsure" || request !== 0 || commandId === 2) return;
  if (!RETRY_KEEPS_ID) commandId = 2;
  request = commandId;
  requestConfirmed = true;
  screen = "waiting";
}

// The plugin is off or the connection is down, so the second attempt never leaves the device.
export function tryAgainFails() {
  if (screen !== "unsure") return;
  if (!RETRY_STAYS_UNCERTAIN) screen = "failed";
}

export const savesOnce = () => writes <= 1;
export const savesOnlyWhatWasAgreed = () => writes === 0 || agreed;
export const saysNothingChangedOnlyThen = () => screen !== "failed" || writes === 0;
