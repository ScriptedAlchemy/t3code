import type { ComposerDraftHistory } from "@t3tools/plugin-api/ui";
import { uiPlugin } from "@t3tools/plugin-saved-drafts/src/client.tsx";

import { getUiComposition, useUiCompositionValue } from "./federation/uiComposition";

/**
 * The Saved drafts release this build is locked to. Drafts load before any plugin can, and must
 * still be saved where none runs: hosted, offline, or with the plugin disabled or uninstalled.
 */
const bundledDraftHistory: ComposerDraftHistory = uiPlugin.contributions[0].history;

/** The installed draft plugin, or the bundled one. Both use the same immutable records. */
export const draftHistory = () =>
  getUiComposition().getSnapshot().draftHistory ?? bundledDraftHistory;

export const useDraftHistory = () =>
  useUiCompositionValue((state) => state.draftHistory) ?? bundledDraftHistory;
