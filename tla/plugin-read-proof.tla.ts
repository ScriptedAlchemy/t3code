// A plugin worker reads a checkout in batches. T3 proves the checkout around each one, and the proof
// after a batch also counts as the proof before the next. Access can end at any moment. Which proofs
// and reads each batch takes is the production code of WorkerQueryChannel "proved". Access, the
// proofs' outcomes, the reads and what is sent are modeled. This checks the protocol, not the server.
import {
  finishProvedRead,
  type ReadProof,
  startProvedRead,
} from "../apps/server/src/plugins/workerReadProof.ts";

let granted = true;
let proof: ReadProof = { proven: false };
/** The steps the batch in progress still has to take. */
let steps: Array<"prove" | "read"> = [];
let hasRead = false;
let lastProof: "none" | "passed" | "failed" = "none";
let readWithAccess = true;
let readAfterFailedProof = false;
let sentWithoutAccess = false;

export function revoke() {
  granted = false;
}

export function askForBatch() {
  if (steps.length > 0) return;
  steps = [...startProvedRead(proof)];
  hasRead = false;
}

/** The batch is sent once its last step passed. */
function passStep() {
  steps = steps.slice(1);
  if (steps.length > 0) return;
  finishProvedRead(proof);
  if (!readWithAccess) sentWithoutAccess = true;
}

function prove() {
  lastProof = granted ? "passed" : "failed";
  if (granted) passStep();
  else steps = [];
}

export function proveBefore() {
  if (steps[0] === "prove" && !hasRead) prove();
}

export function readBatch() {
  if (steps[0] !== "read") return;
  if (lastProof !== "passed") readAfterFailedProof = true;
  readWithAccess = granted;
  hasRead = true;
  passStep();
}

export function proveAfter() {
  if (steps[0] === "prove" && hasRead) prove();
}

export const onlySendsWhatWasReadWithAccess = () => !sentWithoutAccess;
export const everyReadFollowsAPassedProof = () => !readAfterFailedProof;
