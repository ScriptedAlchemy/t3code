// A phone send with plugin intent hooks waits for a headless page to run them. What the client
// gates, which answer it takes and what it sends is intentRules.ts, which both mobile clients call.
// The server's plugins, the client learning them, the user typing, and a page that answers, fails
// or stays silent.
import {
  decideSend,
  gatedSendStillCurrent,
  sendNeedsIntentGate,
  takesIntentAnswer,
} from "./intentRules.ts";

let hooks = false;
let loaded = false;
let pending = false;
let settled = false;
let sent = 0;
let rejected = false;
let sentUnchecked = false;
let sentWithoutAllow = false;
let typedWhileChecked = false;
let sentStaleDraft = false;

const release = { pluginId: "p", releaseId: "r" };

// The environment runs a plugin with intent hooks, before the client has read its plugins.
export function pluginHasHooks() {
  if (!loaded) hooks = true;
}

export function selectionLoads() {
  loaded = true;
}

// The user sends: a gated send waits for the page, an ungated one goes out at once.
export function userSends() {
  if (pending || settled || sent > 0) return;
  const gated = sendNeedsIntentGate({
    selection: loaded ? "read" : "loading",
    declared: loaded && hooks ? [release] : [],
    admitted: [release],
    submissionTarget: "provider-turn",
  });
  if (gated) {
    pending = true;
    return;
  }
  if (hooks) sentUnchecked = true;
  sent = 1;
}

function answer(result: Parameters<typeof decideSend>[1]) {
  if (!pending || !takesIntentAnswer(settled)) return;
  settled = true;
  const allowed = decideSend({ text: "x", dispatchMode: undefined }, result).decision === "allow";
  const current = gatedSendStillCurrent({
    draftKeyAtSend: "draft",
    draftKeyNow: "draft",
    textAtSend: "x",
    textNow: typedWhileChecked ? "xy" : "x",
  });
  if (allowed && current) {
    if (rejected || result === "failed" || result === "timeout") sentWithoutAllow = true;
    if (typedWhileChecked) sentStaleDraft = true;
    sent = Math.min(sent + 1, 2);
  } else if (!allowed) rejected = true;
}

// The user keeps typing while the page checks the send.
export function userTypes() {
  if (pending && !settled) typedWhileChecked = true;
}

export const pageAllows = () => answer({ decision: "allow" });
export const pageRejects = () => answer({ decision: "reject", message: "no" });
export const pageFails = () => answer("failed");
export const pageTimesOut = () => answer("timeout");

export const neverSendsUnchecked = () => !sentUnchecked;
export const failsClosed = () => !sentWithoutAllow;
export const neverSendsAStaleDraft = () => !sentStaleDraft;
export const sendsOnce = () => sent <= 1;
