// Plugin selections in the desktop app: the saved one, the one its window runs, and the one its
// backend runs. See DesktopEnvironment.ts, DesktopBackendPool.ts and requestedRestart.ts.

// Someone who presses Restart gets a new app process, not only a new backend.
const REQUEST_RELAUNCHES_APP: boolean = true;
// A backend gets the selection its app read at launch, not the one saved by then.
const BACKEND_USES_LAUNCH_SELECTION: boolean = true;
// Only the Restart button exits with the code that relaunches; a crash or a repair does not.
const ONLY_REQUEST_RELAUNCHES: boolean = true;
// The page saves what it shows after the backend stopped, right before the app exits.
const PAGE_SAVES_LAST: boolean = true;

let saved: "old" | "new" = "old";
let launched: "old" | "new" = "old";
let backend: "old" | "new" = "old";
let phase: "running" | "requested" | "stopped" | "relaunching" = "running";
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

export function type() {
  if (unsaved) return;
  unsaved = true;
}

export function pressRestart() {
  if (phase !== "running") return;
  phase = "requested";
}

// A crash, or a stop to reclaim database space.
export function stopUnasked() {
  if (phase !== "running") return;
  phase = "stopped";
}

const startBackend = () => {
  backend = BACKEND_USES_LAUNCH_SELECTION ? launched : saved;
  phase = "running";
};

export function superviseStop() {
  if (phase !== "requested" && phase !== "stopped") return;
  const asked = phase === "requested";
  if (asked ? REQUEST_RELAUNCHES_APP : !ONLY_REQUEST_RELAUNCHES) {
    if (!asked) relaunchedUnasked = true;
    if (!PAGE_SAVES_LAST) unsaved = false;
    phase = "relaunching";
    return;
  }
  startBackend();
  if (asked) restarted = true;
}

export function relaunch() {
  if (phase !== "relaunching") return;
  if (PAGE_SAVES_LAST) unsaved = false;
  if (unsaved) lostText = true;
  unsaved = false;
  launched = saved;
  startBackend();
  restarted = true;
}

export const windowAndBackendAgree = () => phase !== "running" || backend === launched;
export const restartAppliesChanges = () =>
  !restarted || phase !== "running" || (backend === saved && launched === saved);
export const onlyARequestRelaunches = () => !relaunchedUnasked;
export const relaunchKeepsText = () => !lostText;
