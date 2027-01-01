// "Delete now" removes data, so a native client runs cleanup only after its user confirms, and only
// if, at that moment, the connection may still run it, a rule would remove something, and no run it
// started is still going. Access, rules and runs change while the question is open;
// storageCleanupRules.ts decides at the confirmation. Tests never run a real cleanup.
import { mayRunCleanup } from "./storageCleanupRules.ts";

let canRun = true;
let hasRules = true;
let running = 0;
let asking = false;
/** A run started without access or rules, or beside another run. */
let wrongRun = false;

const now = () => ({ canRun, hasRules, running: running > 0 });

export const accessRevoked = () => {
  canRun = false;
};
export const accessGranted = () => {
  canRun = true;
};
export const rulesTurnedOff = () => {
  hasRules = false;
};
export const rulesTurnedOn = () => {
  hasRules = true;
};

/** The user presses "Delete now": the client asks only if a run could start now. */
export const userPresses = () => {
  if (asking || !mayRunCleanup(now())) return;
  asking = true;
};

/** The user confirms, possibly long after: the client checks again, then starts the run. */
export const userConfirms = () => {
  if (!asking) return;
  asking = false;
  if (!mayRunCleanup(now())) return;
  if (!canRun || !hasRules || running > 0) wrongRun = true;
  running += 1;
};

export const userCancels = () => {
  asking = false;
};

export const runFinishes = () => {
  if (running > 0) running -= 1;
};

/** Cleanup runs only with access and a rule, and one run at a time. */
export const runsOnlyWhenAllowedAndAlone = () => !wrongRun;
