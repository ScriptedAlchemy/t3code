// A plugin starts a turn that implements a plan in a new thread, while another client may
// implement the same plan. See startTurn in useComposerThreadHost and sourcePlanRef in the
// Orchestrator.

// The turn names the plan, and the server refuses a plan that is not active.
const TURN_NAMES_PLAN: boolean = true;
// Only a thread whose turn was refused is removed again.
const REMOVES_ONLY_EMPTY: boolean = true;
// A thread whose first turn was refused is removed again.
const REMOVES_EMPTY: boolean = true;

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

export function serverTakesFirstTurn() {
  if (first !== "empty" || firstRefused) return;
  if (TURN_NAMES_PLAN && plan !== "active") {
    firstRefused = true;
    return;
  }
  plan = "completed";
  implementations += 1;
  first = "running";
}

export function serverTakesSecondTurn() {
  if (second !== "empty" || secondRefused) return;
  if (TURN_NAMES_PLAN && plan !== "active") {
    secondRefused = true;
    return;
  }
  plan = "completed";
  implementations += 1;
  second = "running";
}

export function finishRefused() {
  if (firstRefused && first === "empty") {
    if (REMOVES_EMPTY) first = "removed";
    firstRefused = false;
    busy -= 1;
  } else if (secondRefused && second === "empty") {
    if (REMOVES_EMPTY) second = "removed";
    secondRefused = false;
    busy -= 1;
  }
}

// The turn runs, but this window cannot open its thread.
export function openThreadFails() {
  if (first !== "running" || opened || openFailed) return;
  openFailed = true;
  busy -= 1;
  if (!REMOVES_ONLY_EMPTY) {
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
