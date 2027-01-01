import type { CommandMount, PluginRuntimeComposerMethod } from "./protocol.ts";

/**
 * Whether a command page may call a composer method at all, from the composer and thread the host
 * mounted it with. Nothing once the command's result is in. The host's handlers then check the
 * live composer again.
 */
export function commandMayCall(
  mount: Pick<CommandMount, "composer" | "thread">,
  method: PluginRuntimeComposerMethod,
  settled: boolean,
): boolean {
  const { composer, thread } = mount;
  if (settled || composer === null) return false;
  switch (method) {
    case "composer.appendText":
    case "composer.replaceText":
      return composer.canEdit;
    case "composer.requestSubmit":
      return composer.canEdit && composer.canSubmit;
    case "composer.requestInteractionMode":
    case "composer.requestModelSelection":
    case "composer.select":
    case "composer.interrupt":
      return true;
    case "composer.removeAttachment":
    case "composer.openModelPicker":
      return composer.canEdit;
    case "composer.runContextAction":
      return composer.canEdit;
    case "composer.requestCompact":
      return thread?.compaction != null && thread.compaction.disabledReason === null;
    case "composer.startTurn":
      return thread?.canStartTurn === true;
  }
}

/** The host takes a command's first result and ignores any later one. */
export const takesCommandResult = (settled: boolean) => !settled;

/**
 * Whether a composer offers plan mode, by the rule of web's and apps/mobile's legacy plan mode:
 * only where the provider can plan, and then where the user turned plan mode on or the thread is
 * already in it, so leaving it stays possible.
 */
export const planModeOffered = (input: {
  readonly preference: boolean;
  readonly providerCanPlan: boolean;
  readonly interactionMode: "default" | "plan";
}) => input.providerCanPlan && (input.preference || input.interactionMode === "plan");

/** A native composer as a running command sees it now. */
export interface NativeComposerState {
  readonly text: string;
  readonly revision: number;
  readonly canEdit: boolean;
  readonly canSubmit: boolean;
  /** Web's `acceptsComposerExtensionChoice`: the user may change mode or model right now. */
  readonly canChoose: boolean;
  readonly planModeAvailable: boolean;
  readonly availableModels: ReadonlyArray<{ readonly instanceId: string; readonly model: string }>;
  readonly compactionAvailable: boolean;
  readonly canStartTurn: boolean;
  /** The thread's active proposed plan, the only one a command may implement. */
  readonly proposedPlanId: string | null;
  /** Web's new-thread turn: the thread's project and model can start another thread. */
  readonly canStartNewThread: boolean;
}

const revisionCurrent = (state: NativeComposerState, expected: number | undefined) =>
  expected === undefined || expected === state.revision;

/** Web's composer actions: text edits only while editable, at the revision the command saw. */
export const mayEdit = (state: NativeComposerState, expectedRevision?: number) =>
  state.canEdit && revisionCurrent(state, expectedRevision);

/** Web's `requestCompact`: only while the provider takes `/compact` and the thread is idle. */
export const mayCompact = (state: NativeComposerState) => state.compactionAvailable;

/** Web's `chooseComposerExtensionMode`: plan mode only where the composer offers it. */
export const mayChooseMode = (
  state: NativeComposerState,
  mode: "default" | "plan",
  expectedRevision?: number,
) =>
  revisionCurrent(state, expectedRevision) &&
  state.canChoose &&
  (mode === "default" || state.planModeAvailable);

/** Web's `chooseComposerExtensionModel`: only a model the composer lists for this draft. */
export const mayChooseModel = (
  state: NativeComposerState,
  choice: { readonly instanceId: string; readonly model: string },
  expectedRevision?: number,
) =>
  revisionCurrent(state, expectedRevision) &&
  state.canChoose &&
  state.availableModels.some(
    (model) => model.instanceId === choice.instanceId && model.model === choice.model,
  );

/** A command's turn request, as web's `ComposerTurnRequest` carries it. */
export interface PluginTurnRequest {
  readonly text: string;
  readonly interactionMode?: "default" | "plan";
  readonly implementsPlanId?: string;
  readonly newThread?: { readonly title: string };
}

/** A turn the composer took: its trimmed text and where and how it runs. */
export interface PluginTurn {
  readonly text: string;
  readonly interactionMode: "default" | "plan" | null;
  /** The plan the turn implements; always the thread's own active plan. */
  readonly implementsPlanId: string | null;
  /** The new thread's title, or null to send on this thread. */
  readonly newThreadTitle: string | null;
}

/**
 * The turn a command may start, or null when the composer refuses it, as web's
 * `useComposerThreadHost` does: the thread is idle, a plan is this thread's active plan, plan
 * mode only where the composer offers it, and a new thread only where one can start.
 */
export function acceptedTurn(
  state: NativeComposerState,
  request: PluginTurnRequest,
): PluginTurn | null {
  const text = request.text.trim();
  if (text === "" || !state.canStartTurn) return null;
  if (request.implementsPlanId !== undefined && request.implementsPlanId !== state.proposedPlanId)
    return null;
  if (request.interactionMode === "plan" && !state.planModeAvailable) return null;
  if (request.newThread !== undefined && !state.canStartNewThread) return null;
  return {
    text,
    interactionMode: request.interactionMode ?? null,
    implementsPlanId: request.implementsPlanId ?? null,
    newThreadTitle: request.newThread === undefined ? null : request.newThread.title.trim(),
  };
}

/** Web's `providerSupportsManualCompaction`: the provider takes `/compact`. */
export const providerOffersCompaction = (
  provider: { readonly slashCommands: ReadonlyArray<{ readonly name: string }> } | null | undefined,
) => provider?.slashCommands.some((command) => command.name === "compact") ?? false;

/**
 * Whether a native sheet a plugin page or a control asks for may open: never over itself while
 * it is showing or still opening. A second request, such as a double tap or a page that asks
 * again, would otherwise stack a blank copy of the sheet under a new one.
 */
export const sheetMayOpen = (showing: boolean) => !showing;

/**
 * Whether a sheet asked for on the last frame may still present. A composer that closed meanwhile
 * cancels it. One drawn by a plugin page never had a native editor, so a missing editor stops only
 * a sheet that had one when it was asked for.
 */
export const sheetMayPresent = (input: {
  readonly stillOpening: boolean;
  readonly hadEditor: boolean;
  readonly hasEditor: boolean;
}) => input.stillOpening && (!input.hadEditor || input.hasEditor);
