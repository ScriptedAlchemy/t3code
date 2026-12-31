// A phone's environment runs its draft versions in a plugin's page. The host sends a step with the
// drafts and storage; the page answers with writes and a version to show. Which answer the host
// takes and what lands is draftsRules.ts, which both mobile clients call. The user types, other
// steps write, the release reloads, and the page answers late or twice.
import {
  draftShowApplies,
  draftWritesApply,
  draftsDriverLive,
  rewindAnswerApplies,
  takesDraftsResult,
} from "./draftsRules.ts";

const started = { releaseId: "r", generation: "g1" };
let generation = "g1";
let sentSeq = 0;
let stepSeq = -1;
let stepRevision = 0;
let stepDraft = "typed";
let revision = 0;
let draft = "typed";
let overwroteTypedDraft = false;
let wroteOverNewerStorage = false;
let tookStaleAnswer = false;
let landedAfterReload = false;
let tookOtherReleasesCards = false;

// A few steps and writes are enough to reach every ordering; the model stays finite.
const LIMIT = 2;

export function hostSendsStep() {
  if (sentSeq >= LIMIT) return;
  sentSeq += 1;
  stepSeq = sentSeq;
  stepRevision = revision;
  stepDraft = draft;
}

export function userTypes() {
  draft = draft === "typed" ? "typed more" : "typed";
}

// Another step's answer or an erase writes the storage.
export function storageWritten() {
  if (revision < LIMIT) revision += 1;
}

export function releaseReloads() {
  generation = "g2";
}

function answer(seq: number) {
  if (seq < 1 || !takesDraftsResult(sentSeq, seq)) return;
  if (seq !== sentSeq) tookStaleAnswer = true;
  if (!draftsDriverLive(started, { releaseId: "r", generation })) return;
  if (generation !== started.generation) landedAfterReload = true;
  if (!draftWritesApply(stepRevision, revision)) return;
  if (stepRevision !== revision) wroteOverNewerStorage = true;
  if (revision < LIMIT) revision += 1;
  if (draftShowApplies(stepDraft, draft)) {
    if (draft !== stepDraft) overwroteTypedDraft = true;
    draft = "plugin version";
  }
}

// The history's answer about rewind cards, from the page's release or from another one.
function rewindAnswer(releaseId: string) {
  const live = draftsDriverLive(started, { releaseId: "r", generation });
  if (!rewindAnswerApplies(started.releaseId, releaseId, live)) return;
  if (releaseId !== started.releaseId) tookOtherReleasesCards = true;
  if (generation !== started.generation) landedAfterReload = true;
}
export const pageAnswersRewind = () => rewindAnswer("r");
export const otherReleaseAnswersRewind = () => rewindAnswer("other");

export const pageAnswers = () => answer(stepSeq);
// The answer to the step before the current one arrives late.
export const pageAnswersLate = () => answer(stepSeq - 1);

export const neverOverwritesATypedDraft = () => !overwroteTypedDraft;
export const neverWritesOverNewerStorage = () => !wroteOverNewerStorage;
export const takesOnlyTheCurrentAnswer = () => !tookStaleAnswer;
export const nothingLandsAfterAReload = () => !landedAfterReload;
export const rewindCardsOnlyFromTheOwner = () => !tookOtherReleasesCards;
