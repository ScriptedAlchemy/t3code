// When T3 saves a step for plugins: one saver for all waiting workers, and a read for its own thread.
// The rules are stepEvidence.ts; StepSaver.test.ts checks the file that calls them. Every time is an
// age, and now is 0. Assumed: a save that is due starts and ends before the clock moves.
import {
  isStepChange,
  nextSharedSave,
  readSavesFirst,
  type UnsavedStep,
  unsavedAfter,
  withUnsavedStep,
} from "./stepEvidence.ts";

const GAP = 2;
const RESTS = 1;
const NOW = 0;
type Status = "none" | "running" | "completed";
type Thread = "busy" | "idle";

const sequence: Record<Thread, number> = { busy: 0, idle: 0 };
const status: Record<Thread, Status> = { busy: "none", idle: "none" };
let unsaved: ReadonlyArray<UnsavedStep> = [];
/** The batch: the newest report of each thread's one step, and whether its thread passed it. */
let batch: ReadonlyArray<{ threadId: Thread; id: string; sequence: number; passed: boolean }> = [];

let workers = 0;
let waitingSince = 0;
let lastSave = -GAP;
let savedAt = -GAP;
/** When a plugin last read a page of the busy thread. */
let readAt = -GAP - 1;
/** The save under way, which a worker that leaves must not stop. */
let saving: ReadonlyArray<string> = [];

let hurried = false;
let savedIdleProject = false;
let neverSettles = false;
let readLate = false;
let readHurried = false;
let brokeSnapshot = false;
let endedAScan = false;

function buffer(threadId: Thread) {
  sequence[threadId]++;
  const entry = { threadId, id: threadId, sequence: sequence[threadId], passed: false };
  const other = batch.filter((one) => one.threadId !== threadId);
  batch = threadId === "busy" ? [entry, ...other] : [...other, entry];
}

function report(threadId: Thread, next: Status) {
  const changed = isStepChange(status[threadId], next);
  buffer(threadId);
  if (changed) {
    const step = { threadId, itemId: threadId, sequence: sequence[threadId], since: NOW };
    const all = withUnsavedStep(unsaved, step);
    unsaved = [
      ...all.filter((one) => one.threadId === "busy"),
      ...all.filter((one) => one.threadId === "idle"),
    ];
  }
  status[threadId] = next;
}

function commit(threadIds: ReadonlyArray<string>) {
  const taken = batch.filter((entry) => threadIds.includes(entry.threadId));
  const written = taken.filter((entry) => !entry.passed);
  batch = batch.filter((entry) => !threadIds.includes(entry.threadId));
  unsaved = unsavedAfter(unsaved, { taken, written });
  if (written.some((entry) => entry.threadId === "busy")) savedAt = NOW;
  if (unsaved.some((step) => threadIds.includes(step.threadId))) neverSettles = true;
}

const next = () =>
  nextSharedSave({
    unsaved: unsaved.map((step) => ({
      threadId: step.threadId,
      projectId: step.threadId === "busy" ? "followed" : "idle project",
      readUntil: step.threadId === "busy" ? readAt + RESTS : -GAP,
    })),
    followed: workers > 0 ? ["followed"] : [],
    lastSave,
    gap: GAP,
  });

const due = () => {
  const plan = next();
  return plan !== undefined && plan.at <= NOW;
};

export function clockTicks() {
  if (saving.length > 0 || due()) return;
  // Older than the gap is as old as a rule can tell.
  const older = (time: number, oldest: number) => Math.max(time - 1, oldest);
  lastSave = older(lastSave, -GAP);
  savedAt = older(savedAt, -GAP);
  readAt = older(readAt, -GAP - 1);
  if (workers > 0) waitingSince = older(waitingSince, -GAP - 1);
  // Nothing reads the age of the step in the idle project.
  unsaved = unsaved.map((step) =>
    step.threadId === "idle" ? step : { ...step, since: older(step.since, -GAP - 1) },
  );
}

export function busyReports() {
  if (status.busy !== "completed") report("busy", status.busy === "none" ? "running" : "completed");
}

export function idleReports() {
  if (status.idle === "none") report("idle", "running");
}

/** Another writer saves the thread past the record the batch still holds. */
export function threadPasses() {
  batch = batch.map((entry) => (entry.threadId === "busy" ? { ...entry, passed: true } : entry));
}

export function workerWaits() {
  if (workers === 2) return;
  if (workers === 0) waitingSince = NOW;
  workers++;
}

export function workerLeaves() {
  if (workers > 0) workers--;
  if (workers === 0) waitingSince = NOW;
}

export function saverStarts() {
  const plan = next();
  if (saving.length > 0 || plan === undefined || plan.at > NOW) return;
  if (NOW - lastSave < GAP) hurried = true;
  if (plan.threadIds.includes("idle")) savedIdleProject = true;
  if (plan.threadIds.includes("busy") && NOW - readAt < RESTS) endedAScan = true;
  lastSave = NOW;
  saving = plan.threadIds;
}

export function saverCommits() {
  if (saving.length === 0) return;
  commit(saving);
  saving = [];
}

const busyStep = () => unsaved.find((step) => step.threadId === "busy");
const readSaves = (boundToSnapshot: boolean) => {
  const step = busyStep();
  return (
    step !== undefined &&
    readSavesFirst({
      boundToSnapshot,
      readUntil: readAt + RESTS,
      unsavedSince: step.since,
      savedAt,
      now: NOW,
      gap: GAP,
    })
  );
};

/** A read takes its turn after a save under way. */
export function readStarts() {
  if (saving.length > 0) return;
  const anotherPages = NOW - readAt < RESTS;
  if (readSaves(false)) {
    if (NOW - savedAt < GAP) readHurried = true;
    if (anotherPages) endedAScan = true;
    commit(["busy"]);
  }
  const step = busyStep();
  if (!anotherPages && step !== undefined && NOW - step.since >= GAP) readLate = true;
  readAt = NOW;
}

export function readContinues() {
  if (readSaves(true)) brokeSnapshot = true;
  readAt = NOW;
}

export const waitingWorkersShareOneSaveInAGap = () => !hurried;
export const anIdleProjectIsNotSaved = () => !savedIdleProject;
export const aRecordTooOldToWriteAsksForNoMoreSaves = () => !neverSettles;
export const aReadShowsEveryStepOlderThanTheGap = () => !readLate;
export const aReadSavesAThreadOnceInAGap = () => !readHurried;
export const aReadKeepsItsOwnSnapshot = () => !brokeSnapshot;
export const aThreadIsNotSavedWhileAPluginPagesThroughIt = () => !endedAScan;
export const aWaitingWorkerSeesAStepWithinTheGap = () => {
  const step = busyStep();
  return (
    workers === 0 || step === undefined || NOW - Math.max(step.since, waitingSince, readAt) <= GAP
  );
};
