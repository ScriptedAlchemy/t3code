// The phone composer keeps a returned `/side` question until sent or arrived; Send acts on the
// text on screen: only a question line is private, a glued marker is refused, and an unchanged
// retry reuses its saved IDs. This checks the protocol, not the UI. Each switch is one rule;
// false is a race or leak the rule closes.

// splitSideQuestion: only a question line from the start of a line is private; the note stays.
const QUESTION_ONLY_TO_SIDE: boolean = true;
// use-composer-drafts.saveSideMessage: sending the question leaves the note in the composer.
const NOTE_STAYS_IN_COMPOSER: boolean = true;
// use-composer-drafts: an edit keeps the saved entry, so edit-then-undo is still a retry.
const EDIT_KEEPS_SAVED_ENTRY: boolean = true;
// sent-side-messages: a retry with the same question, attachments and context reuses its IDs.
const RETRY_REUSES_SAVED_IDS: boolean = true;
// sent-side-messages: a changed question gets fresh IDs, never the old message ID.
const EDITED_GETS_NEW_IDS: boolean = true;
// use-thread-composer-state: a saved question with a glued `/side` marker and its prompt present
// is refused until the line break is restored or the marker is removed.
const GLUED_MARKER_STOPS: boolean = true;
// Same check: an ordinary mid-line mention without the saved prompt still goes to main.
const SAFETY_NEEDS_SAVED_PROMPT: boolean = true;
// use-composer-drafts.clearComposerDraftContent: an ordinary send retires the saved question.
const MAIN_SEND_DROPS_SAVED_ENTRY: boolean = true;
// settleSentSideMessage: a late arrival keeps an edited question on screen.
const ARRIVAL_KEEPS_EDITED: boolean = true;
// settleSentSideMessage: a late arrival removes an unchanged question and keeps the note.
const ARRIVAL_REMOVES_UNCHANGED: boolean = true;
// use-composer-drafts.restoreCloudComposerDrafts: an unsent archived question whose settings
// are unknown stays below the live question instead of being dropped.
const KEEP_ARCHIVED_WITHOUT_SETTINGS: boolean = true;

// What the composer shows outside the saved entry's question: `q` or its edited revision, with
// the question line intact; `glued` has the marker moved into a line with the prompt still there;
// `ordinary` has a mid-line `/side` mention without the saved prompt; `none` is the empty note.
let composer: "q" | "edited" | "glued" | "ordinary" | "none" = "q";
// The returned question held in sentSideMessages, by its text, or none.
let saved: "none" | "q" | "edited" = "none";
// A send has run on the server and its reply has not come back yet.
let awaitingReply = false;
// Cloud drafts: A was typed and signed out; B was typed while signed out; then B is restored.
let archivedTyped: "none" | "questionA" = "none";
let liveTyped: "none" | "questionB" = "none";
let restoredScreen: "none" | "questionB" | "questionBAndA" = "none";
// The app behaved wrongly; each property below rules one of these out.
let ranQ = 0;
let ranEdited = 0;
let sideSawNote = false;
let noteLost = false;
let editDroppedEntry = false;
let ignoredEdited = false;
let mainLeak = false;
let refusedOrdinary = false;
let staleEntryKept = false;
let editedLostOnArrival = false;
let unchangedKeptOnArrival = false;
let archivedTypedQuestionLost = false;

// Pressing Send. A question line sends only the question; missing its reply returns it shown.
export function sendQuestion() {
  if (awaitingReply) return;
  if (composer === "none") return;
  if (composer === "glued") {
    if (saved === "none") return;
    if (GLUED_MARKER_STOPS) return;
    mainLeak = true;
    saved = "none";
    return;
  }
  if (composer === "ordinary") {
    if (saved !== "none") {
      if (!SAFETY_NEEDS_SAVED_PROMPT) {
        refusedOrdinary = true;
        return;
      }
      if (MAIN_SEND_DROPS_SAVED_ENTRY) saved = "none";
      else staleEntryKept = true;
    }
    return;
  }
  if (!QUESTION_ONLY_TO_SIDE) sideSawNote = true;
  if (!NOTE_STAYS_IN_COMPOSER) noteLost = true;
  const text = composer;
  if (saved === text) {
    if (!RETRY_REUSES_SAVED_IDS) {
      if (text === "q") ranQ += 1;
      else ranEdited += 1;
    }
    awaitingReply = true;
    return;
  }
  if (saved !== "none") {
    if (EDITED_GETS_NEW_IDS) {
      if (text === "q") ranQ += 1;
      else ranEdited += 1;
      saved = text;
    } else {
      ignoredEdited = true;
    }
    awaitingReply = true;
    return;
  }
  if (text === "q") ranQ += 1;
  else ranEdited += 1;
  saved = text;
  awaitingReply = true;
}

// The server ran the question, but its reply never reached the phone: the question comes back.
export function lostReply() {
  if (!awaitingReply) return;
  awaitingReply = false;
}

// Editing the returned question while its saved entry is still shown.
export function editQuestion() {
  if (awaitingReply || composer !== "q") return;
  composer = "edited";
  if (!EDIT_KEEPS_SAVED_ENTRY && saved !== "none") {
    saved = "none";
    editDroppedEntry = true;
  }
}

// Native undo brings the original question text back. Arrival resets the editor, so an edit
// left after the saved entry arrived is no longer undoable.
export function undoEdit() {
  if (awaitingReply || composer !== "edited") return;
  if (saved === "edited") return;
  if (saved === "none" && !editDroppedEntry) return;
  composer = "q";
}

// Deleting the line break before the saved question's marker leaves its prompt mid-line.
export function glueMarker() {
  if (awaitingReply || composer !== "q") return;
  composer = "glued";
}

// Replacing the composer with ordinary text that mentions `/side` mid-line, without the prompt.
export function replaceWithOrdinary() {
  if (awaitingReply || saved === "none") return;
  composer = "ordinary";
}

// The server confirms the saved question arrived while the composer was edited or unchanged.
export function arriveOriginal() {
  if (awaitingReply || saved === "none") return;
  if (composer === saved) {
    if (ARRIVAL_REMOVES_UNCHANGED) composer = "none";
    else unchangedKeptOnArrival = true;
  } else if (composer === "edited" && !ARRIVAL_KEEPS_EDITED) {
    editedLostOnArrival = true;
    composer = "none";
  }
  saved = "none";
}

export function nothingRunsTwice() {
  return ranQ <= 1 && ranEdited <= 1;
}

export function editedQuestionRuns() {
  return !ignoredEdited;
}

export function noteNeverReachesSide() {
  return !sideSawNote;
}

export function noteStaysInComposer() {
  return !noteLost;
}

export function gluedQuestionNeverReachesMain() {
  return !mainLeak;
}

export function ordinaryMidlineTextStillSends() {
  return !refusedOrdinary;
}

export function ordinarySendDropsSavedEntry() {
  return !staleEntryKept;
}

export function editedQuestionSurvivesArrival() {
  return !editedLostOnArrival;
}

export function unchangedQuestionLeavesOnArrival() {
  return !unchangedKeptOnArrival;
}

// Signing out preserves a typed question that was never sent, without saved settings.
export function typeUnsentQuestionA() {
  if (archivedTyped !== "none" || liveTyped !== "none" || restoredScreen !== "none") return;
  archivedTyped = "questionA";
}

// Typing another unsent question while signed out.
export function typeQuestionWhileSignedOut() {
  if (archivedTyped === "none" || liveTyped !== "none") return;
  liveTyped = "questionB";
}

// Signing in restores both typed questions. With unknown settings, the archived question stays
// below the live one: the first /side line keeps everything after it private.
export function restoreTypedQuestions() {
  if (archivedTyped === "none" || liveTyped === "none") return;
  if (KEEP_ARCHIVED_WITHOUT_SETTINGS) {
    restoredScreen = "questionBAndA";
  } else {
    restoredScreen = "questionB";
    archivedTypedQuestionLost = true;
  }
  archivedTyped = "none";
  liveTyped = "none";
}

export function typedQuestionsKeptOnce() {
  return !archivedTypedQuestionLost;
}
