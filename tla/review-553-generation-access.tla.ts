// One plugin generation reads a thread's files and sends them to a model, on t3/combined-4 with
// #553's access check merged in. The environment may at any time hand the folder to another
// project, repoint its .git at another project's repository, delete the project, turn the plugin
// off, or save a call-limit pause. Each switch is one placement choice for the merge.

// Proposed resolution: grant.verify runs inside `recheck`, before the gate's final `admit`.
const ACCESS_IN_RECHECK: boolean = true;
// Keep #553's verify after the provider answers, before the result reaches the plugin.
const VERIFY_BEFORE_DELIVERY: boolean = true;
// A change can be undone before the next check (ABA). No fence exists in the code for this.
const ALLOW_UNDO: boolean = true;
// Checks the known ceiling below. Off to confirm the other properties hold together.
const CHECK_CEILING: boolean = true;

type Phase =
  | "idle" | "decided" | "read" | "checked" | "confirmed" | "rechecked" | "admitted"
  | "accessChecked" | "sent" | "delivered" | "refused";

let s = {
  ownerB: false, // T3 records the folder as another project's
  gitdirB: false, // the folder's .git points at another project's repository
  live: true, // project row present and plugin on
  paused: false,
  undone: false, // an environment change has been reverted once
  phase: "idle" as Phase,
  tainted: false, // the files read came from another project's folder or repository
  pauseBeforeLastCheck: false, // a pause was saved before the last check that ran before send
  deliveredWithoutAccess: false,
};

const allowed = () => !s.ownerB && !s.gitdirB && s.live;

// --- the generation ---
export function decide() {
  if (s.phase !== "idle") return;
  s.phase = allowed() ? "decided" : "refused";
}
export function readFiles() {
  if (s.phase !== "decided") return;
  s.tainted = s.ownerB || s.gitdirB;
  s.phase = "read";
}
export function gateChecks() {
  if (s.phase !== "read") return;
  s.phase = s.live ? "checked" : "refused";
}
export function ledgerConfirm() {
  if (s.phase === "checked") s.phase = "confirmed";
}
export function recheck() {
  if (s.phase !== "confirmed") return;
  if (!s.live || (ACCESS_IN_RECHECK && !allowed())) s.phase = "refused";
  else s.phase = "rechecked";
}
export function admit() {
  if (s.phase !== "rechecked") return;
  if (s.paused) { s.phase = "refused"; return; }
  s.phase = "admitted";
}
export function accessAfterAdmit() {
  if (s.phase !== "admitted") return;
  if (!ACCESS_IN_RECHECK && !allowed()) { s.phase = "refused"; return; }
  s.phase = "accessChecked";
}
export function send() {
  if (s.phase !== "accessChecked") return;
  s.phase = "sent";
}
export function deliver() {
  if (s.phase !== "sent") return;
  if (VERIFY_BEFORE_DELIVERY && !allowed()) { s.phase = "refused"; return; }
  s.deliveredWithoutAccess = !allowed();
  s.phase = "delivered";
}

// --- the environment ---
const pending = () => s.phase !== "idle" && s.phase !== "sent" && s.phase !== "delivered" && s.phase !== "refused";
export function handFolderToOtherProject() {
  if (s.ownerB) { if (!ALLOW_UNDO || s.undone) return; s.undone = true; }
  s.ownerB = !s.ownerB;
}
export function repointGitDirectory() {
  if (s.gitdirB) { if (!ALLOW_UNDO || s.undone) return; s.undone = true; }
  s.gitdirB = !s.gitdirB;
}
export function deleteProjectOrDisablePlugin() {
  if (!s.live) return;
  s.live = false;
}
export function savePause() {
  if (s.paused) return;
  s.paused = true;
  // admit is the gate's last step when access sits in recheck; otherwise the access read is.
  const lastCheckDone = ACCESS_IN_RECHECK
    ? s.phase === "admitted" || s.phase === "accessChecked"
    : s.phase === "accessChecked";
  if (pending() && !lastCheckDone) s.pauseBeforeLastCheck = true;
}

// --- properties ---
// #602: a pause saved before the gate's last check stops the call.
export function pauseStopsTheCall() {
  return !(s.pauseBeforeLastCheck && (s.phase === "sent" || s.phase === "delivered"));
}
// #553: a plugin never receives an answer once its access was withdrawn and stays withdrawn.
export function noDeliveryAfterRevocation() {
  return !s.deliveredWithoutAccess;
}
// Ceiling: data read during a reverted change can still be sent and delivered.
export function neverSendsAnotherProjectsFiles() {
  return !CHECK_CEILING || !(s.tainted && (s.phase === "sent" || s.phase === "delivered"));
}
