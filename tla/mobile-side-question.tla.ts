// One visible question. Another failed send waits until the visible one leaves.
// A receipt can only refer to the original attempt, never a local edit.
const KEEP_MARKER: boolean = true;
const FRESH_IDS: boolean = true;
const RESTORE_EDIT: boolean = true;
const PRIVATE_APPROVAL: boolean = true;
const WAIT_TURN: boolean = true;

let visible = false;
let waiting = false;
let edited = false;
let routed = false;
let retry = false;
let leaked = false;
let duplicate = false;
let pending = 0;

export function failedSend() {
  if (pending === 2) return;
  pending += 1;
  if (visible) {
    waiting = WAIT_TURN;
    return;
  }
  visible = true;
  routed = true;
  retry = true;
}

export function edit(questionChanged: boolean) {
  if (!visible || !questionChanged) return;
  edited = true;
  routed = KEEP_MARKER;
  retry = !FRESH_IDS;
}

export function reload() {
  if (edited && !RESTORE_EDIT) routed = false;
}

function advance() {
  pending -= 1;
  visible = waiting;
  routed = waiting;
  retry = waiting;
  waiting = false;
  edited = false;
}

export function removeMarker() {
  if (visible) advance();
}

export function send(approval: boolean) {
  if (!visible) return;
  if (!routed || (approval && !PRIVATE_APPROVAL)) leaked = true;
  if (retry === edited) duplicate = true;
  advance();
}

export function privateWhileMarked() {
  return !leaked;
}

export function correctIdentity() {
  return !duplicate;
}

export function preserveWaitingQuestion() {
  return pending === (visible ? 1 : 0) + (waiting ? 1 : 0);
}
