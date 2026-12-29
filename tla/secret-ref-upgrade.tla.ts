// One answered request. The old host may have already delivered it before the upgrade.
// A marker on disk names an in-memory approval, never a recoverable value.
const DELETE_BEFORE_DELIVERY: boolean = true;

let upgraded = false;
let answered = false;
let stored: "empty" | "value" | "marker" = "empty";
let liveApproval = false;
let deliveries = 0;
let approvalFile = false;

export function answerValue() {
  if (answered) return;
  answered = true;
  stored = "value";
}

export function approve() {
  if (answered) return;
  answered = true;
  stored = "marker";
  liveApproval = true;
}

export function restart() {
  upgraded = true;
  liveApproval = false;
}

// Consumers hold the same lock from read through deletion. A failed delete returns no value.
export function consume(deleteSucceeds: boolean) {
  if (stored !== "value") return;
  if (!upgraded || DELETE_BEFORE_DELIVERY) {
    if (!deleteSucceeds) return;
    stored = "empty";
  }
  deliveries += 1;
}

export function fill() {
  if (stored !== "marker" || !liveApproval) return;
  liveApproval = false;
  deliveries += 1;
}

// Before the upgrade a vault approval could publish a file. A crash might leave the card saved.
export function publishLegacyFile() {
  if (upgraded || stored !== "marker" || !liveApproval) return;
  liveApproval = false;
  approvalFile = true;
  deliveries += 1;
}

export function sweep(removeFileSucceeds: boolean) {
  if (stored !== "marker" || liveApproval) return;
  // A failed file cleanup must retain the marker that blocks the normal retry path.
  if (approvalFile && !removeFileSucceeds) return;
  approvalFile = false;
  stored = "empty";
}

export function retryFile() {
  if (!upgraded || !approvalFile || stored !== "empty") return;
  deliveries += 1;
}

export function expire() {
  approvalFile = false;
  stored = "empty";
  liveApproval = false;
}

export const deliveredAtMostOnce = () => deliveries <= 1;
export const liveApprovalHasMarker = () => !liveApproval || stored === "marker";
