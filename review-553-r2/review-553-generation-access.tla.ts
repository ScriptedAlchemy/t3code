// One plugin generation reads a thread's files and sends them to a model, on t3/combined-6 with
// #553 (df6b10e48a) merged in. The environment may at any time hand the folder to another
// project, repoint its .git at another project's repository, delete the project, turn the plugin
// off, save a call-limit pause, or pass midnight. Each switch is one placement choice.
//
// Code it follows (apps/server/src/textGeneration/FeatureProviderDispatches.ts `gate`,
// apps/server/src/plugins/GenerationPort.ts `recheck` and the send/verify after it):
//   checks; day = confirm(); loop { recheck (… grant.verify; assertCurrent); admit;
//   if startOfToday === day return; day = confirm() }; send; grant.verify; deliver.

// GenerationPort: grant.verify runs at the end of `recheck`, before the gate's final `admit`.
const ACCESS_IN_RECHECK: boolean = true;
// Keep #553's verify after the provider answers, before the result reaches the plugin.
const VERIFY_BEFORE_DELIVERY: boolean = true;
// #606: when midnight passes during the checks, confirm again and repeat recheck and admit.
const RECOUNT_AT_MIDNIGHT: boolean = true;
// A change can be undone before the next check (ABA). No fence exists in the code for this.
const ALLOW_UNDO: boolean = true;
// Checks the known ceiling below. Off to confirm the other properties hold together.
const CHECK_CEILING: boolean = false;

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
  revokedBeforeLastCheck: false, // access was withdrawn (and stayed so) before the last recheck
  deliveredWithoutAccess: false,
  day: 0, // the clock's day
  countedDay: -1, // the day the ledger counted this call for
  midnights: 0,
  admittedOnUncountedDay: false,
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
  if (s.phase !== "checked") return;
  s.countedDay = s.day;
  s.phase = "confirmed";
}
export function recheck() {
  if (s.phase !== "confirmed") return;
  if (!s.live || (ACCESS_IN_RECHECK && !allowed())) { s.phase = "refused"; return; }
  // This recheck saw access granted; anything withdrawn before it is no longer "before the last".
  s.revokedBeforeLastCheck = false;
  s.phase = "rechecked";
}
export function admit() {
  if (s.phase !== "rechecked") return;
  if (s.paused) { s.phase = "refused"; return; }
  s.pauseBeforeLastCheck = false;
  // The gate compares the day after admit; a new day goes back to confirm, then recheck and admit.
  if (RECOUNT_AT_MIDNIGHT && s.day !== s.countedDay) { s.phase = "checked"; return; }
  s.admittedOnUncountedDay = s.day !== s.countedDay;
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
const pending = () =>
  s.phase !== "idle" && s.phase !== "sent" && s.phase !== "delivered" && s.phase !== "refused";
const beforeLastRecheck = () =>
  pending() && s.phase !== "rechecked" && s.phase !== "admitted" && s.phase !== "accessChecked";
const revoke = () => {
  if (!allowed() && beforeLastRecheck()) s.revokedBeforeLastCheck = true;
  if (allowed()) s.revokedBeforeLastCheck = false;
};
export function handFolderToOtherProject() {
  if (s.ownerB) { if (!ALLOW_UNDO || s.undone) return; s.undone = true; }
  s.ownerB = !s.ownerB;
  revoke();
}
export function repointGitDirectory() {
  if (s.gitdirB) { if (!ALLOW_UNDO || s.undone) return; s.undone = true; }
  s.gitdirB = !s.gitdirB;
  revoke();
}
export function deleteProjectOrDisablePlugin() {
  if (!s.live) return;
  s.live = false;
  revoke();
}
export function savePause() {
  if (s.paused) return;
  s.paused = true;
  // The last check is admit when access sits in recheck; otherwise the access read after it.
  const lastCheckDone = ACCESS_IN_RECHECK
    ? s.phase === "admitted" || s.phase === "accessChecked"
    : s.phase === "accessChecked";
  if (pending() && !lastCheckDone) s.pauseBeforeLastCheck = true;
}
export function passMidnight() {
  if (s.midnights >= 2) return;
  s.midnights += 1;
  s.day += 1;
}

// --- properties ---
// #602: a pause saved before the gate's last check stops the call, also after a recount.
export function pauseStopsTheCall() {
  return !(s.pauseBeforeLastCheck && (s.phase === "sent" || s.phase === "delivered"));
}
// #553: access withdrawn before the last recheck, and still withdrawn, stops the call.
export function revocationStopsTheCall() {
  return !(s.revokedBeforeLastCheck && (s.phase === "sent" || s.phase === "delivered"));
}
// #553: a plugin never receives an answer once its access was withdrawn and stays withdrawn.
export function noDeliveryAfterRevocation() {
  return !s.deliveredWithoutAccess;
}
// #606: the gate lets a call out only on the day the ledger counted it. Midnight passing
// after the gate's day compare is outside this check (that compare is the gate's last read).
export function countedOnTheDayAdmitted() {
  return !s.admittedOnUncountedDay;
}
// Ceiling: data read during a reverted change can still be sent and delivered.
export function neverSendsAnotherProjectsFiles() {
  return !CHECK_CEILING || !(s.tainted && (s.phase === "sent" || s.phase === "delivered"));
}
