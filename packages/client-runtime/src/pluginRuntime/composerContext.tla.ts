// A phone send with a plugin record waits for a headless page to read it again through its codec.
// Which answer the client takes, whether the send may carry the receipts and whether they still
// stand for the draft is contextRules.ts, which both mobile clients call. The server reloads the
// codec's release, the user edits the draft, and the page answers, fails or stays silent.
import {
  mayCarryReceipts,
  pinsStillLive,
  receiptsStillCurrent,
  takesContextAnswer,
} from "./contextRules.ts";

const pin = { codecId: "p/c", pluginId: "p", releaseId: "r", schemaVersion: 1, generation: "g1" };

let generation = "g1";
let editedDraft = false;
let pending = false;
let settled = false;
let sent = 0;
let sentUnprepared = false;
let sentAfterReload = false;
let sentForOtherDraft = false;

// The user sends a draft holding a plugin record; the page starts reading it.
export function userSends() {
  if (pending || settled || sent > 0) return;
  pending = true;
}

// The server reloads the codec's release while the page reads.
export function releaseReloads() {
  if (pending && !settled) generation = "g2";
}

// The user edits the draft's context while the page reads.
export function userEditsContext() {
  if (pending && !settled) editedDraft = true;
}

function answer(kind: "prepared" | "unavailable") {
  if (!pending || !takesContextAnswer(settled)) return;
  settled = true;
  const live = pinsStillLive([pin], [{ ...pin, generation }]);
  if (!mayCarryReceipts({ answer: kind, live })) return;
  // The send itself goes out only while the draft holds what was read.
  if (!receiptsStillCurrent("draft", editedDraft ? "draft+" : "draft")) return;
  if (kind !== "prepared") sentUnprepared = true;
  if (generation !== pin.generation) sentAfterReload = true;
  if (editedDraft) sentForOtherDraft = true;
  sent = Math.min(sent + 1, 2);
}

export const pagePrepares = () => answer("prepared");
export const pageRefuses = () => answer("unavailable");
// A page that crashes or never answers is settled as `unavailable` by the host's wait.
export const pageFails = () => answer("unavailable");

export const neverSendsUnprepared = () => !sentUnprepared;
export const neverSendsAfterAReload = () => !sentAfterReload;
export const receiptsMatchTheDraft = () => !sentForOtherDraft;
export const sendsOnce = () => sent <= 1;
