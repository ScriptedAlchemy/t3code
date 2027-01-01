// A composer's native model sheet, asked for by its own control or by a plugin page that draws
// the composer: the page may ask again (a double tap, or plugin code), the composer may close,
// and a page-drawn composer has no native editor. What opens is commandRules.ts's rules.
import { sheetMayOpen, sheetMayPresent } from "./commandRules.ts";

let composerOpen = true;
let hasEditor = true;
// Opening or showing, as the composer's presentation tracks it.
let active = false;
let showing = false;
// A request waiting for the next frame, with whether the composer had an editor then.
let pending: boolean | null = null;
let stacked = false;
let presentedClosed = false;
let refusedOpenComposer = false;

export function pageDrawsComposer() {
  if (!active) hasEditor = false;
}

export function asksForSheet() {
  if (!composerOpen || !sheetMayOpen(active)) return;
  if (showing) stacked = true;
  active = true;
  pending = hasEditor;
}

export function composerCloses() {
  composerOpen = false;
  active = false;
}

export function frame() {
  if (pending === null) return;
  const hadEditor = pending;
  pending = null;
  const stillOpening = active && composerOpen;
  if (!sheetMayPresent({ stillOpening, hadEditor, hasEditor: hasEditor && composerOpen })) {
    if (stillOpening) {
      refusedOpenComposer = true;
      active = false;
    }
    return;
  }
  if (!composerOpen) presentedClosed = true;
  showing = true;
}

export function sheetCloses() {
  if (!showing) return;
  showing = false;
  active = false;
}

export const opensOnceForAnOpenComposer = () =>
  !stacked && !presentedClosed && !refusedOpenComposer;
