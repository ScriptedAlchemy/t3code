// A user can turn summaries off or on at any point in a pass. This checks the protocol, not the
// server. Each switch is a settings read in ConversationSummaries `publish`; false reads the setting
// only as a pass starts. A read and the call or insert after it are one step here, so a change
// between them is not covered.
const CHECKS_BEFORE_CALL: boolean = true;
const CHECKS_BEFORE_SAVE: boolean = true;
const MAX_SUMMARIES_PER_PASS = 3;

let enabled = true;
let pass: "idle" | "ready" | "generating" | "validating" = "idle";
let attempts = 0;
let calledWhileOff = false;
let savedWhileOff = false;

export function setSummaries(on: boolean) {
  enabled = on;
}

export function startPass() {
  if (pass !== "idle" || !enabled) return;
  pass = "ready";
  attempts = 0;
}

function continuePass() {
  pass = attempts < MAX_SUMMARIES_PER_PASS ? "ready" : "idle";
}

export function callModel() {
  if (pass !== "ready") return;
  if (CHECKS_BEFORE_CALL && !enabled) {
    pass = "idle";
    return;
  }
  if (!enabled) calledWhileOff = true;
  attempts += 1;
  pass = "generating";
}

export function receiveReply(usable: boolean) {
  if (pass !== "generating") return;
  if (usable) pass = "validating";
  else continuePass();
}

export function saveSummary() {
  if (pass !== "validating") return;
  if (CHECKS_BEFORE_SAVE && !enabled) {
    pass = "idle";
    return;
  }
  if (!enabled) savedWhileOff = true;
  continuePass();
}

export function callsOnlyWhileOn() {
  return !calledWhileOff;
}

export function savesOnlyWhileOn() {
  return !savedWhileOff;
}
