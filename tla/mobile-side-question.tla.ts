// apps/mobile's `/side` send: the app can close, or the user sign out or type more, while it runs.
// Imports its draft rules; mobile-nitro shares the save rule but joins text its own way. Modeled: the
// user, server, file and app closing, and that only text starting with `/side` goes to a side chat.

import {
  draftsWithUnsentAhead,
  joinDraftText,
  restoresUnsent,
  reusableSideChatAttempt,
  takeSignedOutDrafts,
} from "../packages/client-runtime/src/sideQuestionRules.ts";

const QUESTION = { draftKey: "thread", text: "/side why" };
const putAhead = (draft: string | undefined, question: typeof QUESTION) =>
  joinDraftText(question.text, draft ?? "");

// The composer, the saved file, and what is kept for the account that signed out.
let composer = QUESTION.text;
let file = QUESTION.text;
let archived = "";
// Newer text was typed while the question was being sent.
let typed = false;
// Memory of this run of the app, which closing it loses.
let sending = false;
// The question is among those every save still keeps.
let held = false;
let signedIn = true;
// The ids of a send that got no answer. They outlive the app.
let unanswered = false;
// The request can still reach the server after the app has closed.
let request = false;
let runs = 0;
let answered = false;

let reachedMainThread = false;
let shownToOtherAccount = false;

const unsentNow = () => new Set(held ? [QUESTION] : []);
const save = () => {
  file = draftsWithUnsentAhead({ thread: composer }, unsentNow(), putAhead).thread;
};
const finish = () => {
  answered = true;
  unanswered = false;
  composer = "";
};

export function send() {
  if (composer === "" || sending || !signedIn) return;
  if (!composer.startsWith("/side")) {
    if (composer.includes(QUESTION.text)) reachedMainThread = true;
    composer = "";
    save();
    return;
  }
  // With more text it is another message, which gets its own side chat.
  if (typed) return;
  const { attempt } = reusableSideChatAttempt(
    () => (unanswered ? { messageId: "first" } : null),
    () => null,
    () => false,
  );
  // The server is asked whether it has the first one.
  if (attempt?.messageId !== undefined) {
    if (runs > 0) finish();
    save();
    return;
  }
  composer = "";
  sending = true;
  held = true;
  unanswered = true;
  request = true;
  save();
}

export function typeMore() {
  if (typed || !sending || !signedIn) return;
  typed = true;
  composer = "and more";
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
  const unsent = unsentNow();
  if (restoresUnsent(unsent, QUESTION, true)) composer = putAhead(composer, QUESTION);
  held = false;
  finish();
  save();
}

// The connection dropped, so nobody knows whether the question arrived.
export function sendFails() {
  if (!sending) return;
  sending = false;
  const unsent = unsentNow();
  // One object, so the set can find it again.
  const [question] = unsent;
  if (question !== undefined && restoresUnsent(unsent, question, false))
    composer = putAhead(composer, question);
  held = false;
  if (!signedIn && composer.includes(QUESTION.text)) shownToOtherAccount = true;
  save();
}

export function closeApp() {
  if (!sending || !signedIn) return;
  sending = false;
  held = false;
  composer = file;
}

export function signOut() {
  if (!signedIn) return;
  const unsent = unsentNow();
  const taken = takeSignedOutDrafts({
    drafts: { thread: composer },
    unsent,
    saved: undefined,
    belongs: () => true,
    putAhead,
  });
  archived = taken.saved.thread ?? "";
  held = unsent.size > 0;
  signedIn = false;
  composer = taken.remaining.thread ?? "";
  save();
}

export function closingTheAppKeepsQuestion() {
  return !signedIn || answered || reachedMainThread || file.includes(QUESTION.text);
}
export function questionStaysPrivate() {
  return !reachedMainThread;
}
export function questionStaysWithItsAccount() {
  return !shownToOtherAccount;
}
export function signedOutQuestionIsKept() {
  return signedIn || answered || archived.includes(QUESTION.text);
}
export function unchangedQuestionRunsOnce() {
  return runs <= 1;
}
