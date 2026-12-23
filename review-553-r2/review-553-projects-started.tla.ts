// projectsStarted, the barrier each project worker may await (FeatureProjectWorkers.register on
// t3/combined-6 + #553 at df6b10e48a). Two projects are in the startup snapshot. Each worker
// attempt reads the inventory (it may fail, e.g. a slow Git call), then its run begins, which
// settles its key. A worker that gives up after its last attempt fails the barrier. Projects can
// be deleted or archived, have their workspace changed (old entry closed, a new one started under
// the same key), and a project can be added after the snapshot. The registration can close.

// Each attempt's inventory and binding are inside `run`, so a failed inventory is retried.
// Off: a09fcfe5b5's start returned before forking execute when the inventory failed.
const INVENTORY_IN_RETRY: boolean = true;
// execute's ensuring: an entry still active when its last attempt ends settles as given up.
const GIVE_UP_SETTLES: boolean = true;
// reconcile: a removed or archived project's key is settled.
const REMOVAL_SETTLES: boolean = true;
// closeEntry clears `active` first, so a replaced entry never reports itself given up.
const CLOSE_CLEARS_ACTIVE: boolean = true;

const MAX_ATTEMPTS = 2; // declaration.restart?.attempts ?? 2 → attempts 0..2

type Entry = { exists: boolean; active: boolean; attempt: number; begun: boolean; done: boolean };
type Project = { snapshot: boolean; removed: boolean; replaced: number; entry: Entry };

const fresh = (): Entry => ({ exists: true, active: true, attempt: 0, begun: false, done: false });

let s = {
  started: false, // supervise read the snapshot and settled once
  closed: false,
  barrier: "pending" as "pending" | "ok" | "failed",
  gaveUp: false,
  closedReportedGaveUp: false, // an entry the host closed reported itself given up
  awaitedA: false,
  awaitedB: false,
  a: { snapshot: true, removed: false, replaced: 0, entry: fresh() } as Project,
  b: { snapshot: true, removed: false, replaced: 0, entry: fresh() } as Project,
  c: { snapshot: false, removed: false, replaced: 0, entry: { ...fresh(), exists: false } } as Project,
};

const awaitedCount = () => (s.awaitedA ? 1 : 0) + (s.awaitedB ? 1 : 0);
function settle(key: "a" | "b" | "c" | "", outcome: "settled" | "gave-up") {
  if (key === "a") { if (!s.awaitedA) return; s.awaitedA = false; }
  else if (key === "b") { if (!s.awaitedB) return; s.awaitedB = false; }
  else if (key === "c") return; // added later: never awaited
  if (outcome === "gave-up") s.gaveUp = true;
  if (awaitedCount() > 0) return;
  if (s.barrier === "pending") s.barrier = s.gaveUp ? "failed" : "ok";
}
const project = (key: "a" | "b" | "c") => (key === "a" ? s.a : key === "b" ? s.b : s.c);

// supervise: add every snapshot key, settle once, then reconcile (start) each.
export function supervise() {
  if (s.started || s.closed) return;
  s.started = true;
  s.awaitedA = true;
  s.awaitedB = true;
  settle("", "settled");
}

function attemptFails(key: "a" | "b" | "c") {
  const e = project(key).entry;
  e.attempt += 1;
  if (e.attempt > MAX_ATTEMPTS) {
    e.done = true;
    if (GIVE_UP_SETTLES && e.active) settle(key, "gave-up");
  }
}
function inventory(key: "a" | "b" | "c", ok: boolean) {
  const p = project(key);
  const e = p.entry;
  if (!s.started || s.closed || !e.exists || !e.active || e.done || e.begun) return;
  if (!ok) {
    // Without INVENTORY_IN_RETRY a failed inventory ends the worker before any attempt (main).
    if (!INVENTORY_IN_RETRY) { e.done = true; return; }
    attemptFails(key);
    return;
  }
  e.begun = true;
  settle(key, "settled");
}
export function inventoryOkA() { inventory("a", true); }
export function inventoryFailsA() { inventory("a", false); }
export function inventoryOkB() { inventory("b", true); }
export function inventoryFailsB() { inventory("b", false); }
export function inventoryOkC() { inventory("c", true); }

// A running worker exits; its retry starts again with a fresh inventory.
function runExits(key: "a" | "b") {
  const e = project(key).entry;
  if (!e.begun || e.done || !e.active) return;
  e.begun = false;
  attemptFails(key);
}
export function runExitsA() { runExits("a"); }
export function runExitsB() { runExits("b"); }

function closeEntry(key: "a" | "b", e: Entry) {
  if (CLOSE_CLEARS_ACTIVE) e.active = false;
  // Interrupting execute runs its ensuring.
  if (!e.done) {
    e.done = true;
    if (GIVE_UP_SETTLES && e.active) { s.closedReportedGaveUp = true; settle(key, "gave-up"); }
  }
}
function remove(key: "a" | "b") {
  const p = project(key);
  if (!s.started || p.removed) return;
  p.removed = true;
  if (p.entry.exists) closeEntry(key, p.entry);
  if (REMOVAL_SETTLES) settle(key, "settled");
}
export function deleteOrArchiveA() { remove("a"); }
export function deleteOrArchiveB() { remove("b"); }

function changeWorkspace(key: "a" | "b") {
  const p = project(key);
  if (!s.started || p.removed || p.replaced >= 1) return;
  p.replaced += 1;
  closeEntry(key, p.entry);
  p.entry = fresh();
}
export function changeWorkspaceA() { changeWorkspace("a"); }
export function changeWorkspaceB() { changeWorkspace("b"); }

export function addProjectC() {
  if (!s.started || s.c.entry.exists) return;
  s.c.entry = fresh();
}

export function closeRegistration() {
  if (s.closed) return;
  s.closed = true;
  if (s.barrier === "pending") s.barrier = "failed";
}

// --- properties ---
// A key still awaited whose entry can no longer settle it would leave the barrier pending forever.
function canStillSettle() {
  const live = (p: Project, awaited: boolean) =>
    awaited && !p.removed && p.entry.exists && p.entry.active && !p.entry.done && !p.entry.begun;
  return live(s.a, s.awaitedA) || live(s.b, s.awaitedB);
}
// projectsStarted always completes: once started, it is never pending with nothing left to settle it.
export function barrierCompletes() {
  return !(s.started && s.barrier === "pending" && !canStillSettle());
}
// Success means no snapshot worker gave up; a replaced entry never reports itself given up.
export function successMeansNoneGaveUp() {
  return !(s.barrier === "ok" && s.gaveUp);
}
// An entry the host closed (removal, workspace change) never fails the barrier.
export function closingDoesNotFail() {
  return !s.closedReportedGaveUp;
}
