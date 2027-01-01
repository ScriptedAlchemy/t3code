// A phone's plugin command asks its native composer to edit, choose, compact or start turns.
// What the composer lets through is commandRules.ts, which composerCommandHandlers calls on both
// mobile clients. The page, the user, a busy thread, new plans and a removed project are modeled.
import {
  acceptedTurn,
  commandMayCall,
  mayChooseModel,
  mayCompact,
  mayChooseMode,
  mayEdit,
  planModeOffered,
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
let plan = "first";
let pageSawPlan = "";
let implementedAnotherPlan = false;
let projectKnown = true;
let planOptIn = false;
let mode = "default";
let enteredPlanWithoutOptIn = false;
let openedThreadWithoutProject = false;

// The composer as the host reads it for each request.
const composer = () => ({
  text: "x",
  revision,
  canEdit: true,
  canSubmit: true,
  canChoose: true,
  planModeAvailable: planModeOffered({
    preference: planOptIn,
    providerCanPlan: true,
    interactionMode: mode === "plan" ? "plan" : "default",
  }),
  availableModels: [{ instanceId: "codex", model: "listed" }],
  compactionAvailable: idle,
  canStartTurn: idle,
  // The plan a command sees is the thread's active one, and only while the thread is idle.
  proposedPlanId: idle ? plan : null,
  canStartNewThread: idle && projectKnown,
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
    thread: { compaction: { disabledReason: null }, canStartTurn: true, proposedPlan: null },
    admitted: [],
  }) as const;

export function start() {
  if (mounted) return;
  mounted = true;
  pageSaw = revision;
  pageSawPlan = plan;
}

// The user turns on the legacy plan-mode setting.
export function userOptsIntoPlan() {
  planOptIn = true;
}

// A command asks to switch the thread from build into plan mode.
export function pageEntersPlan() {
  if (!mounted || mode === "plan" || !mayChooseMode(composer(), "plan", pageSaw)) return;
  if (!planOptIn) enteredPlanWithoutOptIn = true;
  mode = "plan";
}

// The thread's project goes, so a new thread has nowhere to start.
export function projectRemoved() {
  projectKnown = false;
}

// A later run proposes another plan, which supersedes the one the page saw.
export function threadProposesAgain() {
  plan = "second";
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

export function pageImplementsPlan(newThread: boolean) {
  if (!mounted) return;
  const turn = acceptedTurn(composer(), {
    text: "x",
    implementsPlanId: pageSawPlan,
    ...(newThread ? { newThread: { title: "x" } } : {}),
  });
  if (turn === null) return;
  if (turn.implementsPlanId !== plan || !idle) implementedAnotherPlan = true;
}

export function pageOpensThread() {
  if (!mounted || acceptedTurn(composer(), { text: "x", newThread: { title: "x" } }) === null)
    return;
  if (!projectKnown) openedThreadWithoutProject = true;
}

export const keepsWhatTheUserTyped = () => !overwroteTyping;
export const noEditAfterResult = () => !editedAfterResult;
export const entersPlanOnlyWhenOptedIn = () => !enteredPlanWithoutOptIn;
export const reportsOnce = () => results <= 1;
export const compactsOnlyWhenIdle = () => !compactedWhileBusy;
export const choosesOnlyListedModels = () => !choseUnlistedModel;
export const implementsOnlyTheActivePlan = () => !implementedAnotherPlan;
export const opensThreadsOnlyInItsProject = () => !openedThreadWithoutProject;
