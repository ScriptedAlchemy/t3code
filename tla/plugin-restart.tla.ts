// Plugin selections in the desktop app: the saved one, its window's and its backend's. Production
// code: restartRelaunch.ts (apps/desktop) and launchSelection.ts (apps/server). Modeled: the user,
// the backend's exits and what the page saved. DesktopEnvironment.test.ts checks one read a launch.
import {
  isRestartRequest,
  relaunchSteps,
  restartNeedsRelaunch,
} from "../apps/desktop/src/backend/restartRelaunch.ts";
import { allowedButStillHeld, hasLaunchPin } from "../apps/server/src/plugins/launchSelection.ts";

const RESTART_CODE = 75;
const CRASH_CODE = 1;
const STEPS = relaunchSteps({ stopBackend: "stop", savePage: "save", exit: "exit" });

let saved: "old" | "new" = "old";
let launched: "old" | "new" = "old";
let backend: "old" | "new" = "old";
let phase: "running" | "exited" | "relaunching" = "running";
let exitCode = 0;
// A plugin that waits for the user's permission: allowed now, when the app started, and running.
let allowed: { now: boolean; atLaunch: boolean; backend: boolean } = {
  now: false,
  atLaunch: false,
  backend: false,
};
// What this app launch's backends reported they left out.
let leftOut: string[] = ["accounts"];
let restarted = false;
let relaunchedUnasked = false;
// Text the page has not saved yet.
let unsaved = false;
let lostText = false;

export function changePlugins() {
  if (saved === "new") return;
  saved = "new";
  restarted = false;
}

// "Allow accounts" in the page of a running server.
export function allow() {
  if (phase !== "running" || allowed.now) return;
  allowed = { now: true, atLaunch: allowed.atLaunch, backend: allowed.backend };
  restarted = false;
}

export function type() {
  if (unsaved) return;
  unsaved = true;
}

export function pressRestart() {
  if (phase !== "running") return;
  phase = "exited";
  exitCode = RESTART_CODE;
}

// A crash, or a stop to reclaim database space.
export function stopUnasked() {
  if (phase !== "running") return;
  phase = "exited";
  exitCode = CRASH_CODE;
}

const startBackend = () => {
  backend = hasLaunchPin(launched) ? launched : saved;
  const waiting = new Set<string>(allowed.now ? [] : ["accounts"]);
  const kept = allowedButStillHeld(leftOut, waiting);
  const held = waiting.has("accounts") || kept.has("accounts");
  allowed = { now: allowed.now, atLaunch: allowed.atLaunch, backend: !held };
  leftOut = held ? ["accounts"] : [];
  phase = "running";
};

const relaunchStep = (step: string) => {
  if (step === "save") unsaved = false;
  if (step === "exit") {
    if (unsaved) lostText = true;
    unsaved = false;
  }
};

// The backend is stopped during the steps up to "stop"; the user can still type before the rest.
export function superviseStop() {
  if (phase !== "exited") return;
  const asked = isRestartRequest(exitCode, RESTART_CODE);
  if (
    asked &&
    restartNeedsRelaunch({ featureActivation: launched, providerActivation: launched })
  ) {
    if (exitCode !== RESTART_CODE) relaunchedUnasked = true;
    for (let index = 0; index <= STEPS.indexOf("stop"); index++) relaunchStep(STEPS[index]!);
    phase = "relaunching";
    return;
  }
  startBackend();
  if (exitCode === RESTART_CODE) restarted = true;
}

// The rest of the old app's steps, then a new app process.
export function relaunch() {
  if (phase !== "relaunching") return;
  for (let index = STEPS.indexOf("stop") + 1; index < STEPS.length; index++) {
    relaunchStep(STEPS[index]!);
  }
  launched = saved;
  allowed = { now: allowed.now, atLaunch: allowed.now, backend: allowed.backend };
  leftOut = [];
  startBackend();
  restarted = true;
}

export const windowAndBackendAgree = () =>
  phase !== "running" || (backend === launched && allowed.backend === allowed.atLaunch);
export const restartAppliesChanges = () =>
  !restarted ||
  phase !== "running" ||
  (backend === saved && launched === saved && allowed.backend === allowed.now);
export const onlyARequestRelaunches = () => !relaunchedUnasked;
export const relaunchKeepsText = () => !lostText;
