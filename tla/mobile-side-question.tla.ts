// The phone clears a `/side` question from the composer at Send and saves the composer to a file.
// The app can close at any moment, and the user can sign out or type more while the send runs. This
// checks the protocol, not the UI. Each switch is one rule; false is the loss or leak it closes.

// use-composer-drafts.withSendingSideQuestions: every save keeps a question that has not settled.
const SAVE_KEEPS_UNSETTLED_QUESTION: boolean = true;
// use-composer-drafts.putSideQuestionAhead: only text that starts with `/side` is private.
const QUESTION_GOES_FIRST: boolean = true;
// use-composer-drafts.archiveCloudComposerDrafts: the question moves to the account that signs out,
// and the send that settles later does not put it in the next account's composer.
const SIGN_OUT_TAKES_QUESTION: boolean = true;
// useStartSideChat: a repeated send asks the server about the first one instead of sending twice.
const RETRY_ASKS_SERVER: boolean = true;

type Place = "nowhere" | "first" | "last";
// Where the question is in the composer, in the saved file, and with the account that signed out.
let composer: Place = "first";
let file: Place = "first";
let archived = false;
// Newer text was typed while the question was being sent.
let typed = false;
// Memory of this run of the app, which closing it loses.
let sending = false;
let signedIn = true;
// The ids of a send that got no answer. They outlive the app.
let unanswered = false;
// The request can still reach the server after the app has closed.
let request = false;
let runs = 0;
let answered = false;

let reachedMainThread = false;
let shownToOtherAccount = false;

const place = (): Place => (!typed || QUESTION_GOES_FIRST ? "first" : "last");
const save = () => {
  file = sending && signedIn && SAVE_KEEPS_UNSETTLED_QUESTION ? place() : composer;
};
const finish = () => {
  answered = true;
  unanswered = false;
  composer = "nowhere";
};

export function send() {
  if (composer === "nowhere" || sending || !signedIn) return;
  if (composer === "last") {
    reachedMainThread = true;
    composer = "nowhere";
    save();
    return;
  }
  // With more text it is another message, which gets its own side chat.
  if (typed) return;
  if (unanswered && RETRY_ASKS_SERVER) {
    if (runs > 0) finish();
    save();
    return;
  }
  composer = "nowhere";
  sending = true;
  unanswered = true;
  request = true;
  save();
}

export function typeMore() {
  if (typed || !sending) return;
  typed = true;
  save();
}

export function runOnServer() {
  if (!request) return;
  request = false;
  runs += 1;
}

export function replyArrives() {
  if (!sending || runs === 0) return;
  sending = false;
  finish();
  save();
}

// The connection dropped, so nobody knows whether the question arrived.
export function sendFails() {
  if (!sending) return;
  sending = false;
  if (signedIn || !SIGN_OUT_TAKES_QUESTION) composer = place();
  if (!signedIn && composer !== "nowhere") shownToOtherAccount = true;
  save();
}

export function closeApp() {
  if (!sending || !signedIn) return;
  sending = false;
  composer = file;
}

export function signOut() {
  if (!signedIn) return;
  if (SIGN_OUT_TAKES_QUESTION) archived = sending || composer !== "nowhere";
  signedIn = false;
  composer = "nowhere";
  save();
}

export function closingTheAppKeepsQuestion() {
  return !signedIn || answered || reachedMainThread || file !== "nowhere";
}
export function questionStaysPrivate() {
  return !reachedMainThread;
}
export function questionStaysWithItsAccount() {
  return !shownToOtherAccount;
}
export function signedOutQuestionIsKept() {
  return signedIn || archived || answered;
}
export function unchangedQuestionRunsOnce() {
  return runs <= 1;
}
