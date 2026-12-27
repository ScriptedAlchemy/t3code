import { builtInDraftHistory } from "./builtInDraftHistory";
import { getUiComposition, useUiCompositionValue } from "./federation/uiComposition";

/** The installed draft plugin, or the built-in one. Both use the same immutable records. */
export const draftHistory = () =>
  getUiComposition().getSnapshot().draftHistory ?? builtInDraftHistory;

export const useDraftHistory = () =>
  useUiCompositionValue((state) => state.draftHistory) ?? builtInDraftHistory;
