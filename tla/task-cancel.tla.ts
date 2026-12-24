// An agent cancels a delegated task while the task has two queued follow-ups, and a person may edit
// either one at any time. A message a person edited is theirs: it stays queued, outside the task.
// This checks the protocol, not the server. Each switch is one rule of it; false is a race it closes.

// Orchestrator.cancelDelegatedTask: a message a person wrote or edited is not removed.
const KEEPS_PERSONS_MESSAGES: boolean = true;
// Same function: every kept message leaves the task, not only the newest.
const DETACHES_EVERY_KEPT_MESSAGE: boolean = true;
// Same function: the queued runs go in the cancel's own commit, before a person can edit them.
const REMOVES_IN_COMMIT: boolean = true;

let older: "agents" | "persons" | "removed" | "ran" = "agents";
let newer: "agents" | "persons" | "removed" = "agents";
let olderInTask = true;
// A task is ending from the cancel until its last queued run is gone.
let task: "open" | "ending" | "cancelled" = "open";
let removalPending = false;
let personsMessageLost = false;
let reportedToCancelledTask = false;

export function editOlder() {
  if (older === "agents") older = "persons";
}

export function editNewer() {
  if (newer === "agents") newer = "persons";
}

export function cancelTask() {
  if (task !== "open") return;
  if (!KEEPS_PERSONS_MESSAGES && (older === "persons" || newer === "persons"))
    personsMessageLost = true;
  if (older === "persons" && (DETACHES_EVERY_KEPT_MESSAGE || newer === "removed"))
    olderInTask = false;
  if (REMOVES_IN_COMMIT || newer === "persons") {
    if (older === "agents") older = "removed";
    if (newer === "agents") newer = "removed";
    task = "cancelled";
    return;
  }
  task = "ending";
  removalPending = true;
}

export function removeQueued() {
  if (!removalPending) return;
  removalPending = false;
  if (older === "agents") older = "removed";
  if (newer !== "agents") return;
  newer = "removed";
  task = "cancelled";
}

// The person releases their message, which then runs.
export function runOlder() {
  if (task !== "cancelled" || older !== "persons") return;
  older = "ran";
  if (olderInTask) reportedToCancelledTask = true;
}

export function personsMessageIsKept() {
  return !personsMessageLost;
}

export function keptMessageLeavesTheTask() {
  return !reportedToCancelledTask;
}

export function cancelledTaskEnds() {
  return task !== "ending" || removalPending;
}
