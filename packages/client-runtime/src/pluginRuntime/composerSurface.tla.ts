// A plugin's toolbar or editor on a phone edits the native draft for as long as it shows. What
// the host lets through is commandRules.ts, checked against the draft the page last heard. The
// native composer locking its draft (a send, a saving edit) and unlocking it again are modeled.
import { commandMayCall, mayEdit } from "./commandRules.ts";

let locked = false;
let revision = 0;
let editedLocked = false;
let changedLocked = false;

// The draft as the host last sent it to the page.
const live = () =>
  ({
    composer: {
      draftKey: "draft",
      revision,
      text: "x",
      attachmentCount: 0,
      canEdit: !locked,
      canSubmit: !locked,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default",
      planModeAvailable: false,
      modelSelection: null,
      availableModels: [],
    },
    thread: null,
  }) as const;

export function draftLocks() {
  locked = true;
}

export function draftUnlocks() {
  locked = false;
}

// The page replaces the draft's text, as a plugin editor does on each keystroke.
export function pageEdits() {
  const state = live();
  if (!commandMayCall(state, "composer.replaceText", false)) return;
  if (
    !mayEdit({
      ...state.composer,
      canChoose: true,
      compactionAvailable: false,
      canStartTurn: false,
      proposedPlanId: null,
      canStartNewThread: false,
    })
  )
    return;
  if (locked) editedLocked = true;
  revision = Math.min(revision + 1, 2);
}

export const neverEditsALockedDraft = () => !editedLocked;

// A page whose whole composer is drawn removes an attachment or opens the model picker; the host
// lets each through only by the draft the page last heard.
export function pageRunsContextAction() {
  if (commandMayCall(live(), "composer.runContextAction", false) && locked) changedLocked = true;
}

export function pageOpensModelPicker() {
  if (commandMayCall(live(), "composer.openModelPicker", false) && locked) changedLocked = true;
}

export function pageRemovesAttachment() {
  if (commandMayCall(live(), "composer.removeAttachment", false) && locked) changedLocked = true;
}

export const neverChangesALockedDraft = () => !changedLocked;
