// A user runs a context codec's pick, from a plugin page or the composer menu, and keeps working
// while it searches: they send (the draft locks), switch drafts or close the composer. Whether the
// picked record still lands is contextRules.ts's rule, checked against the draft shown then.
import { pickStillCurrent } from "./contextRules.ts";

let shown: string | null = "a";
let locked = false;
// The draft the pick in flight started in.
let picking: string | null = null;
let wroteStale = false;

export function pickStarts() {
  if (picking !== null || shown === null || locked) return;
  picking = shown;
}

export function draftLocks() {
  locked = true;
}

export function draftUnlocks() {
  locked = false;
}

export function userSwitchesDraft() {
  if (shown !== null) shown = shown === "a" ? "b" : "a";
}

export function composerCloses() {
  shown = null;
}

export function pickLands() {
  if (picking === null) return;
  const started = picking;
  picking = null;
  if (!pickStillCurrent({ draftKeyAtStart: started, draftKeyNow: shown, canEditNow: !locked }))
    return;
  if (started !== shown || locked) wroteStale = true;
}

export const neverInsertsIntoAMovedOrLockedDraft = () => !wroteStale;
