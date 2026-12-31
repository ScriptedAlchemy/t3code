import type { CommandMount, PluginRuntimeComposerMethod } from "./protocol.ts";

/**
 * Whether a command page may call a composer method at all, from the composer and thread the host
 * mounted it with. Nothing once the command's result is in. The host's handlers then check the
 * live composer again.
 */
export function commandMayCall(
  mount: CommandMount,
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
      return true;
    case "composer.requestCompact":
      return thread?.compaction != null && thread.compaction.disabledReason === null;
    case "composer.startTurn":
      return thread?.canStartTurn === true;
  }
}

/** The host takes a command's first result and ignores any later one. */
export const takesCommandResult = (settled: boolean) => !settled;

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

/**
 * The text a command's new turn sends, or null when the composer refuses it, as web's
 * `useComposerThreadHost` does. Native composers implement no proposed plan and open no new
 * thread from a command, so those requests are refused.
 */
export function acceptedTurnText(
  state: NativeComposerState,
  request: {
    readonly text: string;
    readonly interactionMode?: "default" | "plan";
    readonly implementsPlanId?: string;
    readonly newThread?: { readonly title: string };
  },
): string | null {
  const text = request.text.trim();
  if (
    text === "" ||
    !state.canStartTurn ||
    request.implementsPlanId !== undefined ||
    request.newThread !== undefined ||
    (request.interactionMode === "plan" && !state.planModeAvailable)
  )
    return null;
  return text;
}

/** Web's `providerSupportsManualCompaction`: the provider takes `/compact`. */
export const providerOffersCompaction = (
  provider: { readonly slashCommands: ReadonlyArray<{ readonly name: string }> } | null | undefined,
) => provider?.slashCommands.some((command) => command.name === "compact") ?? false;
