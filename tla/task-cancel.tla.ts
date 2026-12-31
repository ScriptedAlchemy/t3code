// An agent cancels a delegated task while the task has two queued follow-ups, and a person may edit
// either one at any time. A message a person edited is theirs: it stays queued, outside the task.
// What the cancel removes and keeps, and whose message an edit makes it, are the server's own
// functions. The queue, the person and the task's end are modeled.
import { planCancelledFollowUps } from "../apps/server/src/orchestration-v2/cancelledTaskFollowUps.ts";
import { withQueuedEditAuthor } from "../apps/server/src/orchestration-v2/queuedMessageAuthor.ts";

const TASK = "task";
const PARENT = "parent";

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

function queuedRun(id: string) {
  return { id, userMessageId: `message:${id}`, delegatedTaskId: TASK };
}

function queuedMessage(id: string, owner: string) {
  const sent = {
    id: `message:${id}`,
    createdBy: "agent" as const,
    creationSource: "mcp" as const,
    senderThreadId: PARENT,
  };
  return owner === "persons"
    ? withQueuedEditAuthor(sent as never, { createdBy: "user", creationSource: "web" })
    : (sent as never);
}

export function cancelTask() {
  if (task !== "open") return;
  const pending = [];
  const messages = [];
  if (older === "agents" || older === "persons") {
    pending.push(queuedRun("older"));
    messages.push(queuedMessage("older", older));
  }
  if (newer === "agents" || newer === "persons") {
    pending.push(queuedRun("newer"));
    messages.push(queuedMessage("newer", newer));
  }
  const { removed, kept } = planCancelledFollowUps({
    pending,
    messages,
    taskId: TASK,
    childRunId: undefined,
    parentThreadId: PARENT,
    answersOpenTask: false,
    isProviderNotification: () => false,
  });
  for (const run of removed) {
    if (run.id === "older") {
      if (older === "persons") personsMessageLost = true;
      older = "removed";
    } else {
      if (newer === "persons") personsMessageLost = true;
      newer = "removed";
    }
  }
  for (const run of kept) if (run.id === "older") olderInTask = "delegatedTaskId" in run;
  // An agent's message the commit left queued still has to be removed, after a person could edit it.
  removalPending = older === "agents" || newer === "agents";
  task = newer === "agents" ? "ending" : "cancelled";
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
