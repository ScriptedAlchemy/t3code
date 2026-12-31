// One answered request, maybe delivered by the old host before the upgrade. SecretRequests' own
// functions decide hand-out, expiry and sweeping. Modeled: user, old host, restarts, failed deletes,
// time and the shared lock. The stored schemas, assumed here, let only an unmarked value be consumed
// and only a marker (naming an in-memory approval) be filled.
import {
  consumedValueMayBeHandedOut,
  existingFileIsWithheld,
  SECRET_REF_TTL_MS,
  secretRefExpired,
  sweepKeepsEntry,
  sweepMayDropEntry,
  sweepRemovesFileFirst,
} from "../apps/server/src/secrets/secretRefRules.ts";

let upgraded = false;
let answered = false;
let stored: "empty" | "value" | "marker" = "empty";
let liveApproval = false;
let deliveries = 0;
let approvalFile = false;
// The server restarted and its first sweep has not run.
let starting = false;
// The entry and any file have outlived their lifetime.
let old = false;

const expired = () => secretRefExpired(0, old ? SECRET_REF_TTL_MS + 1 : 0);

export function answerValue() {
  if (answered) return;
  answered = true;
  stored = "value";
}

export function approve() {
  if (answered || starting) return;
  answered = true;
  stored = "marker";
  liveApproval = true;
}

export function restart() {
  upgraded = true;
  liveApproval = false;
  starting = true;
}

export function age() {
  if (answered) old = true;
}

// A failed delete returns no value.
export function consume(deleteSucceeds: boolean) {
  if (stored !== "value") return;
  if (expired()) {
    if (deleteSucceeds) stored = "empty";
    return;
  }
  if (deleteSucceeds) stored = "empty";
  // The old host also deleted before it delivered.
  const handOut = upgraded ? consumedValueMayBeHandedOut(deleteSucceeds) : deleteSucceeds;
  if (handOut) deliveries += 1;
}

export function fill() {
  if (stored !== "marker" || !liveApproval || expired()) return;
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
  const sweepingAtStart = starting;
  starting = false;
  if (stored !== "empty") {
    const kind = stored === "value" ? "value" : "approval";
    if (!sweepKeepsEntry({ kind, expired: expired(), starting: sweepingAtStart })) {
      let fileDone = true;
      if (sweepRemovesFileFirst({ holdsValue: stored === "value", deliveredEarlier: false })) {
        if (removeFileSucceeds) approvalFile = false;
        fileDone = sweepMayDropEntry(removeFileSucceeds);
      }
      if (fileDone) stored = "empty";
    }
  }
  // Files past their lifetime are swept by age.
  if (expired() && removeFileSucceeds) approvalFile = false;
}

// The agent asks for its file request again and a file is already there.
export function retryFile() {
  if (!upgraded || !approvalFile) return;
  if (existingFileIsWithheld({ stored: stored !== "empty", holdsValue: stored === "value" }))
    return;
  stored = "empty";
  deliveries += 1;
}

export const deliveredAtMostOnce = () => deliveries <= 1;
export const liveApprovalHasMarker = () => !liveApproval || expired() || stored === "marker";
