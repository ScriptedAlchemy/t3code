// TLA-ts model: once a background wake is over, the session that sent it must be able to close.
// The orchestrator is unconstrained, so a new dispatch path needs no change here: it may run the
// wake anywhere, create no run, or move a queued one. A second wake is not modeled.
// Checked by scripts/tla-models-*.test.ts, or `npx tla@0.0.22 <this file> -noTE`.
import { chooseWakeDelivery, isWakeStranded, type WakeDelivery } from "./wakeDelivery.ts";

type Known = "source" | "sibling" | "other";
type Session = Known | "new";

const sessions = [
  { id: "source", providerInstanceId: "x", ownerNodeId: null, lastRunOrdinal: 1 },
  { id: "sibling", providerInstanceId: "x", ownerNodeId: null, lastRunOrdinal: 2 },
  { id: "other", providerInstanceId: "y", ownerNodeId: null, lastRunOrdinal: 3 },
];

let active: Known = "source";
let selectedInstance: "x" | "y" | "z" = "x";
let phase: "working" | "asked" | "queued" | "over" = "working";
let delivery: WakeDelivery = "buffered";
let runSession: Session | "none" = "none";
let held = false;
let droppedBeforeDrain = false;

export function changeThread(to: Known, instance: "x" | "y" | "z") {
  if (phase !== "working" && phase !== "asked") return;
  active = to;
  selectedInstance = instance;
}

export function finishWork() {
  if (phase !== "working") return;
  held = true;
  phase = "asked";
}

export function dispatchWake(to: Session | "none") {
  if (phase !== "asked") return;
  delivery = chooseWakeDelivery({ source: "source", active, selectedInstance, sessions });
  runSession = to;
  const run = to === "none" ? null : { session: to, endedUnstarted: false };
  if (isWakeStranded("source", delivery, run)) held = false;
  phase = to === "none" ? "over" : "queued";
}

export function moveQueuedRun(to: Session) {
  if (phase !== "queued") return;
  runSession = to;
}

export function endRun(started: boolean) {
  if (phase !== "queued" || runSession === "none") return;
  const drains = started && runSession === "source" && delivery === "buffered";
  if (drains) held = false;
  const run = { session: runSession, endedUnstarted: !started };
  if (isWakeStranded("source", delivery, run)) {
    droppedBeforeDrain = drains;
    held = false;
  }
  phase = "over";
}

export function sourceIsReleased() {
  return phase !== "over" || !held;
}

export function drainedOutputIsNotDropped() {
  return !droppedBeforeDrain;
}
