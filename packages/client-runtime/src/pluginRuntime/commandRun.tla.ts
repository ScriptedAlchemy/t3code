// A plugin command on a phone runs in a page with no session. The page asks the native composer
// to edit the draft, choose a model, compact or start a turn while the user keeps working. What
// the composer lets through is commandRules.ts, which composerCommandHandlers calls on both mobile
// clients. The page, the user and the thread going busy are modeled.
import {
  acceptedTurnText,
  commandMayCall,
  mayChooseModel,
  mayCompact,
  mayEdit,
  takesCommandResult,
} from "./commandRules.ts";

let mounted = false;
let settled = false;
let results = 0;
let editedAfterResult = false;
let revision = 0;
let pageSaw = 0;
let idle = true;
let overwroteTyping = false;
let compactedWhileBusy = false;
let choseUnlistedModel = false;
let startedTurnForPlan = false;

// The composer as the host reads it for each request.
const composer = () => ({
  text: "x",
  revision,
  canEdit: true,
  canSubmit: true,
  canChoose: true,
  planModeAvailable: false,
  availableModels: [{ instanceId: "codex", model: "listed" }],
  compactionAvailable: idle,
  canStartTurn: idle,
});

// The mount the page runs under: a composer it may edit, on a thread.
const mount = () =>
  ({
    surface: "command",
    contributionId: "t3/notes/tidy",
    scope: { environmentId: "environment", projectId: null, threadId: "thread" },
    composer: {
      draftKey: "draft",
      revision: 0,
      text: "x",
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default",
      planModeAvailable: false,
      modelSelection: null,
      availableModels: [],
    },
    thread: { compaction: { disabledReason: null }, canStartTurn: true },
    admitted: [],
  }) as const;

export function start() {
  if (mounted) return;
  mounted = true;
  pageSaw = revision;
}

export function userTypes() {
  if (revision === 0) revision = 1;
}

export function threadGoesBusy() {
  idle = false;
}

export function pageEdits() {
  if (!mounted || !commandMayCall(mount(), "composer.appendText", settled)) return;
  if (!mayEdit(composer(), pageSaw)) return;
  if (pageSaw !== revision) overwroteTyping = true;
  if (settled) editedAfterResult = true;
}

export function pageReports() {
  if (!mounted || !takesCommandResult(settled)) return;
  settled = true;
  results = Math.min(results + 1, 2);
}

export function pageCompacts() {
  if (!mounted || !mayCompact(composer())) return;
  if (!idle) compactedWhileBusy = true;
}

export function pageChoosesModel(listed: boolean) {
  if (!mounted) return;
  const choice = { instanceId: "codex", model: listed ? "listed" : "unlisted" };
  if (mayChooseModel(composer(), choice, pageSaw) && !listed) choseUnlistedModel = true;
}

export function pageImplementsPlan() {
  if (!mounted) return;
  if (acceptedTurnText(composer(), { text: "x", implementsPlanId: "plan" }) !== null)
    startedTurnForPlan = true;
}

export const keepsWhatTheUserTyped = () => !overwroteTyping;
export const noEditAfterResult = () => !editedAfterResult;
export const reportsOnce = () => results <= 1;
export const compactsOnlyWhenIdle = () => !compactedWhileBusy;
export const choosesOnlyListedModels = () => !choseUnlistedModel;
export const startsNoTurnForAPlan = () => !startedTurnForPlan;
