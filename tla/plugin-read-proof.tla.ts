// A plugin worker reads a checkout in batches. T3 proves the checkout around each one, and the proof
// after a batch also counts as the proof before the next. Access can end at any moment. This checks
// the protocol, not the server. Each switch is one rule of it; false is a gap the rule closes.

// WorkerQueryChannel "proved": what was read is sent only after another proof.
const PROVES_AFTER_READ: boolean = true;
// Same function: a proof that failed is not the proof before a later read.
const FAILED_PROOF_SERVES_NO_READ: boolean = true;

let granted = true;
let proven = false;
let step: "idle" | "proving" | "reading" | "read" = "idle";
let lastProof: "none" | "passed" | "failed" = "none";
let readWithAccess = true;
let readAfterFailedProof = false;
let sentWithoutAccess = false;

export function revoke() {
  granted = false;
}

export function askForBatch() {
  if (step === "idle") step = proven ? "reading" : "proving";
}

export function proveBefore() {
  if (step !== "proving") return;
  lastProof = granted ? "passed" : "failed";
  step = granted ? "reading" : "idle";
}

export function readBatch() {
  if (step !== "reading") return;
  if (lastProof !== "passed") readAfterFailedProof = true;
  if (FAILED_PROOF_SERVES_NO_READ) proven = false;
  readWithAccess = granted;
  step = "read";
}

export function proveAfter() {
  if (step !== "read") return;
  const passed = granted || !PROVES_AFTER_READ;
  lastProof = passed ? "passed" : "failed";
  if (passed) {
    proven = true;
    if (!readWithAccess) sentWithoutAccess = true;
  }
  step = "idle";
}

export const onlySendsWhatWasReadWithAccess = () => !sentWithoutAccess;
export const everyReadFollowsAPassedProof = () => !readAfterFailedProof;
