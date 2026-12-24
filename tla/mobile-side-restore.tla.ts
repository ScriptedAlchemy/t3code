// Signing in to T3 Cloud on the phone puts a signed-out `/side` question back beside the one typed
// since. This checks the protocol, not the UI; mobile-side-line-rule covers sending. Each switch
// is one rule; false is a loss or leak the rule closes.

// use-composer-drafts.restoreCloudComposerDrafts: an unsent archived question whose settings
// are unknown stays below the live question instead of being dropped.
const KEEP_ARCHIVED_WITHOUT_SETTINGS: boolean = true;
// use-composer-drafts.joinedSideSettings: joining drops the returned question's entry, so its
// settings move to sideQuestionSettings; otherwise Send uses the thread's current permission.
const JOIN_KEEPS_RETURNED_SETTINGS: boolean = true;

// Cloud drafts: A was typed and signed out; B was typed while signed out; then B is restored.
let archivedTyped: "none" | "questionA" = "none";
let liveTyped: "none" | "questionB" = "none";
let restoredScreen: "none" | "questionB" | "questionBAndA" = "none";
// B may have been sent and returned as "approval-required" before signing in.
let returnedMode: "none" | "approval" = "none";
let threadMode: "approval" | "full" = "approval";
// The app behaved wrongly; each property below rules one of these out.
let archivedTypedQuestionLost = false;
let sentWiderThanReturned = false;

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

// B goes out under the thread's permission, fails, and comes back with its settings.
export function returnQuestionB() {
  if (liveTyped !== "questionB" || returnedMode !== "none" || threadMode !== "approval") return;
  returnedMode = "approval";
}

// Another device widens the thread's permission.
export function widenThread() {
  if (threadMode === "full") return;
  threadMode = "full";
}

// Send the joined question. The user picked no permission here.
export function sendJoinedQuestion() {
  if (restoredScreen !== "questionBAndA") return;
  const sentMode =
    JOIN_KEEPS_RETURNED_SETTINGS && returnedMode === "approval" ? "approval" : threadMode;
  if (returnedMode === "approval" && sentMode === "full") sentWiderThanReturned = true;
  restoredScreen = "none";
  returnedMode = "none";
}

export function joinedQuestionKeepsPermission() {
  return !sentWiderThanReturned;
}
