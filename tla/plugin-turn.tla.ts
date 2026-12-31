// A plugin starts a turn that implements a plan in a new thread, while another client may
// implement the same plan. What the turn names and whether the new thread is removed are the
// decisions startTurn in useComposerThreadHost calls; the refusal of a plan is the Orchestrator's.
// The two windows, the other client, the server's writes and a failing thread open are modeled.
import {
  pluginTurnSourcePlan,
  removesNewThread,
} from "../packages/client-runtime/src/state/composerPluginTurn.ts";
import { refusesSourcePlan } from "../apps/server/src/orchestration-v2/sourcePlanStatus.ts";

let plan: "active" | "completed" = "active";
let implementations = 0;
let presses = 0;
let busy = 0;
// Two windows can press at once, and each press makes its own thread.
let first: "none" | "empty" | "running" | "removed" = "none";
let second: "none" | "empty" | "running" | "removed" = "none";
let firstRefused = false;
let secondRefused = false;
let opened = false;
let openFailed = false;
let removedWork = false;

export function press() {
  if (presses === 2) return;
  presses += 1;
  busy += 1;
  if (presses === 1) first = "empty";
  else second = "empty";
}

export function otherClientImplements() {
  if (plan !== "active") return;
  plan = "completed";
  implementations += 1;
}

// Each window still shows the plan it pressed on, whatever the other client did since.
function refuses() {
  const named = pluginTurnSourcePlan("plan", "source", { id: "plan" }).sourceProposedPlan;
  return refusesSourcePlan(named === undefined ? null : { status: plan });
}

export function serverTakesFirstTurn() {
  if (first !== "empty" || firstRefused) return;
  if (refuses()) {
    firstRefused = true;
    return;
  }
  plan = "completed";
  implementations += 1;
  first = "running";
}

export function serverTakesSecondTurn() {
  if (second !== "empty" || secondRefused) return;
  if (refuses()) {
    secondRefused = true;
    return;
  }
  plan = "completed";
  implementations += 1;
  second = "running";
}

export function finishRefused() {
  if (firstRefused && first === "empty") {
    if (removesNewThread(true, false)) first = "removed";
    firstRefused = false;
    busy -= 1;
  } else if (secondRefused && second === "empty") {
    if (removesNewThread(true, false)) second = "removed";
    secondRefused = false;
    busy -= 1;
  }
}

// The turn runs, but this window cannot open its thread.
export function openThreadFails() {
  if (first !== "running" || opened || openFailed) return;
  openFailed = true;
  busy -= 1;
  if (removesNewThread(true, true)) {
    first = "removed";
    removedWork = true;
  }
}

export function openThread() {
  if (first !== "running" || opened || openFailed) return;
  opened = true;
  busy -= 1;
}

export function planIsImplementedOnce() {
  return implementations <= 1;
}

export function runningThreadIsKept() {
  return !removedWork;
}

/** Once nothing is on its way, no thread is left without a turn. */
export function noEmptyThreadIsLeft() {
  return busy > 0 || (first !== "empty" && second !== "empty");
}
