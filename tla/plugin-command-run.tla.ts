// A plugin command on a phone runs in a page with no session. The page edits the native draft
// through the host and then reports how the command ended. The user can keep typing meanwhile.
// This checks the bridge, not the plugin. Each switch is one rule of it; false is a gap it closes.

// composerCommandHandlers `current`: an edit naming the revision it saw fails once the user typed.
const REFUSES_STALE_REVISION: boolean = true;
// createPluginRuntimeHost `commandSettled`: once the result is in, the page can edit nothing more.
const STOPS_EDITS_AFTER_RESULT: boolean = true;
// createPluginRuntimeHost `commandResult`: the host takes the first result and ignores the rest.
const REPORTS_ONCE: boolean = true;

let mounted = false;
let revision = 0;
let pageSaw = 0;
let settled = false;
let results = 0;
let overwroteTyping = false;
let editedAfterResult = false;

export function start() {
  if (mounted) return;
  mounted = true;
  pageSaw = revision;
}

export function userTypes() {
  if (revision === 0) revision = 1;
}

export function pageEdits() {
  if (!mounted) return;
  if (REFUSES_STALE_REVISION && pageSaw !== revision) return;
  if (STOPS_EDITS_AFTER_RESULT && settled) return;
  if (pageSaw !== revision) overwroteTyping = true;
  if (settled) editedAfterResult = true;
}

export function pageReports() {
  if (!mounted) return;
  if (REPORTS_ONCE && settled) return;
  settled = true;
  results = Math.min(results + 1, 2);
}

export const keepsWhatTheUserTyped = () => !overwroteTyping;
export const noEditAfterResult = () => !editedAfterResult;
export const reportsOnce = () => results <= 1;
