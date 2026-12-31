// A change made from a plugin's screen: the question before it, a lost answer, and Try again.
// Production: screenChangeRules.ts (applyPluginScreenChange) and commandRules.ts (DomainCommit,
// DomainStore). Modeled: the user and the lost answer. DomainCommit.test.ts checks that the write and
// its receipt commit together ("a command whose stuck COMMIT fails can be sent again and runs once").
import { answersFromReceipt, refusesUnconfirmed } from "../apps/server/src/plugins/commandRules.ts";
import {
  pluginChangeCommandId,
  pluginChangeConfirmation,
  pluginChangeStaysUncertain,
} from "../packages/client-runtime/src/pluginCatalog/screenChangeRules.ts";

const CONFIRM = "Delete this?";

let agreed = false;
let screen: "idle" | "asking" | "waiting" | "unsure" | "failed" | "saved" = "idle";
let commandId = 0;
// The request that is on its way: its ID, or 0 for none, and whether it says it was confirmed.
let request = 0;
let requestConfirmed = false;
// What the server keeps: how often it wrote, and the receipts it has, by command ID.
let writes = 0;
let receipt1: number | null = null;
let receipt2: number | null = null;
let answered = false;

const send = () => {
  request = commandId;
  requestConfirmed = pluginChangeConfirmation(CONFIRM).confirmed === true;
  screen = "waiting";
};

export function press() {
  if (screen === "idle") screen = "asking";
}

export function cancel() {
  if (screen === "asking") screen = "idle";
}

export function agree() {
  if (screen !== "asking") return;
  agreed = true;
  commandId = pluginChangeCommandId(undefined, () => 1);
  send();
}

// An agent or another client that calls the command directly, without asking anyone.
export function callUnconfirmed() {
  if (screen !== "idle" || request !== 0) return;
  request = 1;
  requestConfirmed = false;
}

export function serverRuns() {
  if (request === 0) return;
  const receipt = request === 1 ? receipt1 : receipt2;
  if (!answersFromReceipt(receipt) && !refusesUnconfirmed(CONFIRM, requestConfirmed)) {
    writes += 1;
    if (request === 1) receipt1 = request;
    else receipt2 = request;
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
  screen = pluginChangeStaysUncertain(false, true) ? "unsure" : "failed";
}

export function tryAgain() {
  if (screen !== "unsure" || request !== 0 || commandId === 2) return;
  commandId = pluginChangeCommandId(commandId, () => 2);
  send();
}

// The plugin is off or the connection is down, so the second attempt never leaves the device.
export function tryAgainFails() {
  if (screen !== "unsure") return;
  if (!pluginChangeStaysUncertain(true, false)) screen = "failed";
}

export const savesOnce = () => writes <= 1;
export const savesOnlyWhatWasAgreed = () => writes === 0 || agreed;
export const saysNothingChangedOnlyThen = () => screen !== "failed" || writes === 0;
